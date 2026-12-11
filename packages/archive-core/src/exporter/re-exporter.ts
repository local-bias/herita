import {
  type CanonicalAddress,
  type CanonicalCurrencyValue,
  type CanonicalEntity,
  type CanonicalFieldValue,
  type CanonicalFileRef,
  type CanonicalTemporalRange,
  type NormalizedField,
  resolveFieldType,
} from '@herita/archive-format';
import type { StoredRecord } from '../sqlite/sqlite-reader.ts';

export type CsvExportOptions = {
  /** UTF-8 BOM を先頭に付与するか（Excel 日本語環境向け、既定: true） */
  includeBom?: boolean;
  /** 出力対象フィールドコードの配列（省略時は主キー列 + スキーマ全フィールド） */
  fieldCodes?: readonly string[];
  /**
   * Excel 等で数式として解釈され得る先頭文字（`=`, `+`, `-`, `@`, タブ, CR）を持つセルの先頭に `'` を前置して無害化するか（既定: true）。
   * 原値そのままの CSV が必要な場合は明示的に `false` を指定する。
   */
  sanitizeFormulas?: boolean;
};

export type JsonExportOptions = {
  /**
   * - `canonical`（既定）: herita 正規化レコード形式で出力
   * - `source_raw`: 元システムの無加工原データ（`source_raw_json`）を優先出力
   */
  mode?: 'canonical' | 'source_raw';
};

const CSV_FORMULA_PREFIX_RE = /^(?:[\t\r]|\s*[=+\-@])/;

