import type { LoadedArchiveCollection, OpenedArchive, StoredRecord } from '@herita/archive-core';
import type {
  ArchiveRelation,
  CanonicalFieldValue,
  CanonicalSubtableRow,
  RelationResolutionStatus,
} from '@herita/archive-format';
import { normalizeDecimalKey } from './decimal-key.ts';
import {
  findFieldSchema,
  findRecordIdsByKey,
  isNumericKeyField,
  isUsableKeyRef,
  resolveTargetAvailability,
  type TargetAvailability,
} from './relation-targets.ts';

export type LookupFieldMappingDiff = {
  sourceFieldCode: string;
  targetFieldCode: string;
  copiedValue: string;
  currentTargetValue: string;
};

/** 参照先レコード 1 件と、それが属するコレクション（多態参照では参照先ごとに異なる）。 */
export type ReferenceMatch = {
  targetCollection: LoadedArchiveCollection;
  record: StoredRecord;
};

export type LookupResolutionResult = {
  relation: ArchiveRelation;
  status: RelationResolutionStatus;
  copiedKeyValue: string | null;
  /** 複数キー参照時の全キー一覧 */
  keyValues: string[];
  /** 最初に一致した参照先（参照先が 1 つのみの場合はそのコレクション） */
  targetCollection: LoadedArchiveCollection | null;
  targetRecord: StoredRecord | null;
  targetRecords: StoredRecord[];
  /** 一致した全レコードとその所属コレクション */
  matches: ReferenceMatch[];
  ambiguousRecordIds: string[];
  /** 主キー以外のキー照合によるアーカイブ内の推定リンクであるか */
  isInferredByKey: boolean;
  /** 照合した参照先コレクションのいずれかが部分取得（partial）であるか */
  targetIsPartial: boolean;
  /** コピー済みフィールド値が現在の参照先マスタ値と異なるか */
  copiedValueDiffers: boolean;
  mappingDiffs: LookupFieldMappingDiff[];
  reason: string | null;
};

type ReferenceItem = {
  key: string;
  targetSourceCollectionId: string | null;
  targetNamespace: string | null;
  targetSourceSystemId: string | null;
};

type MatchedGroup = { collection: LoadedArchiveCollection; ids: string[]; byPrimaryKey: boolean };

type ItemOutcome =
  | { kind: 'matched'; groups: MatchedGroup[]; isPartial: boolean }
  | {
      kind: 'unmatched';
      status: RelationResolutionStatus;
      reason: string;
      collection: LoadedArchiveCollection | null;
      isPartial: boolean;
    };

const PARTIAL_UNMATCHED_REASON =
  '参照先コレクションが部分取得のため、一致レコードが見つからない原因（不存在または未取得）を断定できません。';

const stringifyCanonicalValue = (value: CanonicalFieldValue | undefined): string => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return JSON.stringify(value);
};

const extractSourceFieldFromRecord = (
  record: StoredRecord,
  fieldCode: string,
  subtableCode?: string,
  subtableRowId?: string
): CanonicalFieldValue | undefined => {
  if (!subtableCode) {
    return record.fields[fieldCode];
  }
  const subVal = record.fields[subtableCode];
  if (!Array.isArray(subVal)) {
    return undefined;
  }
  const row = subVal.find((r, idx) => {
    if (!r || typeof r !== 'object') return false;
    const rawId = 'rowId' in r ? (r as Partial<CanonicalSubtableRow>).rowId : undefined;
    const normalizedRowId = typeof rawId === 'string' && rawId.length > 0 ? rawId : String(idx + 1);
    return normalizedRowId === subtableRowId;
  }) as CanonicalSubtableRow | undefined;
  return row?.fields?.[fieldCode];
};

