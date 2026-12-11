import {
  type CanonicalAddress,
  type CanonicalCurrencyValue,
  type CanonicalEntity,
  type CanonicalFieldType,
  type CanonicalFieldValue,
  type CanonicalFileRef,
  type CanonicalRecordInput,
  type CanonicalSubtableRow,
  type CanonicalTemporalRange,
  type NormalizedField,
  type NormalizedSubtableField,
  normalizeDateTimeForIndex,
  normalizeTemporalRangeForIndex,
  normalizeTemporalValueForIndex,
  type RecordBodyFormat,
  resolveFieldType,
} from '@herita/archive-format';
import {
  bodyToSearchText,
  collectAnnotationSearchParts,
  type ExtractedCommentRow,
  type ExtractedHistoryRow,
  extractCommentRows,
  extractHistoryRows,
  resolveBodyFormat,
  stripHtmlForSearch,
} from './annotation-extractor.ts';

export type { DiscoveredAttachmentRef } from './attachment-refs.ts';
export { collectAttachmentRefsFromRecords } from './attachment-refs.ts';

export type ExtractedRecordMeta = {
  recordId: string;
  revision: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  creatorId: string | null;
  creatorName: string | null;
  creatorJson: string | null;
  modifierId: string | null;
  modifierName: string | null;
  modifierJson: string | null;
  fieldsJson: string;
  bodyFormat: RecordBodyFormat | null;
  body: string | null;
  sourceRawJson: string | null;
};

export type ExtractedFieldValueRow = {
  recordId: string;
  fieldCode: string;
  subtableCode: string | null;
  rowId: string | null;
  valueType: CanonicalFieldType;
  textValue: string | null;
  numValue: number | null;
  dateValue: string | null;
  rawValueJson: string | null;
};

export type ExtractedRecordBundle = {
  meta: ExtractedRecordMeta;
  fieldValues: ExtractedFieldValueRow[];
  comments: ExtractedCommentRow[];
  history: ExtractedHistoryRow[];
  searchText: string;
  /** RFC 3339 等の規定形式でないため日時索引に載らなかった値の件数 */
  invalidTemporalValueCount: number;
};

const TEMPORAL_FIELD_TYPES = new Set<CanonicalFieldType>([
  'date',
  'time',
  'datetime',
  'date_range',
  'datetime_range',
  'created_at',
  'updated_at',
]);

const ENTITY_FIELD_TYPES = new Set<CanonicalFieldType>([
  'user',
  'group',
  'created_by',
  'updated_by',
]);

/** 数値索引（`num_value`）を持つ型。`autonumber` は数値として解釈できる場合のみ数値索引も持つ。 */
const NUMERIC_FIELD_TYPES = new Set<CanonicalFieldType>([
  'number',
  'currency',
  'percent',
  'duration',
  'rating',
  'autonumber',
]);

const ADDRESS_PART_KEYS = ['postalCode', 'country', 'region', 'city', 'street'] as const;

const isRecordObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const toNullableString = (v: unknown): string | null =>
  typeof v === 'string' && v.length > 0 ? v : null;

