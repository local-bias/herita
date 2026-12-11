import {
  ATTACHMENT_OWNER_KINDS,
  type AttachmentOwnerKind,
  type AttachmentRecordStatus,
  type CanonicalEntity,
  type CanonicalFieldType,
  type CanonicalFieldValue,
  type CanonicalHistoryChange,
  type CanonicalRecordBody,
  type CommentVisibility,
  normalizeTemporalFilterBound,
  normalizeTemporalValueForIndex,
  RECORD_BODY_FORMATS,
  type RecordBodyFormat,
  resolveCommentVisibility,
  SQLITE_APPLICATION_ID,
  SQLITE_USER_VERSION,
} from '@herita/archive-format';
import type { Database, Sqlite3Static, WasmPointer } from '@sqlite.org/sqlite-wasm';
import { convertKintoneRecordToCanonical, type KintoneRawRecord } from '../adapters/kintone.ts';
import { loadSqlite3 } from './sqlite-loader.ts';

const SQLITE_HEADER_MAGIC = 'SQLite format 3\0';

export class MalformedSqliteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MalformedSqliteError';
  }
}

export type StoredRecord = {
  recordId: string;
  revision: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  creatorId: string | null;
  creatorName: string | null;
  creator?: CanonicalEntity | null;
  modifierId: string | null;
  modifierName: string | null;
  modifier?: CanonicalEntity | null;
  fieldsJson: string;
  fields: Record<string, CanonicalFieldValue>;
  /** フィールドに属さないレコード本文（Notion のページ本文等） */
  body: CanonicalRecordBody | null;
  sourceRawJson: string | null;
  sourceRaw: unknown | undefined;
};

export type StoredComment = {
  recordId: string;
  commentId: string;
  parentCommentId: string | null;
  authorId: string | null;
  authorName: string | null;
  author?: CanonicalEntity | null;
  createdAt: string | null;
  updatedAt: string | null;
  /** v1.1: コメントの公開区分（v1.0 アーカイブでは `null`） */
  visibility?: CommentVisibility | null;
  /** v1.1: 公開制限の補足（ロール名・グループ名等） */
  visibilityDetail?: string | null;
  body: CanonicalRecordBody;
  mentions: CanonicalEntity[];
  sourceRawJson: string | null;
  sourceRaw: unknown | undefined;
};

export type StoredHistoryEntry = {
  recordId: string;
  eventId: string;
  occurredAt: string | null;
  actorId: string | null;
  actorName: string | null;
  actor?: CanonicalEntity | null;
  kind: string;
  summary: string | null;
  changes: CanonicalHistoryChange[];
  sourceRawJson: string | null;
  sourceRaw: unknown | undefined;
};

export type StoredAttachment = {
  attachmentId: string;
  recordId: string;
  /** 所有者種別（未知の値は `record` として扱う） */
  ownerKind: AttachmentOwnerKind;
  /** `ownerKind === 'comment'` のときのコメントID */
  ownerId: string | null;
  /** `ownerKind === 'field'` のときのフィールドコード */
  fieldCode: string | null;
  subtableCode: string | null;
  rowId: string | null;
  sourceFileId: string | null;
  /** `status === 'external'` のときの外部 URL 参照 */
  externalUrl?: string | null;
  originalName: string;
  archivePath: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  status: AttachmentRecordStatus;
  errorMessage: string | null;
};

export type RecordFilterOperator =
  | 'eq'
  | 'neq'
  | 'contains'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'is_empty'
  | 'is_not_empty';

export type RecordFieldFilter = {
  fieldCode: string;
  /** `record_id` を指定すると `records.record_id`（主キー）を対象にする */
  fieldType?: CanonicalFieldType;
  /** サブテーブル内フィールドを対象にする場合のみ指定（未指定時はトップレベル限定） */
  subtableCode?: string;
  operator: RecordFilterOperator;
  value?: string;
};

export type RecordSortSpec = {
  fieldCode: string;
  direction: 'asc' | 'desc';
  fieldType?: CanonicalFieldType;
};

export type RecordQueryParams = {
  search?: string;
  filters?: readonly RecordFieldFilter[];
  sort?: RecordSortSpec;
  limit?: number;
  offset?: number;
};

export type RecordQueryResult = {
  total: number;
  records: StoredRecord[];
};

const DATE_FIELD_TYPES = new Set<CanonicalFieldType>([
  'date',
  'time',
  'datetime',
  'date_range',
  'datetime_range',
  'created_at',
  'updated_at',
]);

/** `field_values.num_value` で比較・ソートする型 */
const NUMERIC_FIELD_TYPES = new Set<CanonicalFieldType>([
  'number',
  'currency',
  'percent',
  'duration',
  'rating',
  'autonumber',
  'boolean',
]);

const KNOWN_OWNER_KINDS = new Set<string>(ATTACHMENT_OWNER_KINDS);
const KNOWN_BODY_FORMATS = new Set<string>(RECORD_BODY_FORMATS);

const toBodyFormat = (raw: unknown): RecordBodyFormat =>
  typeof raw === 'string' && KNOWN_BODY_FORMATS.has(raw) ? (raw as RecordBodyFormat) : 'text';

const parseJsonArray = <T>(raw: unknown): T[] => {
  if (typeof raw !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
};

const nullableString = (raw: unknown): string | null => (typeof raw === 'string' ? raw : null);

const hasSqliteMagic = (bytes: Uint8Array): boolean => {
  if (bytes.byteLength < 100) return false;
  for (let i = 0; i < SQLITE_HEADER_MAGIC.length; i++) {
    if (bytes[i] !== SQLITE_HEADER_MAGIC.charCodeAt(i)) {
      return false;
    }
  }
  return true;
};

const escapeLikePattern = (input: string): string =>
  input.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');

const escapeFts5Term = (token: string): string => `"${token.replace(/"/g, '""')}"`;

const countCodePoints = (input: string): number => [...input].length;

const parseFieldsJson = (fieldsJson: string): Record<string, CanonicalFieldValue> => {
  try {
    const parsed: unknown = JSON.parse(fieldsJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Record<string, CanonicalFieldValue>;
  } catch {
    throw new MalformedSqliteError('Stored record contains invalid JSON in records.fields_json.');
  }
};

const parseOptionalSourceRawJson = (rawJson: string | null): unknown | undefined => {
  if (rawJson === null) return undefined;
  try {
    return JSON.parse(rawJson);
  } catch {
    return undefined;
  }
};

const parseOptionalEntityJson = (
  rawJson: unknown,
  fallbackId: string | null,
  fallbackName: string | null
): CanonicalEntity | null => {
  if (typeof rawJson === 'string') {
    try {
      const parsed: unknown = JSON.parse(rawJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Partial<CanonicalEntity>;
        const id = typeof obj.id === 'string' ? obj.id : (fallbackId ?? '');
        if (id || obj.name || obj.code || obj.email) {
          return { ...(obj as CanonicalEntity), id };
        }
      }
    } catch {
      // 破損JSONは列値へフォールバック
    }
  }
  if (fallbackId || fallbackName) {
    return { id: fallbackId ?? '', ...(fallbackName ? { name: fallbackName } : {}) };
  }
  return null;
};

const mapRecordRow = (
  row: Record<string, unknown>,
  synthesizedRecordIdFieldCodes: readonly string[] = []
): StoredRecord => {
  const rawFieldsJson = String(row.fields_json ?? '{}');
  const recordId = String(row.record_id ?? '');
  const fields = parseFieldsJson(rawFieldsJson);
  let fieldsJson = rawFieldsJson;
  if (synthesizedRecordIdFieldCodes.length > 0) {
    let synthesized = false;
    for (const code of synthesizedRecordIdFieldCodes) {
      if (fields[code] === undefined) {
        fields[code] = recordId;
        synthesized = true;
      }
    }
    if (synthesized) {
      fieldsJson = JSON.stringify(fields);
    }
  }
  const sourceRawJson = typeof row.source_raw_json === 'string' ? row.source_raw_json : null;
  const creatorId = typeof row.creator_id === 'string' ? row.creator_id : null;
  const creatorName = typeof row.creator_name === 'string' ? row.creator_name : null;
  const modifierId = typeof row.modifier_id === 'string' ? row.modifier_id : null;
  const modifierName = typeof row.modifier_name === 'string' ? row.modifier_name : null;
  return {
    recordId,
    revision: typeof row.revision === 'string' ? row.revision : null,
    createdAt: typeof row.created_at === 'string' ? row.created_at : null,
    updatedAt: typeof row.updated_at === 'string' ? row.updated_at : null,
    creatorId,
    creatorName,
    creator: parseOptionalEntityJson(row.creator_json, creatorId, creatorName),
    modifierId,
    modifierName,
    modifier: parseOptionalEntityJson(row.modifier_json, modifierId, modifierName),
    fieldsJson,
    fields,
    body:
      typeof row.body === 'string'
        ? { format: toBodyFormat(row.body_format), content: row.body }
        : null,
    sourceRawJson,
    sourceRaw: parseOptionalSourceRawJson(sourceRawJson),
  };
};

/**
 * 旧プロトタイプ形式（`records.raw_json` に kintone 原レコードを直格納）の行を
 * 現行 `StoredRecord` へオンザフライ変換する。
 */
const mapLegacyRecordRow = (row: Record<string, unknown>): StoredRecord => {
  const rawJson = String(row.raw_json ?? '{}');
  let rawParsed: KintoneRawRecord;
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      rawParsed = {};
    } else {
      rawParsed = parsed as KintoneRawRecord;
    }
  } catch {
    throw new MalformedSqliteError(
      'Stored legacy record contains invalid JSON in records.raw_json.'
    );
  }

  const canonical = convertKintoneRecordToCanonical(rawParsed);
  const recordId =
    typeof row.record_id === 'string' && row.record_id.length > 0
      ? row.record_id
      : canonical.recordId;
  const fields: Record<string, CanonicalFieldValue> = {
    ...canonical.fields,
    $id: recordId,
  };
  const revision =
    row.revision !== null && row.revision !== undefined
      ? String(row.revision)
      : (canonical.revision ?? null);

  return {
    recordId,
    revision,
    createdAt: nullableString(row.created_at) ?? canonical.createdAt ?? null,
    updatedAt: nullableString(row.updated_at) ?? canonical.updatedAt ?? null,
    creatorId: nullableString(row.creator_code) ?? canonical.creator?.id ?? null,
    creatorName: nullableString(row.creator_name) ?? canonical.creator?.name ?? null,
    modifierId: nullableString(row.modifier_code) ?? canonical.modifier?.id ?? null,
    modifierName: nullableString(row.modifier_name) ?? canonical.modifier?.name ?? null,
    fieldsJson: JSON.stringify(fields),
    fields,
    body: null,
    sourceRawJson: rawJson,
    sourceRaw: rawParsed,
  };
};

