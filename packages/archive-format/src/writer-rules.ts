import { isCanonicalFieldType } from './canonical.ts';
import { findUnsupportedFilterOps, type ParsedRelationFilterExpr } from './filter.ts';
import {
  type ArchiveRelation,
  type NormalizedCollectionSchemaFile,
  type ParsedRelationKeyRef,
  RELATION_TYPES,
} from './schema.ts';

/**
 * 書き込み側の規則（仕様 §2「書き込み側の義務」）。
 * 読み取り側は未知の列挙値を前方互換のため受け入れるが、書き込み側は自身が宣言する
 * `formatVersion` で定義済みの値だけを出力しなければならない。
 */

const KNOWN_RELATION_TYPES = new Set<string>(RELATION_TYPES);
const SINGLE_TARGET_RELATION_TYPES = new Set<string>(['lookup', 'relatedRecords', 'action']);
const KEYED_RELATION_TYPES = new Set<string>(['reference', 'lookup']);
/** サブテーブル内フィールドとして書き込み禁止の標準型（1階層明細原則・主キー重複防止）。 */
export const SUBTABLE_DISALLOWED_FIELD_TYPES = ['subtable', 'related_list', 'record_id'] as const;
const SUBTABLE_DISALLOWED_FIELD_TYPE_SET = new Set<string>(SUBTABLE_DISALLOWED_FIELD_TYPES);

/** 書き込み側が出力してよい（このバージョンで定義済みの）リレーション種別か。 */
export const isKnownRelationType = (type: string): boolean => KNOWN_RELATION_TYPES.has(type);

const isUsableKey = (key: ParsedRelationKeyRef | undefined): boolean =>
  key !== undefined && key.kind !== '$unsupported';

const describeFilterIssues = (
  label: string,
  expr: ParsedRelationFilterExpr | null | undefined
): string[] =>
  findUnsupportedFilterOps(expr).map((op) => `${label} uses unknown filter operator "${op}".`);

/**
 * schema.json の全フィールド（サブテーブル内を含む）が既知の標準型であることを検証し、問題点を返す。
 */
export const findSchemaWriteIssues = (schema: NormalizedCollectionSchemaFile): string[] => {
  const issues: string[] = [];
  for (const field of schema.fields) {
    if (!isCanonicalFieldType(field.type)) {
      issues.push(`Field "${field.code}" has unknown type "${field.type}".`);
    }
    for (const sub of field.subtableFields ?? []) {
      if (!isCanonicalFieldType(sub.type)) {
        issues.push(`Subtable field "${field.code}.${sub.code}" has unknown type "${sub.type}".`);
      } else if (SUBTABLE_DISALLOWED_FIELD_TYPE_SET.has(sub.type)) {
        issues.push(`Subtable field "${field.code}.${sub.code}" cannot have type "${sub.type}".`);
      }
    }
  }
  return issues;
};

/**
 * リレーション定義が種別ごとの必須要件を満たすか検証し、問題点を返す。
 * 読み取り側はこれらを満たさない定義を拒否せず `unsupported` として扱う。
 */
export const findRelationWriteIssues = (relation: ArchiveRelation): string[] => {
  const label = `Relation "${relation.id}"`;
  const issues: string[] = [];

  if (!KNOWN_RELATION_TYPES.has(relation.type)) {
    issues.push(`${label} has unknown type "${relation.type}".`);
    return issues;
  }

  if (KEYED_RELATION_TYPES.has(relation.type) && !relation.source.fieldCode) {
    issues.push(`${label} (${relation.type}) must declare source.fieldCode.`);
  }
  if (relation.source.subtableCode && !relation.source.fieldCode) {
    issues.push(`${label} declares source.subtableCode without source.fieldCode.`);
  }

  if (SINGLE_TARGET_RELATION_TYPES.has(relation.type) && relation.targets.length !== 1) {
    issues.push(`${label} (${relation.type}) must have exactly one target.`);
  }

  for (const [index, target] of relation.targets.entries()) {
    const targetLabel = `${label} target[${index}]`;
    if (target.status === 'included' && target.archiveCollectionId === null) {
      issues.push(`${targetLabel} is "included" but archiveCollectionId is null.`);
    }
    if (target.status !== 'included' && target.archiveCollectionId !== null) {
      issues.push(`${targetLabel} is "${target.status}" but archiveCollectionId is set.`);
    }
    if (KEYED_RELATION_TYPES.has(relation.type) && !isUsableKey(target.key)) {
      issues.push(`${targetLabel} must declare a key ({ kind: 'record_id' | 'field' }).`);
    }
  }

  if (relation.type === 'relatedRecords') {
    if (!relation.join || relation.join.length === 0) {
      issues.push(`${label} (relatedRecords) must declare at least one join condition.`);
    } else if (relation.join.some((j) => !isUsableKey(j.sourceKey) || !isUsableKey(j.targetKey))) {
      issues.push(`${label} has a join condition with an unknown key kind.`);
    }
  }

  issues.push(...describeFilterIssues(label, relation.filter));
  return issues;
};

/**
 * リレーションが参照するアーカイブ内コレクション（`source.archiveCollectionId` と `included` な参照先の
 * `archiveCollectionId`）がアーカイブに実在するか検証し、問題点を返す。
 */
export const findRelationCollectionIssues = (
  relation: ArchiveRelation,
  archiveCollectionIds: ReadonlySet<string>
): string[] => {
  const label = `Relation "${relation.id}"`;
  const issues: string[] = [];
  if (!archiveCollectionIds.has(relation.source.archiveCollectionId)) {
    issues.push(
      `${label} source collection "${relation.source.archiveCollectionId}" is not in the archive.`
    );
  }
  for (const [index, target] of relation.targets.entries()) {
    if (
      target.status === 'included' &&
      target.archiveCollectionId !== null &&
      !archiveCollectionIds.has(target.archiveCollectionId)
    ) {
      issues.push(
        `${label} target[${index}] collection "${target.archiveCollectionId}" is not in the archive.`
      );
    }
  }
  return issues;
};