const parseFiniteNumber = (v: unknown): number | null => {
  if (typeof v === 'number') {
    return Number.isFinite(v) ? v : null;
  }
  if (typeof v === 'string' && v.trim() !== '') {
    const parsed = Number(v);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

const inferFallbackFieldType = (value: CanonicalFieldValue): CanonicalFieldType => {
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'string') return 'text';
  if (Array.isArray(value)) {
    if (value.every((v) => typeof v === 'string')) return 'multi_select';
    return 'json';
  }
  return 'json';
};

type FieldValueContext = {
  rows: ExtractedFieldValueRow[];
  searchParts: string[];
  recordId: string;
  fieldCode: string;
  subtableCode: string | null;
  rowId: string | null;
  valueType: CanonicalFieldType;
  fieldFormat: 'html' | 'markdown' | undefined;
  resolvedCurrencyCode: string | null;
  optionLabelByValue: ReadonlyMap<string, string>;
  stats: { invalidTemporalValueCount: number };
};

const toTrimmedNonEmpty = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const resolveCurrencyCodeForField = (
  fieldSchema: NormalizedSubtableField | undefined,
  recordFields: Readonly<Record<string, CanonicalFieldValue>>,
  subtableRowFields?: Readonly<Record<string, CanonicalFieldValue>>
): string | null => {
  if (!fieldSchema || resolveFieldType(fieldSchema.type) !== 'currency') return null;
  const refCode = fieldSchema.currencyFieldCode;
  if (refCode) {
    const fromRow = subtableRowFields ? toTrimmedNonEmpty(subtableRowFields[refCode]) : null;
    if (fromRow) return fromRow;
    const fromRecord = toTrimmedNonEmpty(recordFields[refCode]);
    if (fromRecord) return fromRecord;
  }
  return toTrimmedNonEmpty(fieldSchema.currencyCode);
};

const pushRow = (
  ctx: FieldValueContext,
  values: Pick<ExtractedFieldValueRow, 'textValue' | 'numValue' | 'dateValue' | 'rawValueJson'>
): void => {
  ctx.rows.push({
    recordId: ctx.recordId,
    fieldCode: ctx.fieldCode,
    subtableCode: ctx.subtableCode,
    rowId: ctx.rowId,
    valueType: ctx.valueType,
    ...values,
  });
};

const pushSearchTerm = (ctx: FieldValueContext, term: string | null): void => {
  if (!term) return;
  ctx.searchParts.push(term);
  const label = ctx.optionLabelByValue.get(term);
  if (label && label !== term) ctx.searchParts.push(label);
};

const pushEntity = (ctx: FieldValueContext, entity: CanonicalEntity): void => {
  const id = toNullableString(entity.id);
  const code = toNullableString(entity.code);
  const name = toNullableString(entity.name);
  const email = toNullableString(entity.email);
  const primary = id ?? code ?? email ?? name;
  if (!primary) return;
  pushRow(ctx, {
    textValue: primary,
    numValue: null,
    dateValue: null,
    rawValueJson: JSON.stringify(entity),
  });
  if (name) ctx.searchParts.push(name);
  if (code && code !== name) ctx.searchParts.push(code);
  if (email && email !== name && email !== code) ctx.searchParts.push(email);
  if (id && id !== name && id !== code && id !== email) ctx.searchParts.push(id);
};

const pushReferenceItem = (ctx: FieldValueContext, item: unknown): void => {
  if (typeof item === 'string' || (typeof item === 'number' && Number.isFinite(item))) {
    const key = String(item);
    if (key.length === 0) return;
    pushRow(ctx, {
      textValue: key,
      numValue: parseFiniteNumber(key),
      dateValue: null,
      rawValueJson: null,
    });
    ctx.searchParts.push(key);
    return;
  }
  if (!isRecordObject(item)) return;
  const key = toNullableString(item.key);
  if (!key) return;
  pushRow(ctx, {
    textValue: key,
    numValue: parseFiniteNumber(key),
    dateValue: null,
    rawValueJson: JSON.stringify(item),
  });
  ctx.searchParts.push(key);
  const label = toNullableString(item.label);
  if (label && label !== key) ctx.searchParts.push(label);
  if (Array.isArray(item.relationLabels)) {
    for (const relLabel of item.relationLabels) {
      if (typeof relLabel === 'string' && relLabel.trim().length > 0) {
        ctx.searchParts.push(relLabel.trim());
      }
    }
  }
};

const formatAddressText = (address: CanonicalAddress): string | null => {
  const formatted = toNullableString(address.formatted);
  if (formatted) return formatted;
  const parts = ADDRESS_PART_KEYS.map((key) => toNullableString(address[key])).filter(
    (part): part is string => part !== null
  );
  return parts.length > 0 ? parts.join(' ') : null;
};

const pushStructuredObject = (ctx: FieldValueContext, value: Record<string, unknown>): boolean => {
  if (ctx.valueType === 'currency' && 'amount' in value) {
    const curr = value as Partial<CanonicalCurrencyValue>;
    const amountNum = parseFiniteNumber(curr.amount);
    const amountText =
      typeof curr.amount === 'string'
        ? curr.amount.trim()
        : amountNum !== null
          ? String(amountNum)
          : null;
    const currencyCode = toTrimmedNonEmpty(curr.currency) ?? ctx.resolvedCurrencyCode;
    const textValue =
      amountText && currencyCode ? `${amountText} ${currencyCode}` : (amountText ?? currencyCode);
    pushRow(ctx, {
      textValue,
      numValue: amountNum,
      dateValue: null,
      rawValueJson: JSON.stringify(value),
    });
    if (textValue) ctx.searchParts.push(textValue);
    return true;
  }
  if (ctx.valueType === 'date_range' || ctx.valueType === 'datetime_range') {
    const range = value as Partial<CanonicalTemporalRange>;
    const start = toTrimmedNonEmpty(range.start);
    const end = toTrimmedNonEmpty(range.end);
    if (!start && !end) {
      return true;
    }
    const dateValue = normalizeTemporalRangeForIndex(ctx.valueType, value);
    if ((start || end) && dateValue === null) {
      ctx.stats.invalidTemporalValueCount++;
    }
    const textValue = start && end ? `${start} ~ ${end}` : (start ?? end);
    pushRow(ctx, {
      textValue,
      numValue: null,
      dateValue,
      rawValueJson: JSON.stringify(value),
    });
    if (textValue) ctx.searchParts.push(textValue);
    return true;
  }
  if (ctx.valueType === 'address') {
    const text = formatAddressText(value as CanonicalAddress);
    pushRow(ctx, {
      textValue: text,
      numValue: null,
      dateValue: null,
      rawValueJson: JSON.stringify(value),
    });
    if (text) ctx.searchParts.push(text);
    return true;
  }
  if (ctx.valueType === 'geo') {
    const lat = parseFiniteNumber(value.lat);
    const lng = parseFiniteNumber(value.lng);
    const text = lat !== null && lng !== null ? `${lat},${lng}` : null;
    pushRow(ctx, {
      textValue: text,
      numValue: null,
      dateValue: null,
      rawValueJson: JSON.stringify(value),
    });
    return true;
  }
  return false;
};

const pushStringValue = (ctx: FieldValueContext, value: string): void => {
  if (value.length === 0) return;
  let dateValue: string | null = null;
  if (TEMPORAL_FIELD_TYPES.has(ctx.valueType)) {
    dateValue = normalizeTemporalValueForIndex(ctx.valueType, value) ?? null;
    if (dateValue === null) ctx.stats.invalidTemporalValueCount++;
  }
  const isHtmlRichText = ctx.valueType === 'rich_text' && ctx.fieldFormat !== 'markdown';
  const textValue = isHtmlRichText ? stripHtmlForSearch(value) : value;
  pushRow(ctx, {
    textValue,
    numValue:
      NUMERIC_FIELD_TYPES.has(ctx.valueType) || ctx.valueType === 'reference'
        ? parseFiniteNumber(value)
        : null,
    dateValue,
    rawValueJson: isHtmlRichText ? JSON.stringify(value) : null,
  });
  if (textValue.length > 0) {
    pushSearchTerm(ctx, textValue);
    if (ctx.valueType === 'currency' && ctx.resolvedCurrencyCode) {
      ctx.searchParts.push(`${textValue} ${ctx.resolvedCurrencyCode}`);
    }
  }
};

const pushArrayValue = (ctx: FieldValueContext, value: unknown[]): void => {
  if (ENTITY_FIELD_TYPES.has(ctx.valueType)) {
    for (const item of value) {
      if (isRecordObject(item)) pushEntity(ctx, item as CanonicalEntity);
    }
    return;
  }
  if (ctx.valueType === 'file') {
    for (const item of value) {
      if (!isRecordObject(item)) continue;
      const file = item as CanonicalFileRef;
      const name = toNullableString(file.name);
      pushRow(ctx, {
        textValue: name,
        numValue: parseFiniteNumber(file.sizeBytes),
        dateValue: null,
        rawValueJson: JSON.stringify(item),
      });
      if (name) ctx.searchParts.push(name);
    }
    return;
  }
  if (ctx.valueType === 'reference') {
    for (const item of value) pushReferenceItem(ctx, item);
    return;
  }
  if (ctx.valueType === 'multi_select') {
    for (const item of value) {
      const str =
        typeof item === 'string'
          ? item
          : typeof item === 'number' && Number.isFinite(item)
            ? String(item)
            : '';
      if (str.length === 0) continue;
      pushRow(ctx, { textValue: str, numValue: null, dateValue: null, rawValueJson: null });
      pushSearchTerm(ctx, str);
    }
    return;
  }
  pushRow(ctx, {
    textValue: null,
    numValue: null,
    dateValue: null,
    rawValueJson: JSON.stringify(value),
  });
};

const pushFieldValue = (
  base: Omit<
    FieldValueContext,
    'valueType' | 'fieldFormat' | 'resolvedCurrencyCode' | 'optionLabelByValue'
  >,
  fieldSchema: NormalizedSubtableField | undefined,
  value: CanonicalFieldValue,
  recordFields: Readonly<Record<string, CanonicalFieldValue>>,
  subtableRowFields?: Readonly<Record<string, CanonicalFieldValue>>
): void => {
  if (value === null || value === undefined) return;

  const valueType = fieldSchema
    ? resolveFieldType(fieldSchema.type)
    : inferFallbackFieldType(value);
  const optionLabelByValue = new Map<string, string>(
    (fieldSchema?.options ?? []).map((opt) => [opt.value, opt.label])
  );
  const resolvedCurrencyCode = resolveCurrencyCodeForField(
    fieldSchema,
    recordFields,
    subtableRowFields
  );
  const ctx: FieldValueContext = {
    ...base,
    valueType,
    fieldFormat: fieldSchema?.format,
    resolvedCurrencyCode,
    optionLabelByValue,
  };

  if (typeof value === 'boolean') {
    pushRow(ctx, {
      textValue: value ? 'true' : 'false',
      numValue: value ? 1 : 0,
      dateValue: null,
      rawValueJson: null,
    });
    return;
  }
  if (typeof value === 'string') {
    pushStringValue(ctx, value);
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return;
    const textValue = String(value);
    pushRow(ctx, { textValue, numValue: value, dateValue: null, rawValueJson: null });
    ctx.searchParts.push(textValue);
    if (ctx.valueType === 'currency' && ctx.resolvedCurrencyCode) {
      ctx.searchParts.push(`${textValue} ${ctx.resolvedCurrencyCode}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    pushArrayValue(ctx, value);
    return;
  }
  if (ENTITY_FIELD_TYPES.has(valueType)) {
    pushEntity(ctx, value as CanonicalEntity);
    return;
  }
  if (valueType === 'reference') {
    pushReferenceItem(ctx, value);
    return;
  }
  if (pushStructuredObject(ctx, value as Record<string, unknown>)) return;

  pushRow(ctx, {
    textValue: null,
    numValue: null,
    dateValue: null,
    rawValueJson: JSON.stringify(value),
  });
};

/**
 * レコードのシステム日時（作成・更新日時）を索引・ソート用に UTC へ正規化する。
 * 規定形式でない値は失わないよう原文のまま保持し、不正件数として計上する。
 */
const normalizeRecordTimestamp = (
  value: string | null | undefined,
  stats: { invalidTemporalValueCount: number }
): string | null => {
  if (!value) return null;
  const normalized = normalizeDateTimeForIndex(value);
  if (normalized === null) {
    stats.invalidTemporalValueCount++;
    return value;
  }
  return normalized;
};

const extractSubtableRows = (
  base: Omit<
    FieldValueContext,
    | 'valueType'
    | 'fieldFormat'
    | 'resolvedCurrencyCode'
    | 'optionLabelByValue'
    | 'fieldCode'
    | 'subtableCode'
    | 'rowId'
  >,
  subtableCode: string,
  fieldSchema: NormalizedField,
  rows: unknown[],
  recordFields: Readonly<Record<string, CanonicalFieldValue>>
): void => {
  const subSchemaMap = new Map<string, NormalizedSubtableField>(
    (fieldSchema.subtableFields ?? []).map((sf) => [sf.code, sf])
  );
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const subRow = rows[rowIndex] as CanonicalSubtableRow | undefined;
    if (!subRow || !isRecordObject(subRow) || !isRecordObject(subRow.fields)) continue;
    const rowId =
      typeof subRow.rowId === 'string' && subRow.rowId.length > 0
        ? subRow.rowId
        : String(rowIndex + 1);
    for (const [subFieldCode, subVal] of Object.entries(subRow.fields)) {
      pushFieldValue(
        { ...base, fieldCode: subFieldCode, subtableCode, rowId },
        subSchemaMap.get(subFieldCode),
        subVal,
        recordFields,
        subRow.fields
      );
    }
  }
};

export const extractRecordForSqlite = (
  record: CanonicalRecordInput,
  schemaFields: readonly NormalizedField[]
): ExtractedRecordBundle => {
  const fieldSchemaMap = new Map<string, NormalizedField>(schemaFields.map((f) => [f.code, f]));
  const fieldValues: ExtractedFieldValueRow[] = [];
  const searchParts: string[] = [record.recordId];
  const stats = { invalidTemporalValueCount: 0 };

  const pushRecordEntitySearch = (entity: CanonicalEntity | null | undefined) => {
    if (!entity) return;
    for (const term of [entity.name, entity.code, entity.email]) {
      if (typeof term === 'string' && term.length > 0 && !searchParts.includes(term)) {
        searchParts.push(term);
      }
    }
  };
  pushRecordEntitySearch(record.creator);
  pushRecordEntitySearch(record.modifier);

  const base = { rows: fieldValues, searchParts, recordId: record.recordId, stats };
  for (const [fieldCode, value] of Object.entries(record.fields)) {
    if (value === null || value === undefined) continue;
    const fieldSchema = fieldSchemaMap.get(fieldCode);
    if (fieldSchema && resolveFieldType(fieldSchema.type) === 'subtable' && Array.isArray(value)) {
      extractSubtableRows(base, fieldCode, fieldSchema, value, record.fields);
      continue;
    }
    pushFieldValue(
      { ...base, fieldCode, subtableCode: null, rowId: null },
      fieldSchema,
      value,
      record.fields
    );
  }

  const bodyText = bodyToSearchText(record.body);
  if (bodyText.length > 0) searchParts.push(bodyText);

  const comments = extractCommentRows(record.recordId, record.comments, stats);
  const history = extractHistoryRows(record.recordId, record.history, stats);
  searchParts.push(...collectAnnotationSearchParts(comments, history));

  const hasBody = record.body !== null && record.body !== undefined;
  return {
    meta: {
      recordId: record.recordId,
      revision: record.revision ?? null,
      createdAt: normalizeRecordTimestamp(record.createdAt, stats),
      updatedAt: normalizeRecordTimestamp(record.updatedAt, stats),
      creatorId: record.creator?.id ?? null,
      creatorName: record.creator?.name ?? null,
      creatorJson: record.creator ? JSON.stringify(record.creator) : null,
      modifierId: record.modifier?.id ?? null,
      modifierName: record.modifier?.name ?? null,
      modifierJson: record.modifier ? JSON.stringify(record.modifier) : null,
      fieldsJson: JSON.stringify(record.fields),
      bodyFormat: hasBody ? resolveBodyFormat(record.body?.format) : null,
      body: hasBody && typeof record.body?.content === 'string' ? record.body.content : null,
      sourceRawJson: record.sourceRaw !== undefined ? JSON.stringify(record.sourceRaw) : null,
    },
    fieldValues,
    comments,
    history,
    searchText: searchParts.join(' ').normalize('NFKC').toLowerCase(),
    invalidTemporalValueCount: stats.invalidTemporalValueCount,
  };
};