const mapAttachmentRow = (
  row: Record<string, unknown>,
  isLegacyAttachments: boolean
): StoredAttachment => ({
  attachmentId: String(row.attachment_id ?? ''),
  recordId: String(row.record_id ?? ''),
  ownerKind: isLegacyAttachments
    ? 'field'
    : typeof row.owner_kind === 'string' && KNOWN_OWNER_KINDS.has(row.owner_kind)
      ? (row.owner_kind as AttachmentOwnerKind)
      : 'record',
  ownerId: nullableString(row.owner_id),
  fieldCode: nullableString(row.field_code),
  subtableCode: typeof row.subtable_code === 'string' ? row.subtable_code : null,
  rowId: typeof row.row_id === 'string' ? row.row_id : null,
  sourceFileId:
    typeof row.source_file_id === 'string'
      ? row.source_file_id
      : typeof row.file_key === 'string'
        ? row.file_key
        : null,
  externalUrl: nullableString(row.external_url),
  originalName: String(row.original_name ?? ''),
  archivePath: typeof row.archive_path === 'string' ? row.archive_path : null,
  mimeType: typeof row.mime_type === 'string' ? row.mime_type : null,
  sizeBytes: typeof row.size_bytes === 'number' ? row.size_bytes : null,
  sha256: typeof row.sha256 === 'string' ? row.sha256 : null,
  status: (row.status === 'saved' ||
  row.status === 'failed' ||
  row.status === 'skipped' ||
  row.status === 'external'
    ? row.status
    : 'failed') as AttachmentRecordStatus,
  errorMessage: typeof row.error_message === 'string' ? row.error_message : null,
});

const mapCommentRow = (row: Record<string, unknown>): StoredComment => {
  const sourceRawJson = nullableString(row.source_raw_json);
  const authorId = nullableString(row.author_id);
  const authorName = nullableString(row.author_name);
  const rawVisibility = nullableString(row.visibility);
  return {
    recordId: String(row.record_id ?? ''),
    commentId: String(row.comment_id ?? ''),
    parentCommentId: nullableString(row.parent_comment_id),
    authorId,
    authorName,
    author: parseOptionalEntityJson(row.author_json, authorId, authorName),
    createdAt: nullableString(row.created_at),
    updatedAt: nullableString(row.updated_at),
    visibility: rawVisibility !== null ? resolveCommentVisibility(rawVisibility) : null,
    visibilityDetail: nullableString(row.visibility_detail),
    body: { format: toBodyFormat(row.body_format), content: String(row.body ?? '') },
    mentions: parseJsonArray<CanonicalEntity>(row.mentions_json),
    sourceRawJson,
    sourceRaw: parseOptionalSourceRawJson(sourceRawJson),
  };
};

const mapHistoryRow = (row: Record<string, unknown>): StoredHistoryEntry => {
  const sourceRawJson = nullableString(row.source_raw_json);
  const actorId = nullableString(row.actor_id);
  const actorName = nullableString(row.actor_name);
  return {
    recordId: String(row.record_id ?? ''),
    eventId: String(row.event_id ?? ''),
    occurredAt: nullableString(row.occurred_at),
    actorId,
    actorName,
    actor: parseOptionalEntityJson(row.actor_json, actorId, actorName),
    kind: typeof row.kind === 'string' && row.kind.length > 0 ? row.kind : 'other',
    summary: nullableString(row.summary),
    changes: parseJsonArray<CanonicalHistoryChange>(row.changes_json),
    sourceRawJson,
    sourceRaw: parseOptionalSourceRawJson(sourceRawJson),
  };
};

/** 主キーが全桁数字か（数値として順序付け・範囲比較できるか）を判定する SQL 条件を生成する。 */
const allDigitRecordIdSql = (col: string): string =>
  `${col} GLOB '[0-9]*' AND ${col} NOT GLOB '*[^0-9]*'`;

const ALL_DIGIT_RECORD_ID_SQL = allDigitRecordIdSql('r.record_id');

/** 全桁数字主キーの先頭ゼロを落とした正規表現（すべてゼロなら '0'）。任意桁の整数比較に用いる。 */
const normalizedDigitSql = (col: string): string => `COALESCE(NULLIF(ltrim(${col}, '0'), ''), '0')`;

const DECIMAL_LITERAL_RE = /^([+-])?(\d+)(?:\.(\d+))?$/;

/**
 * 主キーを任意桁の数値順（全桁数字を先頭、20桁超でも 64bit 飽和なし）＋文字列順で並べ替える ORDER BY 句を生成する。
 */
const buildRecordIdOrderSql = (col: string, dir: 'ASC' | 'DESC'): string => {
  const isDigit = allDigitRecordIdSql(col);
  const norm = normalizedDigitSql(col);
  return `CASE WHEN ${isDigit} THEN 0 ELSE 1 END ASC, CASE WHEN ${isDigit} THEN length(${norm}) ELSE 0 END ${dir}, CASE WHEN ${isDigit} THEN ${norm} ELSE '' END ${dir}, ${col} ${dir}`;
};

const normalizeDecimalDigits = (digits: string): string => digits.replace(/^0+(?=\d)/, '') || '0';

/** 主キー（`records.record_id`）を対象にするフィルター・ソートかを、フィールド名ではなく型で判定する。 */
const targetsRecordId = (fieldType: CanonicalFieldType | undefined): boolean =>
  fieldType === 'record_id';

