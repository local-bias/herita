import type { StoredRecord } from '@herita/archive-core';
import {
  type ArchiveRelation,
  type CanonicalAddress,
  type CanonicalEntity,
  type CanonicalFieldType,
  type CanonicalFieldValue,
  type CanonicalReferenceValue,
  type CanonicalTemporalRange,
  type NormalizedField,
  type NormalizedLayoutFile,
  type NormalizedLayoutSection,
  type NormalizedSubtableField,
  type NormalizedViewsFile,
  normalizeDateTimeForIndex,
  type ParsedRelationFilterExpr,
  resolveFieldType,
  resolveReferenceDirection,
} from '@herita/archive-format';

const MAX_DEFAULT_COLUMNS = 7;
const MAX_GROUPED_DIGITS = 18;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;

/** スキーマ上の型（未知の将来型を含む）を表示用の標準型へ解決する。未定義はそのまま返す。 */
export const resolveOptionalFieldType = (
  type: string | null | undefined
): CanonicalFieldType | undefined => (type ? resolveFieldType(type) : undefined);

const LIST_EXCLUDED_TYPES = new Set<CanonicalFieldType>([
  'related_list',
  'subtable',
  'rich_text',
  'file',
  'json',
  'geo',
]);

/**
 * 正規化 `views.json` から既定一覧の表示列を抽出する。
 * 見つからない場合はスキーマ定義順（related_list / subtable / rich_text / file / json を後回し）で返す。
 */
export const resolveDefaultListColumns = (
  schemaFields: readonly NormalizedField[],
  viewsFile?: NormalizedViewsFile
): string[] => {
  const validCodes = new Set(
    schemaFields.filter((f) => resolveFieldType(f.type) !== 'related_list').map((f) => f.code)
  );

  if (viewsFile && Array.isArray(viewsFile.views)) {
    const listViews = viewsFile.views.filter((v) => v.kind === 'list');
    const selected = listViews.find((v) => v.isDefault) ?? listViews[0];
    if (selected) {
      const fields = selected.fields.filter((code) => validCodes.has(code));
      if (fields.length > 0) {
        return fields;
      }
    }
  }

  const preferred = schemaFields
    .filter((f) => !LIST_EXCLUDED_TYPES.has(resolveFieldType(f.type)))
    .map((f) => f.code);

  if (preferred.length > 0) {
    return preferred.slice(0, MAX_DEFAULT_COLUMNS);
  }

  return schemaFields
    .filter((f) => resolveFieldType(f.type) !== 'related_list')
    .slice(0, MAX_DEFAULT_COLUMNS)
    .map((f) => f.code);
};

export type DetailLayoutSection =
  | { kind: 'row'; fieldCodes: string[] }
  | { kind: 'group'; code: string; label: string; rows: Array<{ fieldCodes: string[] }> }
  | { kind: 'subtable'; fieldCode: string; displayFields?: string[] };

/**
 * 正規化 `layout.json` から詳細セクション構造を構築する。
 * レイアウトに含まれないフィールドも取りこぼさず末尾へ補完し、データ欠落を防ぐ。
 */
