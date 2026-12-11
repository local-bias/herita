import type { StoredRecord } from '@herita/archive-core';
import {
  type CanonicalEntity,
  type CanonicalFieldType,
  type CanonicalFieldValue,
  type CanonicalSubtableRow,
  type NormalizedField,
  normalizeDateTimeOrDateForIndex,
  normalizeTemporalFilterBound,
  normalizeTemporalValueForIndex,
  type ParsedRelationFilterExpr,
  type RelationFilterScalar,
  type RelationSortClause,
  resolveFieldType,
} from '@herita/archive-format';

import { compareParsedDecimalKeys, parseDecimalKey } from './decimal-key.ts';

const TEMPORAL_COMPARE_TYPES = new Set<CanonicalFieldType>([
  'date',
  'time',
  'datetime',
  'date_range',
  'datetime_range',
  'created_at',
  'updated_at',
]);

/** 数値として比較・ソートする型 */
const NUMERIC_COMPARE_TYPES = new Set<CanonicalFieldType>([
  'number',
  'currency',
  'percent',
  'duration',
  'rating',
  'autonumber',
]);

/** `reference` 型でも元システムの型が数値系（kintone の NUMBER ルックアップ等）なら数値比較を適用する */
const NUMERIC_REFERENCE_SOURCE_TYPES = new Set<string>(['NUMBER', 'CALC']);

/** `reference` 型の `sourceType` が数値系であるかを判定する。 */
export const isNumericReferenceSourceType = (sourceType?: string | null): boolean =>
  typeof sourceType === 'string' && NUMERIC_REFERENCE_SOURCE_TYPES.has(sourceType);

/** 比較・ソートで数値として扱うフィールドかを判定する。 */
export const isNumericComparableField = (
  fieldType: CanonicalFieldType | null,
  sourceType?: string | null
): boolean =>
  fieldType !== null &&
  (NUMERIC_COMPARE_TYPES.has(fieldType) ||
    (fieldType === 'reference' && isNumericReferenceSourceType(sourceType)));

const ALL_DIGITS_RE = /^\d+$/;
const NATURAL_SEGMENT_RE = /\d+|\D+/g;

/**
 * 接頭辞付き採番（`INV-9`, `INV-10` など）を自然順で比較する。
 * 連続する数字部分を任意精度の数値として比較し、数値が等しい場合（`09` と `9` 等）は
 * 原文の辞書順でタイブレークすることで全順序（推移律）を保証する。
 */
const compareNaturalStrings = (left: string, right: string): number => {
  if (left === right) return 0;
  const leftParts = left.match(NATURAL_SEGMENT_RE) ?? [];
  const rightParts = right.match(NATURAL_SEGMENT_RE) ?? [];
  const len = Math.min(leftParts.length, rightParts.length);
  for (let i = 0; i < len; i++) {
    const lp = leftParts[i]!;
    const rp = rightParts[i]!;
    if (lp === rp) continue;
    const lDigits = ALL_DIGITS_RE.test(lp);
    const rDigits = ALL_DIGITS_RE.test(rp);
    if (lDigits && rDigits) {
      const lTrim = lp.replace(/^0+(?=\d)/, '');
      const rTrim = rp.replace(/^0+(?=\d)/, '');
      if (lTrim.length !== rTrim.length) return lTrim.length < rTrim.length ? -1 : 1;
      if (lTrim !== rTrim) return lTrim < rTrim ? -1 : 1;
      continue;
    }
    return lp < rp ? -1 : 1;
  }
  if (leftParts.length !== rightParts.length) {
    return leftParts.length < rightParts.length ? -1 : 1;
  }
  return left < right ? -1 : 1;
};

/**
 * 主キー同士を比較する。両方が全桁数字なら桁数→辞書順で数値順に比較し（巨大な整数でも精度を失わない）、
 * それ以外（UUID 等）は文字列として比較する。全桁数字の主キーは非数字の主キーより前に並ぶ。
 */
const compareRecordIds = (left: string, right: string): number => {
  const isLeftDigits = ALL_DIGITS_RE.test(left);
  const isRightDigits = ALL_DIGITS_RE.test(right);
  // SQLite 側の並び順と揃え、全桁数字の主キーを先に並べる
  if (isLeftDigits !== isRightDigits) return isLeftDigits ? -1 : 1;
  if (isLeftDigits) {
    const l = left.replace(/^0+(?=\d)/, '');
    const r = right.replace(/^0+(?=\d)/, '');
    if (l.length !== r.length) return l.length < r.length ? -1 : 1;
    return l === r ? 0 : l < r ? -1 : 1;
  }
  return left === right ? 0 : left < right ? -1 : 1;
};

const isRecordObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const extractEntityStrings = (entity: Partial<CanonicalEntity>, out: string[]): void => {
  const candidates = [entity.id, entity.code, entity.email, entity.name];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0 && !out.includes(candidate)) {
      out.push(candidate);
    }
  }
};

const flattenCanonicalValue = (value: CanonicalFieldValue | undefined): string[] => {
  if (value === null || value === undefined) return [];
  if (typeof value === 'string') return value.length > 0 ? [value] : [];
  if (typeof value === 'number') return Number.isFinite(value) ? [String(value)] : [];
  if (typeof value === 'boolean') return [value ? 'true' : 'false'];

  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        if (item.length > 0) out.push(item);
      } else if (typeof item === 'number' && Number.isFinite(item)) {
        out.push(String(item));
      } else if (isRecordObject(item) && typeof item.key === 'string') {
        if (item.key.length > 0) out.push(item.key);
      } else if (isRecordObject(item)) {
        extractEntityStrings(item as Partial<CanonicalEntity>, out);
      }
    }
    return out;
  }

  if (isRecordObject(value)) {
    // reference 値のオブジェクト表現（{ key, targetSourceCollectionId?, label? }）は照合キーで比較する
    const obj = value as Record<string, unknown>;
    if (typeof obj.key === 'string') {
      return obj.key.length > 0 ? [obj.key] : [];
    }
    // マルチ通貨オブジェクト表現（{ amount, currency }）は金額で比較する
    if (typeof obj.amount === 'string' && obj.amount.length > 0) {
      return [obj.amount];
    }
    if (typeof obj.amount === 'number' && Number.isFinite(obj.amount)) {
      return [String(obj.amount)];
    }
    if (typeof obj.formatted === 'string' && obj.formatted.length > 0) {
      return [obj.formatted];
    }
    // 期間型（{ start, end, timeZone? }）は開始点（省略時は終了点）で比較・ソートする
    if ('start' in obj || 'end' in obj) {
      const start =
        typeof obj.start === 'string' && obj.start.trim().length > 0 ? obj.start.trim() : null;
      const end = typeof obj.end === 'string' && obj.end.trim().length > 0 ? obj.end.trim() : null;
      const point = start ?? end;
      return point ? [point] : [];
    }
    const out: string[] = [];
    extractEntityStrings(value as Partial<CanonicalEntity>, out);
    return out;
  }

  return [];
};

const findFieldInfo = (
  fieldCode: string,
  schemaFields?: readonly NormalizedField[],
  subtableCode?: string
): { fieldType: CanonicalFieldType | null; sourceType: string | null } => {
  if (!schemaFields) return { fieldType: null, sourceType: null };
  if (subtableCode !== undefined) {
    const parent = schemaFields.find((f) => f.code === subtableCode);
    const sub = parent?.subtableFields?.find((sf) => sf.code === fieldCode);
    return sub
      ? { fieldType: resolveFieldType(sub.type), sourceType: sub.sourceType ?? null }
      : { fieldType: null, sourceType: null };
  }
  for (const field of schemaFields) {
    if (field.code === fieldCode) {
      return { fieldType: resolveFieldType(field.type), sourceType: field.sourceType ?? null };
    }
  }
  for (const field of schemaFields) {
    const sub = field.subtableFields?.find((sf) => sf.code === fieldCode);
    if (sub) {
      return { fieldType: resolveFieldType(sub.type), sourceType: sub.sourceType ?? null };
    }
  }
  return { fieldType: null, sourceType: null };
};

/**
 * レコードから指定フィールドコードの比較用文字列候補を抽出する。
 * `subtableCode` 指定時はそのサブテーブル内のみを検索し、同名フィールドの衝突を防ぐ。
 */
export const extractFieldComparableValues = (
  stored: StoredRecord,
  fieldCode: string,
  schemaFields?: readonly NormalizedField[],
  subtableCode?: string
): { values: string[]; fieldType: CanonicalFieldType | null; sourceType?: string | null } => {
  const { fieldType: schemaType, sourceType } = findFieldInfo(
    fieldCode,
    schemaFields,
    subtableCode
  );

  if (subtableCode === undefined) {
    if (fieldCode in stored.fields) {
      return {
        values: flattenCanonicalValue(stored.fields[fieldCode]),
        fieldType: schemaType,
        sourceType,
      };
    }

    // record_id 型フィールドの値は仕様上 records.record_id と一致するため、値が省略されていても主キーで補う
    if (schemaType === 'record_id') {
      return { values: [stored.recordId], fieldType: 'record_id', sourceType };
    }
  }

  // サブテーブル内フィールド検索
  const subValues: string[] = [];
  const subtableCodes =
    subtableCode !== undefined
      ? [subtableCode]
      : schemaFields
        ? schemaFields.filter((f) => resolveFieldType(f.type) === 'subtable').map((f) => f.code)
        : Object.keys(stored.fields);

  for (const subCode of subtableCodes) {
    const raw = stored.fields[subCode];
    if (!Array.isArray(raw)) continue;
    for (const row of raw) {
      if (!isRecordObject(row) || !isRecordObject((row as Partial<CanonicalSubtableRow>).fields)) {
        continue;
      }
      const rowFields = (row as CanonicalSubtableRow).fields;
      if (fieldCode in rowFields) {
        subValues.push(...flattenCanonicalValue(rowFields[fieldCode]));
      }
    }
  }

  return { values: subValues, fieldType: schemaType, sourceType };
};