const normalizeBooleanFilterValue = (value: string): string => {
  const lower = value.trim().toLowerCase();
  if (lower === 'true' || lower === '1') return 'true';
  if (lower === 'false' || lower === '0') return 'false';
  return lower;
};

const RECORD_SELECT_COLUMNS_V11 = `
  record_id, revision, created_at, updated_at,
  creator_id, creator_name, modifier_id, modifier_name,
  fields_json, body_format, body, source_raw_json,
  creator_json, modifier_json
`;

const RECORD_SELECT_COLUMNS = `
  record_id, revision, created_at, updated_at,
  creator_id, creator_name, modifier_id, modifier_name,
  fields_json, body_format, body, source_raw_json
`;

const INTERMEDIATE_RECORD_SELECT_COLUMNS = `
  record_id, revision, created_at, updated_at,
  creator_id, creator_name, modifier_id, modifier_name,
  fields_json, source_raw_json
`;

const LEGACY_RECORD_SELECT_COLUMNS = `
  record_id, revision, created_at, updated_at,
  creator_code, creator_name, modifier_code, modifier_name,
  raw_json
`;

const RECORD_SELECT_COLUMNS_V11_ALIASED = `
  r.record_id, r.revision, r.created_at, r.updated_at,
  r.creator_id, r.creator_name, r.modifier_id, r.modifier_name,
  r.fields_json, r.body_format, r.body, r.source_raw_json,
  r.creator_json, r.modifier_json
`;

const RECORD_SELECT_COLUMNS_ALIASED = `
  r.record_id, r.revision, r.created_at, r.updated_at,
  r.creator_id, r.creator_name, r.modifier_id, r.modifier_name,
  r.fields_json, r.body_format, r.body, r.source_raw_json
`;

const INTERMEDIATE_RECORD_SELECT_COLUMNS_ALIASED = `
  r.record_id, r.revision, r.created_at, r.updated_at,
  r.creator_id, r.creator_name, r.modifier_id, r.modifier_name,
  r.fields_json, r.source_raw_json
`;

const LEGACY_RECORD_SELECT_COLUMNS_ALIASED = `
  r.record_id, r.revision, r.created_at, r.updated_at,
  r.creator_code, r.creator_name, r.modifier_code, r.modifier_name,
  r.raw_json
`;

const ATTACHMENT_SELECT_COLUMNS_V11 = `
  attachment_id, record_id, owner_kind, owner_id, field_code, subtable_code, row_id,
  source_file_id, original_name, archive_path, mime_type, size_bytes,
  sha256, status, error_message, external_url
`;

const ATTACHMENT_SELECT_COLUMNS = `
  attachment_id, record_id, owner_kind, owner_id, field_code, subtable_code, row_id,
  source_file_id, original_name, archive_path, mime_type, size_bytes,
  sha256, status, error_message
`;

const INTERMEDIATE_ATTACHMENT_SELECT_COLUMNS = `
  attachment_id, record_id, field_code, subtable_code, row_id,
  source_file_id, original_name, archive_path, mime_type, size_bytes,
  sha256, status, error_message
`;

const LEGACY_ATTACHMENT_SELECT_COLUMNS = `
  attachment_id, record_id, field_code, subtable_code, row_id,
  file_key, original_name, archive_path, mime_type, size_bytes,
  sha256, status, error_message
`;

type SqliteSchemaCapabilities = {
  hasFts: boolean;
  isLegacyRecords: boolean;
  hasBodyColumns: boolean;
  hasRecordEntityJson: boolean;
  isLegacyAttachments: boolean;
  hasAttachmentSourceFileId: boolean;
  hasAttachmentExternalUrl: boolean;
  hasComments: boolean;
  hasCommentAuthorJson: boolean;
  hasCommentVisibility: boolean;
  hasCommentVisibilityDetail: boolean;
  hasHistory: boolean;
  hasHistoryActorJson: boolean;
  needsLegacyIndexFallback: boolean;
  synthesizedRecordIdFieldCodes: readonly string[];
};

/**
 * 1 コレクション分の `records.sqlite` に対する読み取り専用クエリエンジン。
 * - FTS5 trigram（3文字以上）と LIKE（1〜2文字）のハイブリッド検索を提供
 * - 正規化フィールド値と元生データを保持しつつ型付きソート・フィルター・リレーション照合を実行
 * - 旧プロトタイプ形式（`records.raw_json`）の透過読み取りにも対応
 */
const DEFAULT_QUERY_TIMEOUT_MS = 5_000;
const PROGRESS_HANDLER_STEP_OPS = 10_000;
/**
 * 同期実行中に時刻が進まない環境（Cloudflare Workers 等）でも
 * 悪意ある SQLite クエリを確実に打ち切るための進捗コールバック上限回数。
 * 20,000 × 10,000 VM ops = 最大 2億 VM 命令。
 */
const DEFAULT_QUERY_MAX_PROGRESS_TICKS = 20_000;
const VIRTUAL_TABLE_SQL_RE = /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i;
const FTS5_VIRTUAL_TABLE_SQL_RE = /^\s*CREATE\s+VIRTUAL\s+TABLE\b[\s\S]*\bUSING\s+fts5\b/i;
const SCIENTIFIC_DECIMAL_LITERAL_RE = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;

const normalizeDecimalKey = (raw: string | number): string | null => {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    raw = String(raw);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const match = SCIENTIFIC_DECIMAL_LITERAL_RE.exec(trimmed);
  if (!match) return null;
  const sign = match[1];
  const intPart = match[2] ?? '';
  const fracPart = match[3] ?? match[4] ?? '';
  const rawExp = match[5] !== undefined ? BigInt(match[5]) : 0n;
  const allDigits = intPart + fracPart;
  let firstNonZero = -1;
  for (let i = 0; i < allDigits.length; i++) {
    if (allDigits[i] !== '0') {
      firstNonZero = i;
      break;
    }
  }
  if (firstNonZero === -1) return '0';
  let lastNonZero = allDigits.length - 1;
  while (lastNonZero > firstNonZero && allDigits[lastNonZero] === '0') {
    lastNonZero--;
  }
  const sig = allDigits.slice(firstNonZero, lastNonZero + 1);
  const exp = BigInt(intPart.length - 1 - firstNonZero) + rawExp;
  return `${sign === '-' ? '-' : ''}${sig}e${exp.toString()}`;
};

/**
 * 検索トークンを NFKC + 小文字へ正規化し、NFKC 未適用の旧アーカイブとも
 * 互換性を保つための照合候補配列（重複除去済み）を生成する。
 */
const buildSearchTokenVariants = (rawToken: string): string[] => {
  const norm = rawToken.normalize('NFKC');
  const lowerNorm = norm.toLowerCase();
  const variants: string[] = [lowerNorm];
  const asciiLoweredNorm = norm.replace(/[A-Z]/g, (c) => c.toLowerCase());
  if (asciiLoweredNorm !== lowerNorm) {
    variants.push(norm);
  }
  if (rawToken !== norm && rawToken.toLowerCase() !== lowerNorm) {
    variants.push(rawToken);
  }
  return variants;
};

export class CollectionSqliteReader {
  readonly #sqlite3: Sqlite3Static;
  readonly #db: Database;
  readonly #caps: SqliteSchemaCapabilities;
  readonly #queryTimeoutMs: number;
  readonly #maxProgressTicks: number;
  readonly #deadlineBox: { deadlineMs: number; ticks: number; maxTicks: number };
  #wasmPtr: WasmPointer | null;
  #closed = false;

  private constructor(
    sqlite3: Sqlite3Static,
    db: Database,
    wasmPtr: WasmPointer,
    caps: SqliteSchemaCapabilities,
    queryTimeoutMs: number,
    maxProgressTicks: number,
    deadlineBox: { deadlineMs: number; ticks: number; maxTicks: number }
  ) {
    this.#sqlite3 = sqlite3;
    this.#db = db;
    this.#wasmPtr = wasmPtr;
    this.#caps = caps;
    this.#queryTimeoutMs = queryTimeoutMs;
    this.#maxProgressTicks = maxProgressTicks;
    this.#deadlineBox = deadlineBox;
  }

