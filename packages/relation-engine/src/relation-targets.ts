import type { LoadedArchiveCollection, OpenedArchive, StoredRecord } from '@herita/archive-core';
import {
  type CanonicalFieldType,
  type CanonicalFieldValue,
  type CanonicalSubtableRow,
  type NormalizedField,
  type NormalizedSubtableField,
  type ParsedRelationKeyRef,
  type RelationResolutionStatus,
  type RelationTarget,
  resolveFieldType,
} from '@herita/archive-format';
import { normalizeDecimalKey } from './decimal-key.ts';
import { isNumericReferenceSourceType } from './query-evaluator.ts';

/** 数値として照合を再試行する型（文字列キー "1" と数値 1.0 等を同一視するため） */
const NUMERIC_KEY_TYPES = new Set<CanonicalFieldType>([
  'number',
  'currency',
  'percent',
  'duration',
  'rating',
]);

/** 参照・ルックアップのキー照合および差分比較で数値として扱うフィールドかを判定する。 */
export const isNumericKeyField = (field: NormalizedSubtableField | undefined): boolean => {
  if (!field) return false;
  const resolved = resolveFieldType(field.type);
  return (
    NUMERIC_KEY_TYPES.has(resolved) ||
    (resolved === 'reference' && isNumericReferenceSourceType(field.sourceType))
  );
};

export type TargetAvailability =
  | { available: true; collection: LoadedArchiveCollection; isPartial: boolean }
  | {
      available: false;
      status: Extract<RelationResolutionStatus, 'not_included' | 'inaccessible' | 'unsupported'>;
      reason: string;
    };

/**
 * 参照先 1 件が照合可能かを判定する（収録状態・コレクションの実在）。
 */
export const resolveTargetAvailability = (
  archive: OpenedArchive,
  target: RelationTarget
): TargetAvailability => {
  const label = `参照先コレクション（ID: ${target.sourceCollectionId}）`;
  if (target.status === 'inaccessible') {
    return {
      available: false,
      status: 'inaccessible',
      reason: `${label}は取得時に権限不足等でアクセスできませんでした。`,
    };
  }
  if (target.status === 'unsupported') {
    return { available: false, status: 'unsupported', reason: `${label}の自動解決は未対応です。` };
  }
  if (target.status === 'not_included' || !target.archiveCollectionId) {
    return {
      available: false,
      status: 'not_included',
      reason: `${label}はこのアーカイブに収録されていません。`,
    };
  }
  const collection = archive.getCollection(target.archiveCollectionId);
  if (!collection) {
    return {
      available: false,
      status: 'not_included',
      reason: `${label}（${target.archiveCollectionId}）がアーカイブ内に見つかりません。`,
    };
  }
  return {
    available: true,
    collection,
    isPartial: collection.manifest.status !== 'complete_for_scope',
  };
};

/** フィールド定義を探す。`subtableCode` 指定時は対象サブテーブル内のみを探す。 */
export const findFieldSchema = (
  fields: readonly NormalizedField[],
  code: string,
  subtableCode?: string
): NormalizedSubtableField | undefined => {
  if (subtableCode !== undefined) {
    return fields
      .find((f) => f.code === subtableCode)
      ?.subtableFields?.find((sf) => sf.code === code);
  }
  const top = fields.find((f) => f.code === code);
  if (top) return top;
  for (const f of fields) {
    const sub = f.subtableFields?.find((sf) => sf.code === code);
    if (sub) return sub;
  }
  return undefined;
};

/** キー参照が本実装で照合可能か（未知のキー種別は照合不能）。 */
export const isUsableKeyRef = (
  key: ParsedRelationKeyRef | undefined
): key is Exclude<ParsedRelationKeyRef, { kind: '$unsupported' }> =>
  key !== undefined && key.kind !== '$unsupported';

const isRecordObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const extractNumericRawStrings = (value: CanonicalFieldValue | undefined): string[] => {
  if (value === null || value === undefined) return [];
  if (typeof value === 'string') return value.length > 0 ? [value] : [];
  if (typeof value === 'number') return Number.isFinite(value) ? [String(value)] : [];
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      out.push(...extractNumericRawStrings(item as CanonicalFieldValue));
    }
    return out;
  }
  if (isRecordObject(value)) {
    const obj = value as Record<string, unknown>;
    if (typeof obj.amount === 'string' && obj.amount.length > 0) {
      return [obj.amount];
    }
    if (typeof obj.amount === 'number' && Number.isFinite(obj.amount)) {
      return [String(obj.amount)];
    }
    if (typeof obj.key === 'string' && obj.key.length > 0) {
      return [obj.key];
    }
  }
  return [];
};