const compareScalar = (
  leftRaw: string,
  right: RelationFilterScalar,
  fieldType: CanonicalFieldType | null,
  operator: 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte' = 'eq',
  sourceType?: string | null
): number | null => {
  if (typeof right === 'boolean' || fieldType === 'boolean') {
    const l = leftRaw.toLowerCase();
    const r = typeof right === 'boolean' ? (right ? 'true' : 'false') : String(right).toLowerCase();
    return l === r ? 0 : l < r ? -1 : 1;
  }

  if (fieldType === 'record_id') {
    return compareRecordIds(leftRaw, String(right));
  }

  if (fieldType !== null && TEMPORAL_COMPARE_TYPES.has(fieldType)) {
    const ln = normalizeTemporalValueForIndex(fieldType, leftRaw);
    const rightStr = String(right);
    const rn =
      fieldType === 'datetime' ||
      fieldType === 'created_at' ||
      fieldType === 'updated_at' ||
      fieldType === 'datetime_range'
        ? normalizeDateTimeOrDateForIndex(rightStr) !== null
          ? normalizeTemporalFilterBound(fieldType, operator, rightStr)
          : null
        : normalizeTemporalValueForIndex(fieldType, rightStr);
    if (ln !== null && ln !== undefined && rn !== null && rn !== undefined) {
      return ln === rn ? 0 : ln < rn ? -1 : 1;
    }
    if (operator === 'lt' || operator === 'lte' || operator === 'gt' || operator === 'gte') {
      return null;
    }
  }

  const tryNumeric = typeof right === 'number' || isNumericComparableField(fieldType, sourceType);
  if (tryNumeric) {
    const ld = parseDecimalKey(leftRaw);
    const rd = parseDecimalKey(right as string | number);
    if (ld !== null && rd !== null) {
      return compareParsedDecimalKeys(ld, rd);
    }
    if (ld === null && rd === null) {
      if (fieldType === 'autonumber') {
        return compareNaturalStrings(leftRaw, String(right));
      }
      if (fieldType === 'reference' && sourceType === 'CALC') {
        const rv = String(right);
        return leftRaw === rv ? 0 : leftRaw < rv ? -1 : 1;
      }
    }
    if (operator === 'lt' || operator === 'lte' || operator === 'gt' || operator === 'gte') {
      return null;
    }
  }

  const rv = String(right);
  return leftRaw === rv ? 0 : leftRaw < rv ? -1 : 1;
};

/**
 * 構造化フィルター式をレコードに対して評価する。
 * 未知の演算子ノード（`$unsupported`）は一致しないものとして扱う。呼び出し側は
 * `findUnsupportedFilterOps()` で事前に検出し、結果を `unsupported` として明示すること。
 */
