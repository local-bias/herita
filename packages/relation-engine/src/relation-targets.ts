import type { LoadedArchiveCollection, OpenedArchive } from '@herita/archive-core';
import {
  type CanonicalFieldType,
  type NormalizedField,
  type NormalizedSubtableField,
  type ParsedRelationKeyRef,
  type RelationResolutionStatus,
  type RelationTarget,
  resolveFieldType,
} from '@herita/archive-format';

/** 数値として照合を再試行する型（文字列キー "1" と数値 1.0 等を同一視するため） */
const NUMERIC_KEY_TYPES = new Set<CanonicalFieldType>([
  'number',
  'currency',
  'percent',
  'duration',
  'rating',
]);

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

/**
 * キー参照に従って参照先コレクションから一致レコードIDを検索する。
 * - `record_id`: `records.record_id`（主キー）で照合
 * - `field`: フィールド値で照合（数値系フィールドは数値としても再照合）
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
  const ids = collection.reader.findRecordIdsByFieldValue(key.fieldCode, value, {
    topLevelOnly: options.topLevelOnly,
    ...(key.subtableCode !== undefined ? { subtableCode: key.subtableCode } : {}),
    numeric: false,
  });
  const schema = findFieldSchema(collection.schema.fields, key.fieldCode, key.subtableCode);
  const isNumeric = schema !== undefined && NUMERIC_KEY_TYPES.has(resolveFieldType(schema.type));
  if (ids.length > 0 || !isNumeric || value.trim() === '' || !Number.isFinite(Number(value))) {
    return ids;
  }
  return collection.reader.findRecordIdsByFieldValue(key.fieldCode, Number(value), {
    topLevelOnly: options.topLevelOnly,
    ...(key.subtableCode !== undefined ? { subtableCode: key.subtableCode } : {}),
    numeric: true,
  });
};
