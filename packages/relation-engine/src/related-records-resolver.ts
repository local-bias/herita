import type { LoadedArchiveCollection, OpenedArchive, StoredRecord } from '@herita/archive-core';
import {
  type ArchiveRelation,
  findUnsupportedFilterOps,
  type RelationJoinCondition,
  type RelationResolutionStatus,
} from '@herita/archive-format';
import {
  evaluateRelationFilter,
  extractFieldComparableValues,
  sortRecordsByClauses,
} from './query-evaluator.ts';
import {
  findRecordIdsByKey,
  isUsableKeyRef,
  resolveTargetAvailability,
} from './relation-targets.ts';

export type RelatedRecordsResolutionResult = {
  relation: ArchiveRelation;
  status: RelationResolutionStatus;
  targetCollection: LoadedArchiveCollection | null;
  records: StoredRecord[];
  displayFields: string[];
  reason: string | null;
  warning: string | null;
};

type UsableJoin = {
  sourceKey: Extract<RelationJoinCondition['sourceKey'], { kind: 'record_id' | 'field' }>;
  targetKey: Extract<RelationJoinCondition['targetKey'], { kind: 'record_id' | 'field' }>;
};

const toUsableJoins = (relation: ArchiveRelation): UsableJoin[] | null => {
  const join = relation.join ?? [];
  if (join.length === 0) return null;
  const usable: UsableJoin[] = [];
  for (const cond of join) {
    if (!isUsableKeyRef(cond.sourceKey) || !isUsableKeyRef(cond.targetKey)) return null;
    usable.push({ sourceKey: cond.sourceKey, targetKey: cond.targetKey });
  }
  return usable;
};

const sourceKeyValues = (
  archive: OpenedArchive,
  relation: ArchiveRelation,
  sourceRecord: StoredRecord,
  key: UsableJoin['sourceKey']
): string[] => {
  if (key.kind === 'record_id') return [sourceRecord.recordId];
  const sourceCollection = archive.getCollection(relation.source.archiveCollectionId);
  return extractFieldComparableValues(
    sourceRecord,
    key.fieldCode,
    sourceCollection?.schema.fields,
    key.subtableCode
  ).values;
};

/**
 * 全結合条件（AND）を満たす参照先レコードIDを求める。いずれかの条件の結合元が空なら空集合。
 */
const findJoinedRecordIds = (
  archive: OpenedArchive,
  relation: ArchiveRelation,
  sourceRecord: StoredRecord,
  targetCollection: LoadedArchiveCollection,
  joins: readonly UsableJoin[]
): string[] => {
  const matchedPerJoin = joins.map((join) => {
    const matched = new Set<string>();
    for (const value of sourceKeyValues(archive, relation, sourceRecord, join.sourceKey)) {
      for (const id of findRecordIdsByKey(targetCollection, join.targetKey, value, {
        topLevelOnly: false,
      })) {
        matched.add(id);
      }
    }
    return matched;
  });
  const [first, ...rest] = matchedPerJoin;
  if (!first) return [];
  return [...first].filter((id) => rest.every((matched) => matched.has(id)));
};

/**
 * 関連レコード一覧を取得済みアーカイブデータから再評価する。
 * - 結合条件は `join[]`（すべての AND）で明示されたキーだけを使う
 * - 未対応条件（`sourceFilter.evaluable === false` や未知の演算子）は無視せず `unsupported` を明示
 * - 参照先コレクションが `partial` の場合は `partial` とし、0件を完全な0件と断定しない
 */
export const resolveRelatedRecordsRelation = (
  archive: OpenedArchive,
  relation: ArchiveRelation,
  sourceRecord: StoredRecord
): RelatedRecordsResolutionResult => {
  const displayFields = relation.displayFields ?? [];
  const result = (
    status: RelationResolutionStatus,
    fields: Partial<Omit<RelatedRecordsResolutionResult, 'relation' | 'status' | 'displayFields'>>
  ): RelatedRecordsResolutionResult => ({
    relation,
    status,
    targetCollection: null,
    records: [],
    displayFields,
    reason: null,
    warning: null,
    ...fields,
  });

  if (relation.type !== 'relatedRecords' || relation.targets.length !== 1) {
    return result('unsupported', {
      reason: 'この関連レコード一覧の定義形式は評価に対応していません。',
    });
  }

  const availability = resolveTargetAvailability(archive, relation.targets[0]!);
  if (!availability.available) {
    return result(availability.status, { reason: availability.reason });
  }
  const targetCollection = availability.collection;

  // 元条件式が静的評価不能（動的関数や未対応方言）な場合は黙殺せず unsupported を明示
  if (relation.sourceFilter && !relation.sourceFilter.evaluable) {
    const detail =
      relation.sourceFilter.unsupportedReason ??
      `${relation.sourceFilter.dialect} の条件式は静的評価に対応していません。`;
    return result('unsupported', {
      targetCollection,
      reason: `フィルター条件を評価できないため一覧を表示しません（${detail}）`,
      warning: `元条件 (${relation.sourceFilter.dialect}): ${relation.sourceFilter.expression}`,
    });
  }

  const unsupportedOps = findUnsupportedFilterOps(relation.filter);
  if (unsupportedOps.length > 0) {
    return result('unsupported', {
      targetCollection,
      reason: `フィルター条件に未対応の演算子（${unsupportedOps.join(', ')}）が含まれるため一覧を表示しません。`,
    });
  }

  const joins = toUsableJoins(relation);
  if (!joins) {
    return result('unsupported', {
      targetCollection,
      reason: '関連レコード一覧の結合条件の定義が不足しているか、未対応の形式です。',
    });
  }

  const isPartial = availability.isPartial;
  const ids = findJoinedRecordIds(archive, relation, sourceRecord, targetCollection, joins);
  const candidates = targetCollection.reader.getRecordsByIds(ids);
  const filtered = candidates.filter((rec) =>
    evaluateRelationFilter(rec, relation.filter, targetCollection.schema.fields)
  );
  const sorted = sortRecordsByClauses(
    filtered,
    relation.sort ?? [],
    targetCollection.schema.fields
  );

  return result(isPartial ? 'partial' : 'resolved', {
    targetCollection,
    records: sorted,
    warning: isPartial
      ? '参照先コレクションは部分取得のため、ここに表示される一覧は取得済みデータのみに基づく結果です。'
      : null,
  });
};