const escapeCsvCell = (value: string, sanitizeFormulas: boolean): string => {
  const safeValue = sanitizeFormulas && CSV_FORMULA_PREFIX_RE.test(value) ? `'${value}` : value;
  if (/[",\r\n]/.test(safeValue)) {
    return `"${safeValue.replace(/"/g, '""')}"`;
  }
  return safeValue;
};

const toTrimmedNonEmpty = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const resolveCurrencyCodeFromRecord = (
  fieldSchema: NormalizedField | undefined,
  recordFields?: Readonly<Record<string, CanonicalFieldValue>>
): string | null => {
  const refCode = fieldSchema?.currencyFieldCode;
  if (!refCode) return null;
  if (recordFields) {
    const fromRec = toTrimmedNonEmpty(recordFields[refCode]);
    if (fromRec) return fromRec;
  }
  return toTrimmedNonEmpty(fieldSchema?.currencyCode);
};

const formatCanonicalValueForCsv = (
  value: CanonicalFieldValue | undefined,
  fieldSchema?: NormalizedField,
  recordFields?: Readonly<Record<string, CanonicalFieldValue>>
): string => {
  if (value === null || value === undefined) {
    return '';
  }

  const type = fieldSchema ? resolveFieldType(fieldSchema.type) : undefined;
  if (type === 'subtable' || type === 'json' || type === 'geo') {
    return JSON.stringify(value);
  }

  if (typeof value === 'string') {
    if (type === 'single_select' && fieldSchema?.options) {
      const matched = fieldSchema.options.find((opt) => opt.value === value);
      if (matched) return matched.label;
    }
    if (type === 'currency' && value.length > 0) {
      const dynamicCode = resolveCurrencyCodeFromRecord(fieldSchema, recordFields);
      if (dynamicCode) return `${value} ${dynamicCode}`;
    }
    return value;
  }
  if (typeof value === 'number') {
    if (type === 'currency') {
      const dynamicCode = resolveCurrencyCodeFromRecord(fieldSchema, recordFields);
      if (dynamicCode) return `${value} ${dynamicCode}`;
    }
    return String(value);
  }
  if (typeof value === 'boolean') {
    return String(value);
  }

  if (Array.isArray(value)) {
    if (type === 'file') {
      return (value as CanonicalFileRef[])
        .map((item) => (item && typeof item === 'object' ? String(item.name ?? '') : ''))
        .filter(Boolean)
        .join('; ');
    }
    if (type === 'user' || type === 'group') {
      return (value as CanonicalEntity[])
        .map((item) => {
          if (!item || typeof item !== 'object') return '';
          return (
            toTrimmedNonEmpty(item.name) ??
            toTrimmedNonEmpty(item.code) ??
            toTrimmedNonEmpty(item.id) ??
            ''
          );
        })
        .filter(Boolean)
        .join('; ');
    }
    if (type === 'reference') {
      return value
        .map((item) => formatReferenceItem(item))
        .filter(Boolean)
        .join('; ');
    }
    if (type === 'multi_select' && fieldSchema?.options) {
      const labelByValue = new Map(fieldSchema.options.map((o) => [o.value, o.label]));
      return value
        .map((item) =>
          typeof item === 'string' ? (labelByValue.get(item) ?? item) : JSON.stringify(item)
        )
        .join('; ');
    }
    return value.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('; ');
  }

  if (typeof value === 'object') {
    if (type === 'currency' && 'amount' in value) {
      const curr = value as Partial<CanonicalCurrencyValue>;
      const amt =
        curr.amount !== undefined && curr.amount !== null ? String(curr.amount).trim() : '';
      if (!amt) return '';
      const code =
        toTrimmedNonEmpty(curr.currency) ??
        resolveCurrencyCodeFromRecord(fieldSchema, recordFields) ??
        toTrimmedNonEmpty(fieldSchema?.currencyCode) ??
        '';
      return code ? `${amt} ${code}` : amt;
    }
    if (type === 'date_range' || type === 'datetime_range') {
      const range = value as Partial<CanonicalTemporalRange>;
      const start = toTrimmedNonEmpty(range.start);
      const end = toTrimmedNonEmpty(range.end);
      return start && end ? `${start} ~ ${end}` : (start ?? end ?? '');
    }
    if (type === 'reference') return formatReferenceItem(value);
    if (type === 'address') {
      const address = value as CanonicalAddress;
      return (
        address.formatted ??
        [address.postalCode, address.country, address.region, address.city, address.street]
          .filter((part): part is string => typeof part === 'string' && part.length > 0)
          .join(' ')
      );
    }
    const entity = value as CanonicalEntity;
    if (
      typeof entity.name === 'string' ||
      typeof entity.code === 'string' ||
      typeof entity.id === 'string'
    ) {
      return (
        toTrimmedNonEmpty(entity.name) ??
        toTrimmedNonEmpty(entity.code) ??
        toTrimmedNonEmpty(entity.id) ??
        ''
      );
    }
    return JSON.stringify(value);
  }

  return String(value);
};

const formatReferenceItem = (item: unknown): string => {
  if (typeof item === 'string') return item;
  if (typeof item === 'number') return String(item);
  if (item && typeof item === 'object' && 'key' in item) {
    const ref = item as {
      key?: unknown;
      label?: unknown;
      relationLabels?: unknown;
      direction?: unknown;
    };
    const key = typeof ref.key === 'string' ? ref.key : '';
    const base =
      typeof ref.label === 'string' && ref.label.length > 0 ? `${ref.label} (${key})` : key;
    const edgeLabels = Array.isArray(ref.relationLabels)
      ? ref.relationLabels.filter((l): l is string => typeof l === 'string' && l.trim().length > 0)
      : [];
    const dir =
      ref.direction === 'outward'
        ? '→'
        : ref.direction === 'inward'
          ? '←'
          : ref.direction === 'bidirectional'
            ? '↔'
            : '';
    if (edgeLabels.length > 0) {
      const tag = dir ? `${dir} ${edgeLabels.join(', ')}` : edgeLabels.join(', ');
      return `${base} [${tag}]`;
    }
    return dir ? `${dir} ${base}` : base;
  }
  return JSON.stringify(item);
};

/** 既定の CSV 先頭列（主キー `records.record_id`）。スキーマのフィールドコードとは衝突しない内部キー。 */
const RECORD_ID_COLUMN = Symbol('record_id');

/**
 * レコード配列を CSV 文字列へ再出力する。
 * - UTF-8 BOM 付き（既定）で日本語 Excel の文字化けを防止
 * - サブテーブル・JSON は JSON 文字列として 1 セル格納
 * - 数値の文字列表現を丸めず保持したまま出力
 */
export const exportRecordsToCsv = (
  records: readonly StoredRecord[],
  schemaFields: readonly NormalizedField[],
  options: CsvExportOptions = {}
): string => {
  const includeBom = options.includeBom ?? true;
  const sanitizeFormulas = options.sanitizeFormulas ?? true;
  const fieldMap = new Map<string, NormalizedField>();
  for (const field of schemaFields) {
    fieldMap.set(field.code, field);
  }

  const columns: Array<{ code: string | symbol; label: string; schema?: NormalizedField }> = [];
  if (options.fieldCodes && options.fieldCodes.length > 0) {
    for (const code of options.fieldCodes) {
      const f = fieldMap.get(code);
      columns.push({ code, label: f ? `${f.label} (${code})` : code, schema: f });
    }
  } else {
    columns.push({ code: RECORD_ID_COLUMN, label: 'レコードID (record_id)' });
    for (const f of schemaFields) {
      if (resolveFieldType(f.type) === 'related_list') continue;
      columns.push({ code: f.code, label: `${f.label} (${f.code})`, schema: f });
    }
  }

  const lines: string[] = [];
  lines.push(columns.map((c) => escapeCsvCell(c.label, sanitizeFormulas)).join(','));

  for (const stored of records) {
    const row = columns.map((col) => {
      if (typeof col.code === 'symbol') {
        return escapeCsvCell(stored.recordId, sanitizeFormulas);
      }
      if (col.schema && resolveFieldType(col.schema.type) === 'record_id') {
        const raw = stored.fields[col.code];
        return escapeCsvCell(raw != null ? String(raw) : stored.recordId, sanitizeFormulas);
      }
      return escapeCsvCell(
        formatCanonicalValueForCsv(stored.fields[col.code], col.schema, stored.fields),
        sanitizeFormulas
      );
    });
    lines.push(row.join(','));
  }

  const body = `${lines.join('\r\n')}\r\n`;
  return includeBom ? `\uFEFF${body}` : body;
};

/**
 * レコード配列を JSON 文字列へ再出力する。
 */
export const exportRecordsToJson = (
  records: readonly StoredRecord[],
  options: JsonExportOptions = {}
): string => {
  const mode = options.mode ?? 'canonical';
  const payload =
    mode === 'source_raw'
      ? records.map((r) => (r.sourceRaw !== undefined ? r.sourceRaw : r.fields))
      : records.map((r) => ({
          recordId: r.recordId,
          revision: r.revision,
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
          creator:
            r.creator ??
            (r.creatorId || r.creatorName
              ? { id: r.creatorId ?? '', name: r.creatorName ?? null }
              : null),
          modifier:
            r.modifier ??
            (r.modifierId || r.modifierName
              ? { id: r.modifierId ?? '', name: r.modifierName ?? null }
              : null),
          fields: r.fields,
          ...(r.body ? { body: r.body } : {}),
        }));
  return `${JSON.stringify(payload, null, 2)}\n`;
};