export const buildDetailLayoutSections = (
  schemaFields: readonly NormalizedField[],
  layoutFile?: NormalizedLayoutFile
): DetailLayoutSection[] => {
  const fieldByCode = new Map<string, NormalizedField>();
  for (const f of schemaFields) {
    fieldByCode.set(f.code, f);
  }

  const sections: DetailLayoutSection[] = [];
  const placed = new Set<string>();

  const filterPlaceableCodes = (codes: readonly string[]): string[] => {
    const out: string[] = [];
    for (const code of codes) {
      if (fieldByCode.has(code) && !placed.has(code)) {
        const field = fieldByCode.get(code)!;
        if (resolveFieldType(field.type) === 'related_list') continue;
        placed.add(code);
        out.push(code);
      }
    }
    return out;
  };

  if (layoutFile && Array.isArray(layoutFile.sections)) {
    for (const sec of layoutFile.sections as NormalizedLayoutSection[]) {
      if (sec.kind === 'row') {
        const codes = filterPlaceableCodes(sec.fieldCodes);
        if (codes.length > 0) {
          sections.push({ kind: 'row', fieldCodes: codes });
        }
      } else if (sec.kind === 'group') {
        const rows: Array<{ fieldCodes: string[] }> = [];
        for (const row of sec.rows) {
          const codes = filterPlaceableCodes(row.fieldCodes);
          if (codes.length > 0) {
            rows.push({ fieldCodes: codes });
          }
        }
        if (rows.length > 0) {
          sections.push({
            kind: 'group',
            code: sec.code,
            label: sec.label || fieldByCode.get(sec.code)?.label || sec.code,
            rows,
          });
        }
      } else if (sec.kind === 'subtable') {
        if (fieldByCode.has(sec.fieldCode) && !placed.has(sec.fieldCode)) {
          placed.add(sec.fieldCode);
          sections.push({
            kind: 'subtable',
            fieldCode: sec.fieldCode,
            ...(sec.displayFields ? { displayFields: sec.displayFields } : {}),
          });
        }
      }
    }
  }

  // レイアウト未配置のフィールドをすべて補完（データ隠蔽ゼロ）
  const remainingNormal: string[] = [];
  const remainingSubtables: string[] = [];
  for (const field of schemaFields) {
    const type = resolveFieldType(field.type);
    if (placed.has(field.code) || type === 'related_list') continue;
    if (type === 'subtable') {
      remainingSubtables.push(field.code);
    } else {
      remainingNormal.push(field.code);
    }
  }

  for (let i = 0; i < remainingNormal.length; i += 2) {
    sections.push({ kind: 'row', fieldCodes: remainingNormal.slice(i, i + 2) });
  }
  for (const subCode of remainingSubtables) {
    sections.push({ kind: 'subtable', fieldCode: subCode });
  }

  return sections;
};

const groupIntegerDigits = (raw: string): string => {
  if (!/^-?\d+(\.\d+)?$/.test(raw) || raw.length > MAX_GROUPED_DIGITS) return raw;
  const [intPart, decPart] = raw.split('.');
  const formattedInt = intPart!.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return decPart !== undefined ? `${formattedInt}.${decPart}` : formattedInt;
};