  static async open(
    bytes: Uint8Array,
    options?: {
      overrideWasmBinary?: Uint8Array;
      allowLegacySchema?: boolean;
      synthesizedRecordIdFieldCodes?: readonly string[];
      /** 単一クエリの打ち切り時間（ミリ秒、既定: 5000） */
      queryTimeoutMs?: number;
      /** 単一クエリの進捗コールバック上限回数（既定: 20000、各 10,000 VM ops） */
      maxProgressTicks?: number;
    }
  ): Promise<CollectionSqliteReader> {
    if (!hasSqliteMagic(bytes)) {
      throw new MalformedSqliteError('Invalid SQLite header: file is not a SQLite 3 database.');
    }

    const sqlite3 = await loadSqlite3(options?.overrideWasmBinary);
    const db = new sqlite3.oo1.DB(':memory:', 'c');
    let wasmPtr: WasmPointer | null = null;
    const queryTimeoutMs =
      options?.queryTimeoutMs !== undefined && options.queryTimeoutMs > 0
        ? options.queryTimeoutMs
        : DEFAULT_QUERY_TIMEOUT_MS;
    const maxProgressTicks =
      options?.maxProgressTicks !== undefined && options.maxProgressTicks > 0
        ? Math.floor(options.maxProgressTicks)
        : DEFAULT_QUERY_MAX_PROGRESS_TICKS;
    const deadlineBox = {
      deadlineMs: Number.POSITIVE_INFINITY,
      ticks: 0,
      maxTicks: Number.POSITIVE_INFINITY,
    };
    let progressInstalled = false;

    try {
      // デシリアライズ前に trusted_schema を無効化し、スキーマ読込時の不正オブジェクト悪用を遮断する
      db.exec('PRAGMA trusted_schema = OFF');
      wasmPtr = sqlite3.wasm.allocFromTypedArray(bytes);
      const rc = sqlite3.capi.sqlite3_deserialize(
        db.pointer!,
        'main',
        wasmPtr,
        bytes.byteLength,
        bytes.byteLength,
        sqlite3.capi.SQLITE_DESERIALIZE_READONLY
      );
      if (rc !== 0) {
        throw new MalformedSqliteError(`sqlite3_deserialize failed with code ${rc}`);
      }

      // 信頼できない records.sqlite によるスキーマ悪用・DoS を多層で防御する
      db.exec('PRAGMA trusted_schema = OFF');
      db.exec('PRAGMA query_only = ON');
      const { capi } = sqlite3;
      const dbPtr = db.pointer!;
      capi.sqlite3_limit(dbPtr, capi.SQLITE_LIMIT_EXPR_DEPTH, 200);
      capi.sqlite3_limit(dbPtr, capi.SQLITE_LIMIT_COMPOUND_SELECT, 50);
      capi.sqlite3_limit(dbPtr, capi.SQLITE_LIMIT_ATTACHED, 0);
      capi.sqlite3_limit(dbPtr, capi.SQLITE_LIMIT_TRIGGER_DEPTH, 0);
      capi.sqlite3_limit(dbPtr, capi.SQLITE_LIMIT_LIKE_PATTERN_LENGTH, 10_000);
      capi.sqlite3_limit(dbPtr, capi.SQLITE_LIMIT_VDBE_OP, 250_000);

      capi.sqlite3_progress_handler(
        dbPtr,
        PROGRESS_HANDLER_STEP_OPS,
        () => {
          deadlineBox.ticks += 1;
          return deadlineBox.ticks > deadlineBox.maxTicks ||
            performance.now() > deadlineBox.deadlineMs
            ? 1
            : 0;
        },
        0
      );
      progressInstalled = true;
      deadlineBox.ticks = 0;
      deadlineBox.maxTicks = maxProgressTicks;
      deadlineBox.deadlineMs = performance.now() + queryTimeoutMs;

      // PRAGMA application_id / user_version の整合性検証
      let applicationId = 0;
      let userVersion = 0;
      db.exec({
        sql: 'PRAGMA application_id',
        rowMode: 'object',
        callback: (row: Record<string, unknown>) => {
          applicationId = Number(row.application_id ?? 0);
        },
      });
      db.exec({
        sql: 'PRAGMA user_version',
        rowMode: 'object',
        callback: (row: Record<string, unknown>) => {
          userVersion = Number(row.user_version ?? 0);
        },
      });
      if (applicationId !== 0 && applicationId !== SQLITE_APPLICATION_ID) {
        throw new MalformedSqliteError(
          `Unexpected SQLite application_id (0x${applicationId.toString(16)}). Expected 0x${SQLITE_APPLICATION_ID.toString(16)}.`
        );
      }
      if (userVersion > SQLITE_USER_VERSION) {
        throw new MalformedSqliteError(
          `Unsupported SQLite user_version (${userVersion}). This reader supports up to ${SQLITE_USER_VERSION}.`
        );
      }

      const requiredTables = new Set(['meta', 'records', 'field_values', 'attachments']);
      const tableSqlByName = new Map<string, string>();
      db.exec({
        sql: "SELECT name, sql FROM sqlite_master WHERE type = 'table'",
        rowMode: 'object',
        callback: (row: Record<string, unknown>) => {
          if (typeof row.name === 'string') {
            tableSqlByName.set(row.name, typeof row.sql === 'string' ? row.sql : '');
          }
        },
      });
      for (const req of requiredTables) {
        const sql = tableSqlByName.get(req);
        if (sql === undefined) {
          throw new MalformedSqliteError(`Required SQLite table "${req}" is missing.`);
        }
        if (VIRTUAL_TABLE_SQL_RE.test(sql)) {
          throw new MalformedSqliteError(
            `Required SQLite table "${req}" cannot be a virtual table.`
          );
        }
      }
      const ftsSql = tableSqlByName.get('records_fts');
      const hasFts = ftsSql !== undefined && FTS5_VIRTUAL_TABLE_SQL_RE.test(ftsSql);
      const commentsSql = tableSqlByName.get('record_comments');
      const hasComments = commentsSql !== undefined && !VIRTUAL_TABLE_SQL_RE.test(commentsSql);
      const historySql = tableSqlByName.get('record_history');
      const hasHistory = historySql !== undefined && !VIRTUAL_TABLE_SQL_RE.test(historySql);

      const allowLegacy = options?.allowLegacySchema === true;

      // records テーブルの必須カラム検証
      const recordCols = new Set<string>();
      db.exec({
        sql: 'PRAGMA table_info(records)',
        rowMode: 'object',
        callback: (row: Record<string, unknown>) => {
          if (typeof row.name === 'string') {
            recordCols.add(row.name);
          }
        },
      });
      const hasFieldsJson = recordCols.has('fields_json');
      const hasLegacyRawJson = allowLegacy && !hasFieldsJson && recordCols.has('raw_json');
      const hasBodyColumns =
        hasFieldsJson && recordCols.has('body') && recordCols.has('body_format');

      if (!hasFieldsJson && !hasLegacyRawJson) {
        throw new MalformedSqliteError('Required SQLite column "records.fields_json" is missing.');
      }

      const attachmentCols = new Set<string>();
      db.exec({
        sql: 'PRAGMA table_info(attachments)',
        rowMode: 'object',
        callback: (row: Record<string, unknown>) => {
          if (typeof row.name === 'string') {
            attachmentCols.add(row.name);
          }
        },
      });
      const hasModernAttachments =
        attachmentCols.has('owner_kind') &&
        attachmentCols.has('owner_id') &&
        attachmentCols.has('source_file_id');

      if (!allowLegacy) {
        if (!hasBodyColumns) {
          throw new MalformedSqliteError(
            'Required SQLite columns "records.body" / "records.body_format" are missing.'
          );
        }
        if (!hasComments) {
          throw new MalformedSqliteError('Required SQLite table "record_comments" is missing.');
        }
        if (!hasHistory) {
          throw new MalformedSqliteError('Required SQLite table "record_history" is missing.');
        }
        if (!hasModernAttachments) {
          throw new MalformedSqliteError(
            'Required SQLite columns "attachments.owner_kind" / "attachments.owner_id" / "attachments.source_file_id" are missing.'
          );
        }
      } else {
        const hasIntermediateAttachments =
          !attachmentCols.has('owner_kind') && attachmentCols.has('source_file_id');
        const hasLegacyFileKeyAttachments =
          !attachmentCols.has('owner_kind') &&
          !attachmentCols.has('source_file_id') &&
          attachmentCols.has('file_key');
        if (!hasModernAttachments && !hasIntermediateAttachments && !hasLegacyFileKeyAttachments) {
          throw new MalformedSqliteError(
            'Required SQLite columns on "attachments" (owner_kind+owner_id+source_file_id, source_file_id, or file_key) are missing.'
          );
        }
      }

      const isLegacyAttachments = allowLegacy && !hasModernAttachments;
      const hasAttachmentSourceFileId = attachmentCols.has('source_file_id');
      const hasAttachmentExternalUrl = attachmentCols.has('external_url');
      const hasRecordEntityJson =
        hasBodyColumns && recordCols.has('creator_json') && recordCols.has('modifier_json');

      const commentCols = new Set<string>();
      if (hasComments) {
        db.exec({
          sql: 'PRAGMA table_info(record_comments)',
          rowMode: 'object',
          callback: (row: Record<string, unknown>) => {
            if (typeof row.name === 'string') commentCols.add(row.name);
          },
        });
      }
      const hasCommentAuthorJson = commentCols.has('author_json');
      const hasCommentVisibility = commentCols.has('visibility');
      const hasCommentVisibilityDetail = commentCols.has('visibility_detail');

      const historyCols = new Set<string>();
      if (hasHistory) {
        db.exec({
          sql: 'PRAGMA table_info(record_history)',
          rowMode: 'object',
          callback: (row: Record<string, unknown>) => {
            if (typeof row.name === 'string') historyCols.add(row.name);
          },
        });
      }
      const hasHistoryActorJson = historyCols.has('actor_json');

      const needsLegacyIndexFallback = allowLegacy;
      const synthesizedRecordIdFieldCodes =
        allowLegacy && options?.synthesizedRecordIdFieldCodes
          ? [...options.synthesizedRecordIdFieldCodes]
          : [];

      deadlineBox.ticks = 0;
      deadlineBox.maxTicks = Number.POSITIVE_INFINITY;
      deadlineBox.deadlineMs = Number.POSITIVE_INFINITY;
      return new CollectionSqliteReader(
        sqlite3,
        db,
        wasmPtr,
        {
          hasFts,
          isLegacyRecords: hasLegacyRawJson,
          hasBodyColumns,
          hasRecordEntityJson,
          isLegacyAttachments,
          hasAttachmentSourceFileId,
          hasAttachmentExternalUrl,
          hasComments,
          hasCommentAuthorJson,
          hasCommentVisibility,
          hasCommentVisibilityDetail,
          hasHistory,
          hasHistoryActorJson,
          needsLegacyIndexFallback,
          synthesizedRecordIdFieldCodes,
        },
        queryTimeoutMs,
        maxProgressTicks,
        deadlineBox
      );
    } catch (error) {
      if (progressInstalled && db.pointer) {
        try {
          sqlite3.capi.sqlite3_progress_handler(db.pointer, 0, 0, 0);
        } catch {
          // ignore cleanup error
        }
      }
      try {
        db.close();
      } catch {
        // ignore close error
      }
      if (wasmPtr !== null) {
        try {
          sqlite3.wasm.dealloc(wasmPtr);
        } catch {
          // ignore dealloc error
        }
      }
      if (error instanceof MalformedSqliteError) {
        throw error;
      }
      throw new MalformedSqliteError(
        `Failed to open records.sqlite: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new Error('CollectionSqliteReader is already closed.');
    }
  }

  #selectRows(sql: string, bind?: (string | number | null)[]): Record<string, unknown>[] {
    this.#assertOpen();
    const rows: Record<string, unknown>[] = [];
    this.#deadlineBox.ticks = 0;
    this.#deadlineBox.maxTicks = this.#maxProgressTicks;
    this.#deadlineBox.deadlineMs = performance.now() + this.#queryTimeoutMs;
    try {
      this.#db.exec({
        sql,
        ...(bind && bind.length > 0 ? { bind } : {}),
        rowMode: 'object',
        callback: (row: Record<string, unknown>) => {
          rows.push(row);
        },
      });
    } finally {
      this.#deadlineBox.ticks = 0;
      this.#deadlineBox.maxTicks = Number.POSITIVE_INFINITY;
      this.#deadlineBox.deadlineMs = Number.POSITIVE_INFINITY;
    }
    return rows;
  }

  getMeta(): Record<string, string> {
    const rows = this.#selectRows('SELECT key, value FROM meta');
    const out: Record<string, string> = {};
    for (const row of rows) {
      if (typeof row.key === 'string' && typeof row.value === 'string') {
        out[row.key] = row.value;
      }
    }
    return out;
  }

  getPragmaInfo(): { applicationId: number; userVersion: number } {
    const appIdRows = this.#selectRows('PRAGMA application_id');
    const userVerRows = this.#selectRows('PRAGMA user_version');
    return {
      applicationId: Number(appIdRows[0]?.application_id ?? 0),
      userVersion: Number(userVerRows[0]?.user_version ?? 0),
    };
  }

  getRecordCount(): number {
    const rows = this.#selectRows('SELECT COUNT(*) AS cnt FROM records');
    return Number(rows[0]?.cnt ?? 0);
  }

  #recordColumns(aliased = false): string {
    if (aliased) {
      if (this.#caps.isLegacyRecords) return LEGACY_RECORD_SELECT_COLUMNS_ALIASED;
      if (this.#caps.hasRecordEntityJson) return RECORD_SELECT_COLUMNS_V11_ALIASED;
      return this.#caps.hasBodyColumns
        ? RECORD_SELECT_COLUMNS_ALIASED
        : INTERMEDIATE_RECORD_SELECT_COLUMNS_ALIASED;
    }
    if (this.#caps.isLegacyRecords) return LEGACY_RECORD_SELECT_COLUMNS;
    if (this.#caps.hasRecordEntityJson) return RECORD_SELECT_COLUMNS_V11;
    return this.#caps.hasBodyColumns ? RECORD_SELECT_COLUMNS : INTERMEDIATE_RECORD_SELECT_COLUMNS;
  }

  #mapRecord(row: Record<string, unknown>): StoredRecord {
    return this.#caps.isLegacyRecords
      ? mapLegacyRecordRow(row)
      : mapRecordRow(row, this.#caps.synthesizedRecordIdFieldCodes);
  }

  #attachmentColumns(): string {
    if (!this.#caps.isLegacyAttachments) {
      return this.#caps.hasAttachmentExternalUrl
        ? ATTACHMENT_SELECT_COLUMNS_V11
        : ATTACHMENT_SELECT_COLUMNS;
    }
    return this.#caps.hasAttachmentSourceFileId
      ? INTERMEDIATE_ATTACHMENT_SELECT_COLUMNS
      : LEGACY_ATTACHMENT_SELECT_COLUMNS;
  }

  #dateColumnExpr(fieldType: CanonicalFieldType | undefined): string {
    if (!this.#caps.needsLegacyIndexFallback) return 'fv.date_value';
    if (fieldType === 'time') {
      return "CASE WHEN length(COALESCE(fv.date_value, fv.text_value)) = 5 THEN COALESCE(fv.date_value, fv.text_value) || ':00' ELSE COALESCE(fv.date_value, fv.text_value) END";
    }
    if (fieldType === 'date') {
      return 'COALESCE(fv.date_value, fv.text_value)';
    }
    return "COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(fv.date_value, fv.text_value)), fv.date_value, fv.text_value)";
  }

  #autonumberNumExpr(): string {
    if (!this.#caps.needsLegacyIndexFallback) return 'fv.num_value';
    return "COALESCE(fv.num_value, CASE WHEN fv.text_value GLOB '[0-9]*' AND fv.text_value NOT GLOB '*[^0-9]*' THEN CAST(fv.text_value AS REAL) ELSE NULL END)";
  }

  getRecordById(recordId: string): StoredRecord | null {
    const rows = this.#selectRows(
      `SELECT ${this.#recordColumns(false)}
       FROM records
       WHERE record_id = ?
       LIMIT 1`,
      [recordId]
    );
    return rows[0] ? this.#mapRecord(rows[0]) : null;
  }

  listAllRecords(): StoredRecord[] {
    const rows = this.#selectRows(
      `SELECT ${this.#recordColumns(false)}
       FROM records
       ORDER BY ${buildRecordIdOrderSql('record_id', 'ASC')}`
    );
    return rows.map((row) => this.#mapRecord(row));
  }

  #buildSearchAndFilterQuery(params: Omit<RecordQueryParams, 'limit' | 'offset'>): {
    whereSql: string;
    bind: (string | number | null)[];
    orderSql: string;
    orderBind: (string | number | null)[];
  } {
    const whereClauses: string[] = [];
    const bind: (string | number | null)[] = [];

    // 1. 全文検索: 空白区切り AND 検索（NFKC 正規化 + 旧アーカイブ互換の OR 照合）
    const rawSearch = params.search?.trim() ?? '';
    if (rawSearch.length > 0) {
      const tokens = rawSearch.split(/\s+/).filter((t) => t.length > 0);
      for (const rawToken of tokens) {
        const variants = buildSearchTokenVariants(rawToken);
        const variantClauses: string[] = [];
        for (const token of variants) {
          if (this.#caps.hasFts && countCodePoints(token) >= 3) {
            variantClauses.push(
              'r.record_id IN (SELECT record_id FROM records_fts WHERE records_fts MATCH ?)'
            );
            bind.push(escapeFts5Term(token));
          } else if (this.#caps.hasFts) {
            variantClauses.push(
              "r.record_id IN (SELECT record_id FROM records_fts WHERE search_text LIKE ? ESCAPE '\\')"
            );
            bind.push(`%${escapeLikePattern(token)}%`);
          } else if (this.#caps.isLegacyRecords) {
            const pattern = `%${escapeLikePattern(token)}%`;
            variantClauses.push(
              "(r.record_id LIKE ? ESCAPE '\\' OR r.raw_json LIKE ? ESCAPE '\\')"
            );
            bind.push(pattern, pattern);
          } else {
            const pattern = `%${escapeLikePattern(token)}%`;
            const clauses = ["r.record_id LIKE ? ESCAPE '\\'", "r.fields_json LIKE ? ESCAPE '\\'"];
            const paramsForToken = [pattern, pattern];
            if (this.#caps.hasBodyColumns) {
              clauses.push("COALESCE(r.body, '') LIKE ? ESCAPE '\\'");
              paramsForToken.push(pattern);
            }
            if (this.#caps.hasComments) {
              clauses.push(
                "EXISTS (SELECT 1 FROM record_comments c WHERE c.record_id = r.record_id AND c.body LIKE ? ESCAPE '\\')"
              );
              paramsForToken.push(pattern);
            }
            variantClauses.push(`(${clauses.join(' OR ')})`);
            bind.push(...paramsForToken);
          }
        }
        whereClauses.push(
          variantClauses.length === 1 ? variantClauses[0]! : `(${variantClauses.join(' OR ')})`
        );
      }
    }

    // 2. フィールドフィルター
    if (params.filters) {
      for (const filter of params.filters) {
        const value = filter.value ?? '';
        const isNum =
          filter.fieldType !== undefined &&
          NUMERIC_FIELD_TYPES.has(filter.fieldType) &&
          filter.fieldType !== 'boolean' &&
          filter.fieldType !== 'autonumber';
        const isBool = filter.fieldType === 'boolean';
        const isDate = filter.fieldType !== undefined && DATE_FIELD_TYPES.has(filter.fieldType);
        // 日時系の等値比較も UTC 正規化済みの date_value で行う（正規化できない値は原文と比較する）
        const normalizedDateValue = isDate
          ? normalizeTemporalValueForIndex(filter.fieldType!, value)
          : undefined;
        const dateColumnExpr = this.#dateColumnExpr(filter.fieldType);
        const autonumberNumExpr = this.#autonumberNumExpr();

        if (targetsRecordId(filter.fieldType)) {
          this.#applySystemIdFilter(filter, whereClauses, bind);
          continue;
        }

        const subtableClause =
          filter.subtableCode !== undefined
            ? 'AND fv.subtable_code = ?'
            : 'AND fv.subtable_code IS NULL';
        const subtableBind = filter.subtableCode !== undefined ? [filter.subtableCode] : [];

        switch (filter.operator) {
          case 'is_empty':
            whereClauses.push(
              `NOT EXISTS (SELECT 1 FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? ${subtableClause})`
            );
            bind.push(filter.fieldCode, ...subtableBind);
            break;
          case 'is_not_empty':
            whereClauses.push(
              `EXISTS (SELECT 1 FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? ${subtableClause})`
            );
            bind.push(filter.fieldCode, ...subtableBind);
            break;
          case 'eq':
            if (isNum && value.trim() !== '' && Number.isFinite(Number(value))) {
              whereClauses.push(
                `EXISTS (SELECT 1 FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? ${subtableClause} AND fv.num_value = CAST(? AS REAL))`
              );
              bind.push(filter.fieldCode, ...subtableBind, value.trim());
            } else if (
              filter.fieldType === 'autonumber' &&
              value.trim() !== '' &&
              Number.isFinite(Number(value))
            ) {
              whereClauses.push(
                `EXISTS (SELECT 1 FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? ${subtableClause} AND (${autonumberNumExpr} = CAST(? AS REAL) OR fv.text_value = ?))`
              );
              bind.push(filter.fieldCode, ...subtableBind, value.trim(), value);
            } else if (isBool) {
              whereClauses.push(
                `EXISTS (SELECT 1 FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? ${subtableClause} AND fv.text_value = ?)`
              );
              bind.push(filter.fieldCode, ...subtableBind, normalizeBooleanFilterValue(value));
            } else if (typeof normalizedDateValue === 'string') {
              whereClauses.push(
                `EXISTS (SELECT 1 FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? ${subtableClause} AND ${dateColumnExpr} = ?)`
              );
              bind.push(filter.fieldCode, ...subtableBind, normalizedDateValue);
            } else {
              whereClauses.push(
                `EXISTS (SELECT 1 FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? ${subtableClause} AND fv.text_value = ?)`
              );
              bind.push(filter.fieldCode, ...subtableBind, value);
            }
            break;
          case 'neq':
            if (isNum && value.trim() !== '' && Number.isFinite(Number(value))) {
              whereClauses.push(
                `NOT EXISTS (SELECT 1 FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? ${subtableClause} AND fv.num_value = CAST(? AS REAL))`
              );
              bind.push(filter.fieldCode, ...subtableBind, value.trim());
            } else if (
              filter.fieldType === 'autonumber' &&
              value.trim() !== '' &&
              Number.isFinite(Number(value))
            ) {
              whereClauses.push(
                `NOT EXISTS (SELECT 1 FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? ${subtableClause} AND (${autonumberNumExpr} = CAST(? AS REAL) OR fv.text_value = ?))`
              );
              bind.push(filter.fieldCode, ...subtableBind, value.trim(), value);
            } else if (isBool) {
              whereClauses.push(
                `NOT EXISTS (SELECT 1 FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? ${subtableClause} AND fv.text_value = ?)`
              );
              bind.push(filter.fieldCode, ...subtableBind, normalizeBooleanFilterValue(value));
            } else if (typeof normalizedDateValue === 'string') {
              whereClauses.push(
                `NOT EXISTS (SELECT 1 FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? ${subtableClause} AND ${dateColumnExpr} = ?)`
              );
              bind.push(filter.fieldCode, ...subtableBind, normalizedDateValue);
            } else {
              whereClauses.push(
                `NOT EXISTS (SELECT 1 FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? ${subtableClause} AND fv.text_value = ?)`
              );
              bind.push(filter.fieldCode, ...subtableBind, value);
            }
            break;
          case 'contains':
            whereClauses.push(
              `EXISTS (SELECT 1 FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? ${subtableClause} AND fv.text_value LIKE ? ESCAPE '\\')`
            );
            bind.push(filter.fieldCode, ...subtableBind, `%${escapeLikePattern(value)}%`);
            break;
          case 'gt':
          case 'gte':
          case 'lt':
          case 'lte': {
            const sqlOp =
              filter.operator === 'gt'
                ? '>'
                : filter.operator === 'gte'
                  ? '>='
                  : filter.operator === 'lt'
                    ? '<'
                    : '<=';
            if (
              (isNum || filter.fieldType === 'autonumber') &&
              value.trim() !== '' &&
              Number.isFinite(Number(value))
            ) {
              const numExpr =
                filter.fieldType === 'autonumber' ? autonumberNumExpr : 'fv.num_value';
              whereClauses.push(
                `EXISTS (SELECT 1 FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? ${subtableClause} AND ${numExpr} ${sqlOp} CAST(? AS REAL))`
              );
              bind.push(filter.fieldCode, ...subtableBind, value.trim());
            } else if (isDate) {
              whereClauses.push(
                `EXISTS (SELECT 1 FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? ${subtableClause} AND ${dateColumnExpr} ${sqlOp} ?)`
              );
              bind.push(
                filter.fieldCode,
                ...subtableBind,
                normalizeTemporalFilterBound(filter.fieldType!, filter.operator, value)
              );
            } else {
              whereClauses.push(
                `EXISTS (SELECT 1 FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? ${subtableClause} AND fv.text_value ${sqlOp} ?)`
              );
              bind.push(filter.fieldCode, ...subtableBind, value);
            }
            break;
          }
        }
      }
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    // 3. ソート構築
    const sortDir = params.sort?.direction === 'asc' ? 'ASC' : 'DESC';
    const orderBind: (string | number | null)[] = [];
    const recordIdTieBreakAsc = buildRecordIdOrderSql('r.record_id', 'ASC');
    const recordIdTieBreakDir = buildRecordIdOrderSql('r.record_id', sortDir);
    let orderSql = buildRecordIdOrderSql('r.record_id', 'DESC');

    if (params.sort) {
      const { fieldCode, fieldType } = params.sort;
      if (targetsRecordId(fieldType)) {
        orderSql = recordIdTieBreakDir;
      } else if (fieldType === 'created_at') {
        const expr = this.#caps.needsLegacyIndexFallback
          ? "COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', r.created_at), r.created_at)"
          : 'r.created_at';
        orderSql = `${expr} IS NULL ASC, ${expr} ${sortDir}, ${recordIdTieBreakDir}`;
      } else if (fieldType === 'updated_at') {
        const expr = this.#caps.needsLegacyIndexFallback
          ? "COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', r.updated_at), r.updated_at)"
          : 'r.updated_at';
        orderSql = `${expr} IS NULL ASC, ${expr} ${sortDir}, ${recordIdTieBreakDir}`;
      } else if (fieldType === 'autonumber') {
        const autoNum = this.#autonumberNumExpr();
        orderSql = `(SELECT fv.text_value FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? AND fv.subtable_code IS NULL LIMIT 1) IS NULL ASC, (SELECT (${autoNum}) IS NULL FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? AND fv.subtable_code IS NULL LIMIT 1) ASC, (SELECT ${autoNum} FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? AND fv.subtable_code IS NULL LIMIT 1) ${sortDir}, (SELECT fv.text_value FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? AND fv.subtable_code IS NULL LIMIT 1) ${sortDir}, ${recordIdTieBreakAsc}`;
        orderBind.push(fieldCode, fieldCode, fieldCode, fieldCode);
      } else if (fieldType !== undefined && NUMERIC_FIELD_TYPES.has(fieldType)) {
        orderSql = `(SELECT fv.num_value FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? AND fv.subtable_code IS NULL LIMIT 1) IS NULL ASC, (SELECT fv.num_value FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? AND fv.subtable_code IS NULL LIMIT 1) ${sortDir}, (SELECT fv.text_value FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? AND fv.subtable_code IS NULL LIMIT 1) ${sortDir}, ${recordIdTieBreakAsc}`;
        orderBind.push(fieldCode, fieldCode, fieldCode);
      } else if (fieldType !== undefined && DATE_FIELD_TYPES.has(fieldType)) {
        const dateExpr = this.#dateColumnExpr(fieldType);
        orderSql = `(SELECT ${dateExpr} FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? AND fv.subtable_code IS NULL LIMIT 1) IS NULL ASC, (SELECT ${dateExpr} FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? AND fv.subtable_code IS NULL LIMIT 1) ${sortDir}, ${recordIdTieBreakAsc}`;
        orderBind.push(fieldCode, fieldCode);
      } else {
        orderSql = `(SELECT fv.text_value FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? AND fv.subtable_code IS NULL LIMIT 1) IS NULL ASC, (SELECT fv.text_value FROM field_values fv WHERE fv.record_id = r.record_id AND fv.field_code = ? AND fv.subtable_code IS NULL LIMIT 1) ${sortDir}, ${recordIdTieBreakAsc}`;
        orderBind.push(fieldCode, fieldCode);
      }
    }

    return { whereSql, bind, orderSql, orderBind };
  }

  queryRecords(params: RecordQueryParams = {}): RecordQueryResult {
    const { whereSql, bind, orderSql, orderBind } = this.#buildSearchAndFilterQuery(params);

    const countRows = this.#selectRows(`SELECT COUNT(*) AS cnt FROM records r ${whereSql}`, bind);
    const total = Number(countRows[0]?.cnt ?? 0);

    const limit = Math.max(1, Math.min(params.limit ?? 50, 10_000));
    const offset = Math.max(0, params.offset ?? 0);

    const rows = this.#selectRows(
      `SELECT ${this.#recordColumns(true)}
       FROM records r
       ${whereSql}
       ORDER BY ${orderSql}
       LIMIT ? OFFSET ?`,
      [...bind, ...orderBind, limit, offset]
    );

    return {
      total,
      records: rows.map((row) => this.#mapRecord(row)),
    };
  }

  /**
   * 検索・フィルター・ソート条件に一致する全レコードを単一クエリで取りこぼしなく取得する（CSV/JSON再出力用）。
   */
  queryAllMatchingRecords(
    params: Omit<RecordQueryParams, 'limit' | 'offset'> = {}
  ): StoredRecord[] {
    const { whereSql, bind, orderSql, orderBind } = this.#buildSearchAndFilterQuery(params);
    const rows = this.#selectRows(
      `SELECT ${this.#recordColumns(true)}
       FROM records r
       ${whereSql}
       ORDER BY ${orderSql}`,
      [...bind, ...orderBind]
    );
    return rows.map((row) => this.#mapRecord(row));
  }

  #applySystemIdFilter(
    filter: RecordFieldFilter,
    whereClauses: string[],
    bind: (string | number | null)[]
  ): void {
    const value = filter.value ?? '';
    switch (filter.operator) {
      case 'eq':
        whereClauses.push('r.record_id = ?');
        bind.push(value);
        break;
      case 'neq':
        whereClauses.push('r.record_id != ?');
        bind.push(value);
        break;
      case 'contains':
        whereClauses.push("r.record_id LIKE ? ESCAPE '\\'");
        bind.push(`%${escapeLikePattern(value)}%`);
        break;
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        const sqlOp =
          filter.operator === 'gt'
            ? '>'
            : filter.operator === 'gte'
              ? '>='
              : filter.operator === 'lt'
                ? '<'
                : '<=';
        const trimmed = value.trim();
        const isGreater = filter.operator === 'gt' || filter.operator === 'gte';
        const lenOp = isGreater ? '>' : '<';
        const normCol = normalizedDigitSql('r.record_id');
        const decMatch = DECIMAL_LITERAL_RE.exec(trimmed);
        if (decMatch) {
          // 任意桁の十進数リテラル（符号・小数含む）を 53bit/64bit 飽和なしで厳密比較する（UUID・0x10 等は文字列比較へ）
          const sign = decMatch[1];
          const intPart = decMatch[2]!;
          const fracPart = decMatch[3];
          const baseInt = BigInt(intPart);
          const hasNonZeroFrac = fracPart !== undefined && /[1-9]/.test(fracPart);
          const isStrictlyNegative = sign === '-' && (baseInt > 0n || hasNonZeroFrac);
          if (isStrictlyNegative) {
            whereClauses.push(isGreater ? `(${ALL_DIGIT_RECORD_ID_SQL})` : '0 = 1');
          } else if (!hasNonZeroFrac) {
            const normVal = normalizeDecimalDigits(baseInt.toString());
            whereClauses.push(
              `(${ALL_DIGIT_RECORD_ID_SQL} AND (length(${normCol}) ${lenOp} ? OR (length(${normCol}) = ? AND ${normCol} ${sqlOp} ?)))`
            );
            bind.push(normVal.length, normVal.length, normVal);
          } else {
            const boundInt = isGreater ? baseInt + 1n : baseInt;
            const inclusiveOp = isGreater ? '>=' : '<=';
            const normVal = normalizeDecimalDigits(boundInt.toString());
            whereClauses.push(
              `(${ALL_DIGIT_RECORD_ID_SQL} AND (length(${normCol}) ${lenOp} ? OR (length(${normCol}) = ? AND ${normCol} ${inclusiveOp} ?)))`
            );
            bind.push(normVal.length, normVal.length, normVal);
          }
        } else {
          whereClauses.push(`r.record_id ${sqlOp} ?`);
          bind.push(value);
        }
        break;
      }
      case 'is_empty':
        whereClauses.push("r.record_id = ''");
        break;
      case 'is_not_empty':
        whereClauses.push("r.record_id != ''");
        break;
    }
  }

  /**
   * 主キー（`records.record_id`）一致によるレコードID検索（キー種別 `record_id` の照合用）。
   */
  findRecordIdsByRecordId(value: string): string[] {
    const rows = this.#selectRows('SELECT record_id FROM records WHERE record_id = ?', [value]);
    return rows.map((r) => String(r.record_id));
  }

  /**
   * フィールド値一致によるレコードID高速検索（参照・ルックアップ・関連レコード一覧の結合用）。
   */
  findRecordIdsByFieldValue(
    fieldCode: string,
    value: string | number,
    options?: { topLevelOnly?: boolean; subtableCode?: string; numeric?: boolean }
  ): string[] {
    const subtableClause =
      options?.subtableCode !== undefined
        ? 'AND subtable_code = ?'
        : options?.topLevelOnly !== false
          ? 'AND subtable_code IS NULL'
          : '';
    const subtableBind = options?.subtableCode !== undefined ? [options.subtableCode] : [];
    let matched: string[];
    if (options?.numeric) {
      const targetDecimalKey = normalizeDecimalKey(value);
      const parsedNum =
        typeof value === 'number' ? value : value.trim() === '' ? Number.NaN : Number(value.trim());
      if (Number.isFinite(parsedNum) && targetDecimalKey !== null) {
        const numStr = String(parsedNum);
        const rows = this.#selectRows(
          `SELECT DISTINCT record_id, num_value, text_value FROM field_values
           WHERE field_code = ?
             AND (
               num_value = CAST(? AS REAL)
               OR (
                 num_value IS NULL
                 AND text_value IS NOT NULL
                 AND trim(text_value, ' \t\r\n') GLOB '*[0-9]*'
                 AND trim(text_value, ' \t\r\n') NOT GLOB '*[^0-9.eE+-]*'
                 AND CAST(trim(text_value, ' \t\r\n') AS REAL) = CAST(? AS REAL)
               )
             ) ${subtableClause}`,
          [fieldCode, numStr, numStr, ...subtableBind]
        );
        const matchedSet = new Set<string>();
        for (const r of rows) {
          if (r.num_value !== null && r.num_value !== undefined) {
            matchedSet.add(String(r.record_id));
          } else if (
            typeof r.text_value === 'string' &&
            normalizeDecimalKey(r.text_value) === targetDecimalKey
          ) {
            matchedSet.add(String(r.record_id));
          }
        }
        matched = [...matchedSet];
      } else if (parsedNum === Number.POSITIVE_INFINITY || parsedNum === Number.NEGATIVE_INFINITY) {
        // IEEE 754 倍精度を超過する数値（例: 1e309 / 10e308）は num_value が NULL または ±Inf として格納されるため双方を候補取得する
        const rows = this.#selectRows(
          `SELECT DISTINCT record_id FROM field_values
           WHERE field_code = ? AND (num_value IS NULL OR num_value = 9e999 OR num_value = -9e999) ${subtableClause}`,
          [fieldCode, ...subtableBind]
        );
        matched = rows.map((r) => String(r.record_id));
      } else {
        matched = [];
      }
    } else {
      const rows = this.#selectRows(
        `SELECT DISTINCT record_id FROM field_values
         WHERE field_code = ? AND text_value = ? ${subtableClause}`,
        [fieldCode, String(value), ...subtableBind]
      );
      matched = rows.map((r) => String(r.record_id));
    }
    return matched;
  }

  getRecordsByIds(recordIds: readonly string[]): StoredRecord[] {
    if (recordIds.length === 0) return [];
    const out: StoredRecord[] = [];
    const chunkSize = 500;
    for (let i = 0; i < recordIds.length; i += chunkSize) {
      const chunk = recordIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.#selectRows(
        `SELECT ${this.#recordColumns(false)}
         FROM records
         WHERE record_id IN (${placeholders})`,
        chunk
      );
      for (const row of rows) {
        out.push(this.#mapRecord(row));
      }
    }
    return out;
  }

  getCommentsForRecord(recordId: string): StoredComment[] {
    if (!this.#caps.hasComments) return [];
    const extraCols = [
      ...(this.#caps.hasCommentAuthorJson ? ['author_json'] : []),
      ...(this.#caps.hasCommentVisibility ? ['visibility'] : []),
      ...(this.#caps.hasCommentVisibilityDetail ? ['visibility_detail'] : []),
    ];
    const extraSql = extraCols.length > 0 ? `, ${extraCols.join(', ')}` : '';
    const rows = this.#selectRows(
      `SELECT record_id, comment_id, parent_comment_id, author_id, author_name,
              created_at, updated_at, body_format, body, mentions_json, source_raw_json${extraSql}
       FROM record_comments
       WHERE record_id = ?
       ORDER BY created_at IS NULL ASC, created_at ASC, comment_id ASC`,
      [recordId]
    );
    return rows.map(mapCommentRow);
  }

  getHistoryForRecord(recordId: string): StoredHistoryEntry[] {
    if (!this.#caps.hasHistory) return [];
    const extraSql = this.#caps.hasHistoryActorJson ? ', actor_json' : '';
    const rows = this.#selectRows(
      `SELECT record_id, event_id, occurred_at, actor_id, actor_name, kind, summary, changes_json, source_raw_json${extraSql}
       FROM record_history
       WHERE record_id = ?
       ORDER BY occurred_at IS NULL ASC, occurred_at ASC, event_id ASC`,
      [recordId]
    );
    return rows.map(mapHistoryRow);
  }

  getAttachmentsForRecord(recordId: string): StoredAttachment[] {
    const rows = this.#selectRows(
      `SELECT ${this.#attachmentColumns()}
       FROM attachments
       WHERE record_id = ?
       ORDER BY attachment_id ASC`,
      [recordId]
    );
    return rows.map((row) => mapAttachmentRow(row, this.#caps.isLegacyAttachments));
  }

  listAttachments(): StoredAttachment[] {
    const rows = this.#selectRows(
      `SELECT ${this.#attachmentColumns()}
       FROM attachments
       ORDER BY attachment_id ASC`
    );
    return rows.map((row) => mapAttachmentRow(row, this.#caps.isLegacyAttachments));
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      if (this.#db.pointer) {
        try {
          this.#sqlite3.capi.sqlite3_progress_handler(this.#db.pointer, 0, 0, 0);
        } catch {
          // ignore cleanup error
        }
      }
      this.#db.close();
    } finally {
      if (this.#wasmPtr !== null) {
        const ptr = this.#wasmPtr;
        this.#wasmPtr = null;
        this.#sqlite3.wasm.dealloc(ptr);
      }
    }
  }
}