export const evaluateRelationFilter = (
  stored: StoredRecord,
  expr: ParsedRelationFilterExpr | null | undefined,
  schemaFields?: readonly NormalizedField[]
): boolean => {
  if (!expr) return true;

  switch (expr.op) {
    case '$unsupported':
      return false;
    case 'and':
      return expr.conditions.every((cond) => evaluateRelationFilter(stored, cond, schemaFields));
    case 'or':
      return expr.conditions.some((cond) => evaluateRelationFilter(stored, cond, schemaFields));
    case 'not':
      return !evaluateRelationFilter(stored, expr.condition, schemaFields);
    case 'is_empty':
      return (
        extractFieldComparableValues(stored, expr.fieldCode, schemaFields, expr.subtableCode).values
          .length === 0
      );
    case 'is_not_empty':
      return (
        extractFieldComparableValues(stored, expr.fieldCode, schemaFields, expr.subtableCode).values
          .length > 0
      );
    case 'in':
    case 'not_in': {
      const { values, fieldType, sourceType } = extractFieldComparableValues(
        stored,
        expr.fieldCode,
        schemaFields,
        expr.subtableCode
      );
      const matched = expr.value.some((item) => {
        if (item === '' && values.length === 0) return true;
        return values.some((v) => compareScalar(v, item, fieldType, 'eq', sourceType) === 0);
      });
      return expr.op === 'in' ? matched : !matched;
    }
    case 'contains':
    case 'not_contains': {
      const { values } = extractFieldComparableValues(
        stored,
        expr.fieldCode,
        schemaFields,
        expr.subtableCode
      );
      const needle = String(expr.value).toLowerCase();
      const matched =
        needle === '' ? values.length > 0 : values.some((v) => v.toLowerCase().includes(needle));
      return expr.op === 'contains' ? matched : !matched;
    }
    case 'eq':
    case 'neq':
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte': {
      const { values, fieldType, sourceType } = extractFieldComparableValues(
        stored,
        expr.fieldCode,
        schemaFields,
        expr.subtableCode
      );
      if (expr.value === '') {
        if (expr.op === 'eq') return values.length === 0;
        if (expr.op === 'neq') return values.length > 0;
      }
      if (values.length === 0) {
        return expr.op === 'neq';
      }
      switch (expr.op) {
        case 'eq':
          return values.some(
            (v) => compareScalar(v, expr.value, fieldType, 'eq', sourceType) === 0
          );
        case 'neq':
          return values.every(
            (v) => compareScalar(v, expr.value, fieldType, 'neq', sourceType) !== 0
          );
        case 'lt':
          return values.some((v) => {
            const cmp = compareScalar(v, expr.value, fieldType, 'lt', sourceType);
            return cmp !== null && cmp < 0;
          });
        case 'lte':
          return values.some((v) => {
            const cmp = compareScalar(v, expr.value, fieldType, 'lte', sourceType);
            return cmp !== null && cmp <= 0;
          });
        case 'gt':
          return values.some((v) => {
            const cmp = compareScalar(v, expr.value, fieldType, 'gt', sourceType);
            return cmp !== null && cmp > 0;
          });
        case 'gte':
          return values.some((v) => {
            const cmp = compareScalar(v, expr.value, fieldType, 'gte', sourceType);
            return cmp !== null && cmp >= 0;
          });
      }
    }
  }
};

export const sortRecordsByClauses = (
  records: readonly StoredRecord[],
  clauses: readonly RelationSortClause[],
  schemaFields?: readonly NormalizedField[]
): StoredRecord[] => {
  if (clauses.length === 0) return [...records];

  return [...records].sort((a, b) => {
    for (const clause of clauses) {
      const aExtracted = extractFieldComparableValues(a, clause.fieldCode, schemaFields);
      const bExtracted = extractFieldComparableValues(b, clause.fieldCode, schemaFields);
      const aVal = aExtracted.values[0];
      const bVal = bExtracted.values[0];
      const fieldType = aExtracted.fieldType ?? bExtracted.fieldType;
      const sourceType = aExtracted.sourceType ?? bExtracted.sourceType;

      if (aVal === undefined && bVal === undefined) continue;
      if (aVal === undefined) return 1;
      if (bVal === undefined) return -1;

      let cmp = 0;
      if (fieldType === 'record_id') {
        cmp = compareRecordIds(aVal, bVal);
      } else if (fieldType !== null && TEMPORAL_COMPARE_TYPES.has(fieldType)) {
        const an = normalizeTemporalValueForIndex(fieldType, aVal);
        const bn = normalizeTemporalValueForIndex(fieldType, bVal);
        if (an && bn) {
          cmp = an === bn ? 0 : an < bn ? -1 : 1;
        } else {
          cmp = aVal === bVal ? 0 : aVal < bVal ? -1 : 1;
        }
      } else if (isNumericComparableField(fieldType, sourceType)) {
        const ad = parseDecimalKey(aVal);
        const bd = parseDecimalKey(bVal);
        if (ad !== null && bd !== null) {
          cmp = compareParsedDecimalKeys(ad, bd);
        } else if (ad !== null || bd !== null) {
          // 数値として解釈できる値を先に、非数値文字列を後に並べる（混在時の推移律を保証）
          cmp = ad !== null ? -1 : 1;
        } else {
          cmp =
            fieldType === 'autonumber'
              ? compareNaturalStrings(aVal, bVal)
              : aVal === bVal
                ? 0
                : aVal < bVal
                  ? -1
                  : 1;
        }
      } else {
        cmp = aVal === bVal ? 0 : aVal < bVal ? -1 : 1;
      }

      if (cmp !== 0) {
        return clause.direction === 'asc' ? cmp : -cmp;
      }
    }
    return 0;
  });
};