const toReferenceItem = (raw: unknown): ReferenceItem | null => {
  if (typeof raw === 'string')
    return raw.length > 0
      ? {
          key: raw,
          targetSourceCollectionId: null,
          targetNamespace: null,
          targetSourceSystemId: null,
        }
      : null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw)
      ? {
          key: String(raw),
          targetSourceCollectionId: null,
          targetNamespace: null,
          targetSourceSystemId: null,
        }
      : null;
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as {
      key?: unknown;
      targetSourceCollectionId?: unknown;
      targetNamespace?: unknown;
      targetSourceSystemId?: unknown;
    };
    if (typeof obj.key !== 'string' || obj.key.length === 0) return null;
    return {
      key: obj.key,
      targetSourceCollectionId:
        typeof obj.targetSourceCollectionId === 'string' && obj.targetSourceCollectionId.length > 0
          ? obj.targetSourceCollectionId
          : null,
      targetNamespace:
        typeof obj.targetNamespace === 'string' && obj.targetNamespace.length > 0
          ? obj.targetNamespace
          : null,
      targetSourceSystemId:
        typeof obj.targetSourceSystemId === 'string' && obj.targetSourceSystemId.length > 0
          ? obj.targetSourceSystemId
          : null,
    };
  }
  return null;
};

/** 参照値（文字列・数値・`{ key, targetSourceCollectionId }`・それらの配列）から照合キーを取り出す。 */
const extractReferenceItems = (raw: CanonicalFieldValue | undefined): ReferenceItem[] => {
  if (raw === null || raw === undefined) return [];
  const list: unknown[] = Array.isArray(raw) ? raw : [raw];
  return list.map(toReferenceItem).filter((item): item is ReferenceItem => item !== null);
};

const resolveItem = (
  archive: OpenedArchive,
  relation: ArchiveRelation,
  item: ReferenceItem
): ItemOutcome => {
  const candidates = relation.targets.filter((t) => {
    if (item.targetSourceCollectionId && t.sourceCollectionId !== item.targetSourceCollectionId) {
      return false;
    }
    if (item.targetNamespace && (t.namespace ?? null) !== item.targetNamespace) {
      return false;
    }
    if (item.targetSourceSystemId && t.sourceSystemId !== item.targetSourceSystemId) {
      return false;
    }
    return true;
  });
  if (candidates.length === 0) {
    const parts = [
      item.targetSourceSystemId ? `system=${item.targetSourceSystemId}` : null,
      item.targetNamespace ? `namespace=${item.targetNamespace}` : null,
      item.targetSourceCollectionId ? `ID: ${item.targetSourceCollectionId}` : null,
    ].filter((p): p is string => p !== null);
    const targetDesc = parts.length > 0 ? `（${parts.join(', ')}）` : '';
    return {
      kind: 'unmatched',
      status: 'unsupported',
      reason: `参照値が指す参照先${targetDesc}はリレーション定義に含まれていません。`,
      collection: null,
      isPartial: false,
    };
  }

  const groups: MatchedGroup[] = [];
  const unavailable: Array<Extract<TargetAvailability, { available: false }>> = [];
  let searchedCollection: LoadedArchiveCollection | null = null;
  let isPartial = false;

  for (const target of candidates) {
    const availability = resolveTargetAvailability(archive, target);
    if (!availability.available) {
      unavailable.push(availability);
      continue;
    }
    if (!isUsableKeyRef(target.key)) {
      unavailable.push({
        available: false,
        status: 'unsupported',
        reason: '参照先の照合キーの定義が不足しているか、未対応の形式です。',
      });
      continue;
    }
    searchedCollection ??= availability.collection;
    isPartial ||= availability.isPartial;
    const ids = findRecordIdsByKey(availability.collection, target.key, item.key, {
      topLevelOnly: true,
    });
    if (ids.length > 0) {
      groups.push({
        collection: availability.collection,
        ids,
        byPrimaryKey: target.key.kind === 'record_id',
      });
    }
  }

  if (groups.length > 0) return { kind: 'matched', groups, isPartial };

  if (searchedCollection === null) {
    const first = unavailable[0]!;
    return {
      kind: 'unmatched',
      status: first.status,
      reason: first.reason,
      collection: null,
      isPartial,
    };
  }
  if (unavailable.length > 0) {
    return {
      kind: 'unmatched',
      status: 'partial',
      reason: `キー「${item.key}」に一致するレコードは収録済みの参照先にありません（未収録の参照先に存在する可能性があります）。`,
      collection: searchedCollection,
      isPartial: true,
    };
  }
  return {
    kind: 'unmatched',
    status: isPartial ? 'partial' : 'not_found',
    reason: isPartial
      ? PARTIAL_UNMATCHED_REASON
      : `キー「${item.key}」に一致する参照先レコードはアーカイブ内に存在しません。`,
    collection: searchedCollection,
    isPartial,
  };
};