const formatDuration = (totalSeconds: number): string => {
  const sign = totalSeconds < 0 ? '-' : '';
  // 先に秒単位へ丸め、59.6 秒が「0:00:60」と表示されるような繰り上がり漏れを防ぐ
  const abs = Math.round(Math.abs(totalSeconds));
  const hours = Math.floor(abs / SECONDS_PER_HOUR);
  const minutes = Math.floor((abs % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE);
  const seconds = abs % SECONDS_PER_MINUTE;
  return `${sign}${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
};

export type FieldFormatContext = {
  recordFields?: Readonly<Record<string, CanonicalFieldValue>>;
  subtableRowFields?: Readonly<Record<string, CanonicalFieldValue>>;
  timezone?: string;
  locale?: string;
};

export type DateTimeFormatOptions = {
  timezone?: string;
  locale?: string;
};

const toTrimmedNonEmpty = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const resolveCurrencyCode = (
  fieldSchema?: NormalizedSubtableField,
  context?: FieldFormatContext
): string | undefined => {
  const refCode = fieldSchema?.currencyFieldCode;
  if (refCode && context) {
    const fromSub = toTrimmedNonEmpty(context.subtableRowFields?.[refCode]);
    if (fromSub) return fromSub;
    const fromRec = toTrimmedNonEmpty(context.recordFields?.[refCode]);
    if (fromRec) return fromRec;
  }
  return toTrimmedNonEmpty(fieldSchema?.currencyCode);
};

/**
 * 数値系の値（大桁精度を壊さないよう原文字列を優先）を型と表示属性に応じて整形する。
 */
const formatNumericText = (
  raw: string,
  type: CanonicalFieldType | undefined,
  fieldSchema?: NormalizedSubtableField,
  context?: FieldFormatContext
): string => {
  const numeric = Number(raw);
  switch (type) {
    case 'percent':
      return `${groupIntegerDigits(raw)}%`;
    case 'duration':
      return Number.isFinite(numeric) ? formatDuration(numeric) : raw;
    case 'rating': {
      const max = fieldSchema?.ratingMax;
      return max ? `${raw} / ${max}` : raw;
    }
    case 'currency': {
      const code = resolveCurrencyCode(fieldSchema, context);
      return code ? `${groupIntegerDigits(raw)} ${code}` : groupIntegerDigits(raw);
    }
    case 'number': {
      const grouped = groupIntegerDigits(raw);
      const unit = fieldSchema?.unit;
      if (!unit) return grouped;
      return fieldSchema?.unitPosition === 'before' ? `${unit}${grouped}` : `${grouped}${unit}`;
    }
    default:
      return raw;
  }
};

const NUMERIC_DISPLAY_TYPES = new Set<CanonicalFieldType>([
  'number',
  'currency',
  'percent',
  'duration',
  'rating',
]);

const formatReferenceItem = (ref: Partial<CanonicalReferenceValue>): string => {
  const base =
    typeof ref.label === 'string' && ref.label.length > 0 ? ref.label : String(ref.key ?? '');
  const labels = Array.isArray(ref.relationLabels)
    ? ref.relationLabels.filter((l): l is string => typeof l === 'string' && l.trim().length > 0)
    : [];
  const dir = resolveReferenceDirection(ref.direction);
  const arrow =
    dir === 'outward' ? '→' : dir === 'inward' ? '←' : dir === 'bidirectional' ? '↔' : '';
  if (labels.length === 0 && !arrow) return base;
  const tag = [labels.join('/'), arrow].filter(Boolean).join(' ');
  return `${base} [${tag}]`;
};

const formatObjectItem = (item: Record<string, unknown>): string => {
  if (typeof item.key === 'string') {
    return formatReferenceItem(item as Partial<CanonicalReferenceValue>);
  }
  const entity = item as Partial<CanonicalEntity>;
  return String(entity.name ?? entity.code ?? entity.id ?? JSON.stringify(item));
};

const formatTemporalEndpoint = (
  raw: string | null | undefined,
  type: 'date_range' | 'datetime_range',
  context?: FieldFormatContext
): string => {
  if (typeof raw !== 'string' || raw.trim().length === 0) return '';
  if (
    type === 'datetime_range' &&
    (context?.timezone || context?.locale) &&
    normalizeDateTimeForIndex(raw) !== null
  ) {
    return formatDateTime(raw, { timezone: context.timezone, locale: context.locale });
  }
  return raw;
};

const formatTemporalRange = (
  range: CanonicalTemporalRange,
  type: 'date_range' | 'datetime_range',
  context?: FieldFormatContext
): string => {
  const start = formatTemporalEndpoint(range.start, type, context);
  const end = formatTemporalEndpoint(range.end, type, context);
  if (start && end) return `${start} 〜 ${end}`;
  if (start) return start;
  if (end) return `〜 ${end}`;
  return '—';
};

const formatAddress = (address: CanonicalAddress): string => {
  if (address.formatted) return address.formatted;
  const parts = [address.postalCode, address.country, address.region, address.city, address.street];
  const joined = parts.filter((p): p is string => typeof p === 'string' && p.length > 0).join(' ');
  return joined.length > 0 ? joined : '—';
};

const DATETIME_DISPLAY_TYPES = new Set<CanonicalFieldType>([
  'datetime',
  'created_at',
  'updated_at',
]);

const formatStringValue = (
  value: string,
  type: CanonicalFieldType | undefined,
  fieldSchema?: NormalizedSubtableField,
  context?: FieldFormatContext
): string => {
  if (value.length === 0) return '—';
  if (type === 'rich_text' && fieldSchema?.format !== 'markdown') {
    const stripped = value
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return stripped.length > 0 ? stripped : '—';
  }
  if (type === 'date_range' || type === 'datetime_range') {
    return formatTemporalEndpoint(value, type, context) || '—';
  }
  if (
    type !== undefined &&
    DATETIME_DISPLAY_TYPES.has(type) &&
    (context?.timezone || context?.locale) &&
    normalizeDateTimeForIndex(value) !== null
  ) {
    return formatDateTime(value, { timezone: context.timezone, locale: context.locale });
  }
  if (type !== undefined && NUMERIC_DISPLAY_TYPES.has(type)) {
    return formatNumericText(value, type, fieldSchema, context);
  }
  if (type === 'single_select' && fieldSchema?.options) {
    const matched = fieldSchema.options.find((opt) => opt.value === value);
    if (matched) return matched.label;
  }
  return value;
};

const formatArrayValue = (
  value: readonly unknown[],
  type: CanonicalFieldType | undefined,
  fieldSchema?: NormalizedSubtableField
): string => {
  if (value.length === 0) return '—';
  if (type === 'subtable') return `${value.length} 行`;
  if (type === 'file') return `${value.length} 件の添付`;
  const labelByValue =
    type === 'multi_select' && fieldSchema?.options
      ? new Map(fieldSchema.options.map((o) => [o.value, o.label]))
      : null;
  return value
    .map((item) => {
      if (typeof item === 'string') return labelByValue?.get(item) ?? item;
      if (typeof item === 'number') return String(item);
      if (item && typeof item === 'object')
        return formatObjectItem(item as Record<string, unknown>);
      return '';
    })
    .filter(Boolean)
    .join(', ');
};

/**
 * 正規化フィールド値を一覧セル・詳細表示向けの簡潔な文字列へ整形する（原値は変更しない）。
 * 未知の将来型は `json` として扱う。
 */
export const formatFieldPreviewText = (
  value: CanonicalFieldValue | undefined,
  fieldSchema?: NormalizedSubtableField,
  context?: FieldFormatContext
): string => {
  if (value === null || value === undefined) return '—';
  const type = resolveOptionalFieldType(fieldSchema?.type);

  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return formatStringValue(value, type, fieldSchema, context);
  if (typeof value === 'number') {
    return type !== undefined && NUMERIC_DISPLAY_TYPES.has(type)
      ? formatNumericText(String(value), type, fieldSchema, context)
      : String(value);
  }
  if (Array.isArray(value)) return formatArrayValue(value, type, fieldSchema);

  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if ((type === 'date_range' || type === 'datetime_range') && ('start' in obj || 'end' in obj)) {
      return formatTemporalRange(obj as CanonicalTemporalRange, type, context);
    }
    if (type === 'currency' && 'amount' in obj) {
      const amountRaw =
        typeof obj.amount === 'string'
          ? obj.amount
          : typeof obj.amount === 'number' && Number.isFinite(obj.amount)
            ? String(obj.amount)
            : '';
      const currency = toTrimmedNonEmpty(obj.currency) ?? resolveCurrencyCode(fieldSchema, context);
      if (amountRaw) {
        const grouped = groupIntegerDigits(amountRaw);
        return currency ? `${grouped} ${currency}` : grouped;
      }
    }
    if (type === 'address') return formatAddress(obj as CanonicalAddress);
    if (type === 'geo' && typeof obj.lat === 'number' && typeof obj.lng === 'number') {
      return `${obj.lat}, ${obj.lng}`;
    }
    if (typeof obj.key === 'string' || obj.name || obj.code || obj.id) {
      return formatObjectItem(obj);
    }
    return JSON.stringify(value);
  }

  return String(value);
};

/**
 * レコードの表示名を求める。`titleFieldCode` があればその値を、なければ最初の値ありテキストフィールドを使う。
 */
export const getRecordSummaryTitle = (
  record: StoredRecord,
  schemaFields: readonly NormalizedField[],
  titleFieldCode?: string | null,
  dateTimeOptions?: DateTimeFormatOptions
): string => {
  if (titleFieldCode) {
    const field = schemaFields.find((f) => f.code === titleFieldCode);
    const text = formatFieldPreviewText(record.fields[titleFieldCode], field, {
      recordFields: record.fields,
      ...dateTimeOptions,
    });
    if (text !== '—') return text;
  }
  const firstText = schemaFields.find(
    (f) =>
      resolveFieldType(f.type) === 'text' &&
      typeof record.fields[f.code] === 'string' &&
      String(record.fields[f.code]).length > 0
  );
  if (firstText) {
    return String(record.fields[firstText.code]);
  }
  return `レコード #${record.recordId}`;
};

/**
 * 利用者向けの表示用番号（`displayKeyFieldCode` の値）を返す。無ければ主キーを返す。
 */
export const getRecordDisplayKey = (
  record: StoredRecord,
  displayKeyFieldCode?: string | null
): string => {
  if (displayKeyFieldCode) {
    const value = record.fields[displayKeyFieldCode];
    if (typeof value === 'string' && value.length > 0) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return record.recordId;
};

const formatFieldPath = (fieldCode: string, subtableCode?: string): string =>
  subtableCode ? `${subtableCode}.${fieldCode}` : fieldCode;

const formatFilterExpr = (expr: ParsedRelationFilterExpr): string => {
  switch (expr.op) {
    case '$unsupported':
      return `<未対応の演算子: ${expr.sourceOp}>`;
    case 'and':
      return `(${expr.conditions.map(formatFilterExpr).join(' AND ')})`;
    case 'or':
      return `(${expr.conditions.map(formatFilterExpr).join(' OR ')})`;
    case 'not':
      return `NOT (${formatFilterExpr(expr.condition)})`;
    case 'is_empty':
      return `${formatFieldPath(expr.fieldCode, expr.subtableCode)} IS EMPTY`;
    case 'is_not_empty':
      return `${formatFieldPath(expr.fieldCode, expr.subtableCode)} IS NOT EMPTY`;
    case 'in':
      return `${formatFieldPath(expr.fieldCode, expr.subtableCode)} IN (${expr.value.map((v) => JSON.stringify(v)).join(', ')})`;
    case 'not_in':
      return `${formatFieldPath(expr.fieldCode, expr.subtableCode)} NOT IN (${expr.value.map((v) => JSON.stringify(v)).join(', ')})`;
    default:
      return `${formatFieldPath(expr.fieldCode, expr.subtableCode)} ${expr.op} ${JSON.stringify(expr.value)}`;
  }
};

export const formatRelationFilterSummary = (relation: ArchiveRelation): string | null => {
  if (relation.sourceFilter?.expression) {
    return `${relation.sourceFilter.expression} (${relation.sourceFilter.dialect})`;
  }
  if (relation.filter) {
    return formatFilterExpr(relation.filter);
  }
  return null;
};

const BASE_DATETIME_FORMAT_OPTIONS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
};

/**
 * ISO 8601 / RFC 3339 日時文字列をアーカイブの `manifest.timezone`・`manifest.locale` に従って整形する。
 * 不正なタイムゾーン・ロケール指定時は安全にフォールバックし、例外を投げない。
 */
export const formatDateTime = (
  iso: string | null | undefined,
  options?: DateTimeFormatOptions
): string => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const locale = options?.locale?.trim() || 'ja-JP';
  const timeZone = options?.timezone?.trim() || undefined;
  try {
    return new Intl.DateTimeFormat(locale, {
      ...BASE_DATETIME_FORMAT_OPTIONS,
      ...(timeZone ? { timeZone } : {}),
    }).format(d);
  } catch {
    // タイムゾーン指定のみ不正な場合はロケールを保って再試行
    if (timeZone) {
      try {
        return new Intl.DateTimeFormat(locale, BASE_DATETIME_FORMAT_OPTIONS).format(d);
      } catch {
        // 下記の既定フォールバックへ進む
      }
    }
    try {
      return new Intl.DateTimeFormat('ja-JP', {
        ...BASE_DATETIME_FORMAT_OPTIONS,
        ...(timeZone ? { timeZone } : {}),
      }).format(d);
    } catch {
      return new Intl.DateTimeFormat('ja-JP', BASE_DATETIME_FORMAT_OPTIONS).format(d);
    }
  }
};

export const formatDateTimeJa = formatDateTime;