const extractFieldNumericCandidatesForScope = (
  record: StoredRecord,
  fieldCode: string,
  scope: { topLevelOnly?: boolean; subtableCode?: string }
): string[] => {
  if (scope.subtableCode !== undefined) {
    const raw = record.fields[scope.subtableCode];
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const row of raw) {
      if (!isRecordObject(row) || !isRecordObject((row as Partial<CanonicalSubtableRow>).fields)) {
        continue;
      }
      const rowFields = (row as CanonicalSubtableRow).fields;
      if (fieldCode in rowFields) {
        out.push(...extractNumericRawStrings(rowFields[fieldCode]));
      }
    }
    return out;
  }

  const out: string[] = [];
  if (fieldCode in record.fields) {
    out.push(...extractNumericRawStrings(record.fields[fieldCode]));
  }
  if (scope.topLevelOnly) {
    return out;
  }
  for (const fieldVal of Object.values(record.fields)) {
    if (!Array.isArray(fieldVal)) continue;
    for (const row of fieldVal) {
      if (!isRecordObject(row) || !isRecordObject((row as Partial<CanonicalSubtableRow>).fields)) {
        continue;
      }
      const rowFields = (row as CanonicalSubtableRow).fields;
      if (fieldCode in rowFields) {
        out.push(...extractNumericRawStrings(rowFields[fieldCode]));
      }
    }
  }
  return out;
};

const findRecordIdsInScope = (
  collection: LoadedArchiveCollection,
  fieldCode: string,
  value: string,
  scope: { topLevelOnly?: boolean; subtableCode?: string },
  isNumeric: boolean
): string[] => {
  const targetNormalized = isNumeric ? normalizeDecimalKey(value) : null;
  if (!isNumeric || targetNormalized === null) {
    return collection.reader.findRecordIdsByFieldValue(fieldCode, value, {
      ...scope,
      numeric: false,
    });
  }

  // 文字列一致と数値索引一致の双方から全候補を収集し、任意精度の十進正規化値で厳密に絞り込む
  const candidateIds = new Set<string>(
    collection.reader.findRecordIdsByFieldValue(fieldCode, value, {
      ...scope,
      numeric: false,
    })
  );
  const parsedNum = Number(value.trim());
  if (!Number.isNaN(parsedNum)) {
    for (const id of collection.reader.findRecordIdsByFieldValue(fieldCode, parsedNum, {
      ...scope,
      numeric: true,
    })) {
      candidateIds.add(id);
    }
  }
  if (candidateIds.size === 0) return [];

  const records = collection.reader.getRecordsByIds([...candidateIds]);
  const matchedIds: string[] = [];
  for (const record of records) {
    const rawValues = extractFieldNumericCandidatesForScope(record, fieldCode, scope);
    if (rawValues.some((raw) => normalizeDecimalKey(raw) === targetNormalized)) {
      matchedIds.push(record.recordId);
    }
  }
  return matchedIds;
};

/**
 * キー参照に従って参照先コレクションから一致レコードIDを検索する。
 * - `record_id`: `records.record_id`（主キー）で照合
 * - `field`: フィールド値で照合（数値系フィールドは任意精度の十進表現で正規化し、全候補を収集して一致判定）
 */
export const findRecordIdsByKey = (
  collection: LoadedArchiveCollection,
  key: Exclude<ParsedRelationKeyRef, { kind: '$unsupported' }>,
  value: string,
  options: { topLevelOnly: boolean }
): string[] => {
  if (key.kind === 'record_id') {
    return collection.reader.findRecordIdsByRecordId(value);
  }

  if (key.subtableCode !== undefined) {
    const schema = findFieldSchema(collection.schema.fields, key.fieldCode, key.subtableCode);
    return findRecordIdsInScope(
      collection,
      key.fieldCode,
      value,
      { subtableCode: key.subtableCode },
      isNumericKeyField(schema)
    );
  }

  const topLevelSchema = collection.schema.fields.find((f) => f.code === key.fieldCode);
  if (options.topLevelOnly) {
    return findRecordIdsInScope(
      collection,
      key.fieldCode,
      value,
      { topLevelOnly: true },
      isNumericKeyField(topLevelSchema)
    );
  }

  const subtableMatches: Array<{ subtableCode: string; schema: NormalizedSubtableField }> = [];
  for (const f of collection.schema.fields) {
    if (resolveFieldType(f.type) === 'subtable' && f.subtableFields) {
      const sub = f.subtableFields.find((sf) => sf.code === key.fieldCode);
      if (sub) {
        subtableMatches.push({ subtableCode: f.code, schema: sub });
      }
    }
  }

  if (!topLevelSchema && subtableMatches.length === 0) {
    return findRecordIdsInScope(collection, key.fieldCode, value, { topLevelOnly: false }, false);
  }

  const resultIds = new Set<string>();
  if (topLevelSchema) {
    for (const id of findRecordIdsInScope(
      collection,
      key.fieldCode,
      value,
      { topLevelOnly: true },
      isNumericKeyField(topLevelSchema)
    )) {
      resultIds.add(id);
    }
  }
  for (const sm of subtableMatches) {
    for (const id of findRecordIdsInScope(
      collection,
      key.fieldCode,
      value,
      { subtableCode: sm.subtableCode },
      isNumericKeyField(sm.schema)
    )) {
      resultIds.add(id);
    }
  }
  return [...resultIds];
};