const loadMatches = (groups: readonly MatchedGroup[]): ReferenceMatch[] =>
  groups.flatMap((group) =>
    group.collection.reader
      .getRecordsByIds(group.ids)
      .map((record) => ({ targetCollection: group.collection, record }))
  );

const computeMappingDiffs = (
  relation: ArchiveRelation,
  sourceRecord: StoredRecord,
  targetRecord: StoredRecord,
  subtableRowId: string | undefined,
  sourceCollection: LoadedArchiveCollection | undefined,
  targetCollection: LoadedArchiveCollection
): LookupFieldMappingDiff[] =>
  (relation.fieldMappings ?? [])
    .map((mapping) => ({
      sourceFieldCode: mapping.sourceFieldCode,
      targetFieldCode: mapping.targetFieldCode,
      copiedValue: stringifyCanonicalValue(
        extractSourceFieldFromRecord(
          sourceRecord,
          mapping.sourceFieldCode,
          relation.source.subtableCode,
          subtableRowId
        )
      ),
      currentTargetValue: stringifyCanonicalValue(targetRecord.fields[mapping.targetFieldCode]),
    }))
    .filter((diff) => {
      if (diff.copiedValue === diff.currentTargetValue) return false;
      const sourceField = sourceCollection
        ? findFieldSchema(
            sourceCollection.schema.fields,
            diff.sourceFieldCode,
            relation.source.subtableCode
          )
        : undefined;
      const targetField = findFieldSchema(targetCollection.schema.fields, diff.targetFieldCode);
      if (isNumericKeyField(sourceField) || isNumericKeyField(targetField)) {
        const leftNorm = normalizeDecimalKey(diff.copiedValue);
        const rightNorm = normalizeDecimalKey(diff.currentTargetValue);
        if (leftNorm !== null && rightNorm !== null && leftNorm === rightNorm) {
          return false;
        }
      }
      return true;
    });

const firstAvailableCollection = (
  archive: OpenedArchive,
  relation: ArchiveRelation
): LoadedArchiveCollection | null => {
  for (const target of relation.targets) {
    const availability = resolveTargetAvailability(archive, target);
    if (availability.available) return availability.collection;
  }
  return null;
};

const combineUnmatchedStatus = (
  outcomes: ReadonlyArray<Extract<ItemOutcome, { kind: 'unmatched' }>>
): RelationResolutionStatus => {
  const first = outcomes[0]?.status ?? 'not_found';
  return outcomes.every((o) => o.status === first) ? first : 'partial';
};

/**
 * ルックアップ（`lookup`）および汎用外部キー参照（`reference`）をアーカイブ内で解決する。
 * - 照合キーは参照先ごとの `targets[*].key` で明示されたものだけを使う（暗黙の予約フィールド名はない）
 * - 多態参照（参照先が複数）では、参照値の `targetSourceCollectionId` があればその参照先のみ、なければ全参照先を照合する
 * - 原データのコピー済み値は一切変更しない
 * - `lookup` / 単一 `reference` は一意一致（1件）の場合のみ `resolved`、複数一致は `ambiguous`
 * - `lookup` の `fieldMappings` はコピー済み値と参照先の現在値の差分を `mappingDiffs` として通知する
 */
export const resolveLookupRelation = (
  archive: OpenedArchive,
  relation: ArchiveRelation,
  sourceRecord: StoredRecord,
  options?: { subtableRowId?: string }
): LookupResolutionResult => {
  const sourceFieldCode = relation.source.fieldCode;
  const items = sourceFieldCode
    ? extractReferenceItems(
        extractSourceFieldFromRecord(
          sourceRecord,
          sourceFieldCode,
          relation.source.subtableCode,
          options?.subtableRowId
        )
      )
    : [];
  const keyValues = items.map((item) => item.key);
  const base: Omit<LookupResolutionResult, 'status' | 'reason'> = {
    relation,
    copiedKeyValue: keyValues[0] ?? null,
    keyValues,
    targetCollection: null,
    targetRecord: null,
    targetRecords: [],
    matches: [],
    ambiguousRecordIds: [],
    isInferredByKey: false,
    targetIsPartial: false,
    copiedValueDiffers: false,
    mappingDiffs: [],
  };

  if (relation.type !== 'reference' && relation.type !== 'lookup') {
    return {
      ...base,
      status: 'unsupported',
      reason: `リレーション種別「${relation.type}」の解決は未対応です。`,
    };
  }

  if (!sourceFieldCode) {
    return {
      ...base,
      status: 'unsupported',
      reason: '参照元フィールドコードが定義されていません。',
    };
  }

  if (items.length === 0) {
    if (relation.targets.length === 1) {
      const availability = resolveTargetAvailability(archive, relation.targets[0]!);
      if (!availability.available) {
        return { ...base, status: availability.status, reason: availability.reason };
      }
    }
    return {
      ...base,
      targetCollection: firstAvailableCollection(archive, relation),
      status: 'not_found',
      reason: '参照キーが未入力です。',
    };
  }

  const outcomes = items.map((item) => resolveItem(archive, relation, item));
  const matchedGroups = outcomes.flatMap((o) => (o.kind === 'matched' ? o.groups : []));
  const unmatched = outcomes.filter(
    (o): o is Extract<ItemOutcome, { kind: 'unmatched' }> => o.kind === 'unmatched'
  );
  const targetIsPartial = outcomes.some((o) => o.isPartial);
  const isInferredByKey =
    relation.type === 'lookup' || matchedGroups.some((group) => !group.byPrimaryKey);
  const isMulti =
    relation.type === 'reference' && (relation.cardinality === 'many' || items.length > 1);

  if (matchedGroups.length === 0) {
    const first = unmatched[0]!;
    return {
      ...base,
      targetCollection: first.collection,
      targetIsPartial,
      status: combineUnmatchedStatus(unmatched),
      reason: first.reason,
    };
  }

  if (!isMulti) {
    const groups = matchedGroups;
    const allIds = groups.flatMap((g) => g.ids);
    if (allIds.length > 1) {
      return {
        ...base,
        targetCollection: groups[0]!.collection,
        targetIsPartial,
        ambiguousRecordIds: allIds,
        status: 'ambiguous',
        reason: `キー「${keyValues[0]}」に一致するレコードが ${allIds.length} 件あるため、一意に紐付けられません。`,
      };
    }
  }

  const matches = loadMatches(matchedGroups);
  if (matches.length === 0) {
    return {
      ...base,
      targetIsPartial,
      status: 'not_found',
      reason: '参照先レコードの読み込みに失敗しました。',
    };
  }

  const sourceCollection = archive.getCollection(relation.source.archiveCollectionId);
  const mappingDiffs = isMulti
    ? []
    : computeMappingDiffs(
        relation,
        sourceRecord,
        matches[0]!.record,
        options?.subtableRowId,
        sourceCollection,
        matches[0]!.targetCollection
      );
  const isComplete = unmatched.length === 0 && !targetIsPartial;
  return {
    ...base,
    targetCollection: matches[0]!.targetCollection,
    targetRecord: matches[0]!.record,
    targetRecords: matches.map((m) => m.record),
    matches,
    targetIsPartial,
    isInferredByKey,
    copiedValueDiffers: mappingDiffs.length > 0,
    mappingDiffs,
    status: isMulti && !isComplete ? 'partial' : 'resolved',
    reason:
      unmatched.length > 0
        ? '一部の参照キーに一致するレコードがアーカイブ内に見つかりませんでした。'
        : null,
  };
};

/**
 * 汎用外部キー参照（`reference`）解決用のエイリアス。
 */
export const resolveReferenceRelation = resolveLookupRelation;
