import { z } from 'zod';
import { type OpenEnumValue, openEnum } from './open-enum.ts';

/**
 * herita 標準フィールド型（サービス非依存の正規化型体系）の既知値一覧。
 * 将来のマイナーバージョンで値が追加されうるため、読み取り側は未知の型を `json` として扱う。
 */
export const CANONICAL_FIELD_TYPES = [
  'text',
  'multiline_text',
  'rich_text',
  'link',
  'email',
  'phone',
  'number',
  'currency',
  'percent',
  'duration',
  'rating',
  'boolean',
  'date',
  'time',
  'datetime',
  'date_range',
  'datetime_range',
  'single_select',
  'multi_select',
  'user',
  'group',
  'reference',
  'file',
  'subtable',
  'related_list',
  'address',
  'geo',
  'autonumber',
  'json',
  'record_id',
  'created_at',
  'updated_at',
  'created_by',
  'updated_by',
] as const;

/** 書き込み側（エクスポーター）向けの厳格な標準型スキーマ。 */
export const CanonicalFieldTypeSchema = z.enum(CANONICAL_FIELD_TYPES);
export type CanonicalFieldType = z.infer<typeof CanonicalFieldTypeSchema>;

/** ファイル上のフィールド型（未知の将来型を保持する開いた列挙）。 */
export const FieldTypeSchema = openEnum(CANONICAL_FIELD_TYPES);
export type FieldType = OpenEnumValue<CanonicalFieldType>;

const CANONICAL_FIELD_TYPE_SET = new Set<string>(CANONICAL_FIELD_TYPES);

export const isCanonicalFieldType = (type: string): type is CanonicalFieldType =>
  CANONICAL_FIELD_TYPE_SET.has(type);

/**
 * フィールド型を本実装が解釈できる標準型へ解決する。未知の将来型は仕様どおり `json` として扱う。
 */
export const resolveFieldType = (type: string | null | undefined): CanonicalFieldType =>
  type && isCanonicalFieldType(type) ? type : 'json';

export const ENTITY_KINDS = ['user', 'group', 'organization', 'bot'] as const;
export type EntityKind = OpenEnumValue<(typeof ENTITY_KINDS)[number]>;

export type CanonicalEntity = {
  id: string;
  name?: string | null;
  code?: string | null;
  email?: string | null;
  kind?: EntityKind | null;
};

export type CanonicalFileRef = {
  /** アーカイブ内部の添付ファイルID（`attachments.attachment_id` との 1 対 1 対応用・任意。事前指定も可能） */
  attachmentId?: string | null;
  sourceFileId?: string | null;
  /** アーカイブへ同梱せず外部 URL 参照として保持する場合の URL（例: Notion files の external） */
  externalUrl?: string | null;
  name: string;
  mimeType?: string | null;
  sizeBytes?: number | null;
};

export type CanonicalSubtableRow = {
  rowId: string;
  fields: Record<string, CanonicalFieldValue>;
};

/** 有向リレーションの向き。未知の値は安全側として `null`（向き不明）として扱う。 */
export const REFERENCE_DIRECTIONS = ['outward', 'inward', 'bidirectional'] as const;
export type ReferenceDirection = (typeof REFERENCE_DIRECTIONS)[number];
const REFERENCE_DIRECTION_SET = new Set<string>(REFERENCE_DIRECTIONS);

export const resolveReferenceDirection = (raw: unknown): ReferenceDirection | null =>
  typeof raw === 'string' && REFERENCE_DIRECTION_SET.has(raw) ? (raw as ReferenceDirection) : null;

/**
 * `reference` 型の値のオブジェクト表現。
 * - `key`: 参照先のキー値（リレーション定義 `targets[*].key` で照合される値）
 * - `targetSourceCollectionId`: 複数の参照先を取りうる参照で、この値が指す参照先の元コレクションID
 * - `targetNamespace`: 複数ネームスペースに同名コレクションがある場合の絞り込み用
 * - `targetSourceSystemId`: 複数システムに跨がる多態参照の絞り込み用
 * - `label`: 参照先の表示名スナップショット（参照先が未収録でも表示に使える）
 * - `relationLabels`: この関連エッジ自身の種別・役割ラベル配列（例: HubSpot v4 複数ラベル、Jira issuelinks）
 * - `direction`: 有向関連における向き（`outward` / `inward` / `bidirectional`）
 * - `edgeMeta`: エッジ固有の追加属性（元リンクID・作成日時・重み等）
 */
export type CanonicalReferenceValue = {
  key: string;
  targetSourceCollectionId?: string | null;
  targetNamespace?: string | null;
  targetSourceSystemId?: string | null;
  label?: string | null;
  relationLabels?: string[];
  direction?: ReferenceDirection | null;
  edgeMeta?: Record<string, unknown>;
};

/**
 * `date_range` / `datetime_range` 型の期間値表現（Notion の date プロパティ等）。
 */
export type CanonicalTemporalRange = {
  /** 開始日（YYYY-MM-DD）または開始日時（RFC 3339） */
  start: string | null;
  /** 終了日または終了日時。単一点の場合は null */
  end: string | null;
  /** 元システムで値に紐づいていた IANA タイムゾーン名（任意） */
  timeZone?: string | null;
};

/**
 * `currency` 型のレコード単位マルチ通貨オブジェクト表現。
 * 単一通貨コレクションでは従来どおり `string | number` を使える。
 */
export type CanonicalCurrencyValue = {
  amount: string | number;
  /** ISO 4217 通貨コード（例: "JPY", "USD"） */
  currency: string;
};

export type CanonicalAddress = {
  formatted?: string | null;
  street?: string | null;
  city?: string | null;
  region?: string | null;
  postalCode?: string | null;
  country?: string | null;
};

export type CanonicalGeoPoint = {
  lat: number;
  lng: number;
};

export type CanonicalFieldValue =
  | string
  | number
  | boolean
  | null
  | string[]
  | CanonicalEntity
  | CanonicalEntity[]
  | CanonicalFileRef[]
  | CanonicalSubtableRow[]
  | CanonicalReferenceValue
  | Array<string | CanonicalReferenceValue>
  | CanonicalCurrencyValue
  | CanonicalTemporalRange
  | CanonicalAddress
  | CanonicalGeoPoint
  | Record<string, unknown>
  | unknown[];

/** レコード本文・コメント本文の書式。未知の書式はプレーンテキストとして扱う。 */
export const RECORD_BODY_FORMATS = ['text', 'markdown', 'html', 'json'] as const;
export type RecordBodyFormat = (typeof RECORD_BODY_FORMATS)[number];

export type CanonicalRecordBody = {
  format: RecordBodyFormat;
  content: string;
  /** 本文内に埋め込まれた添付ファイル（`owner_kind = 'body'`、`herita-attachment://<attachmentId>` で参照可） */
  attachments?: CanonicalFileRef[];
};

/** コメントの可視性・公開区分。未知の値は安全側として `unknown`（公開と誤認しない）へ読み替える。 */
export const COMMENT_VISIBILITIES = ['public', 'internal', 'restricted', 'unknown'] as const;
export type CommentVisibility = (typeof COMMENT_VISIBILITIES)[number];
const COMMENT_VISIBILITY_SET = new Set<string>(COMMENT_VISIBILITIES);

export const resolveCommentVisibility = (raw: unknown): CommentVisibility =>
  typeof raw === 'string' && COMMENT_VISIBILITY_SET.has(raw)
    ? (raw as CommentVisibility)
    : 'unknown';

export type CanonicalComment = {
  /** レコード内で一意なコメントID */
  commentId: string;
  parentCommentId?: string | null;
  author?: CanonicalEntity | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  /** コメントの可視性（社内メモと顧客公開返信の区別） */
  visibility?: CommentVisibility | null;
  /** 可視性制限の補足（例: Jira ロール名・グループ名） */
  visibilityDetail?: string | null;
  body: CanonicalRecordBody;
  mentions?: CanonicalEntity[];
  /** コメントに添付されたファイル（添付の所有者種別 `comment` として保存される） */
  attachments?: CanonicalFileRef[];
  sourceRaw?: unknown;
};

/** 変更履歴イベント種別の既知値。未知の種別は文字列のまま保持する。 */
export const HISTORY_EVENT_KINDS = [
  'created',
  'updated',
  'deleted',
  'restored',
  'status_changed',
  'assigned',
  'commented',
  'other',
] as const;
export type HistoryEventKind = OpenEnumValue<(typeof HISTORY_EVENT_KINDS)[number]>;

export type CanonicalHistoryChange = {
  fieldCode: string;
  before?: CanonicalFieldValue;
  after?: CanonicalFieldValue;
};

export type CanonicalHistoryEntry = {
  /** レコード内で一意なイベントID */
  eventId: string;
  occurredAt?: string | null;
  actor?: CanonicalEntity | null;
  kind: HistoryEventKind;
  summary?: string | null;
  changes?: CanonicalHistoryChange[];
  sourceRaw?: unknown;
};

/**
 * ビルダーへ渡す 1 レコード分の正規化入力モデル。
 * - `recordId`: 元システムの不変な主キー（コレクション内で一意）。表示用の採番値は `autonumber` 型フィールドで持つ
 * - `fields`: herita 正規化フィールド値マップ、`sourceRaw`: 元システムの無加工ペイロード
 * - `body` / `comments` / `history` / `attachments`: フィールドに属さないレコード付随データ
 */
export type CanonicalRecordInput = {
  recordId: string;
  revision?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  creator?: CanonicalEntity | null;
  modifier?: CanonicalEntity | null;
  fields: Record<string, CanonicalFieldValue>;
  body?: CanonicalRecordBody | null;
  /** どのフィールドにも属さずレコードに直接紐づく添付（添付の所有者種別 `record`） */
  attachments?: CanonicalFileRef[];
  comments?: CanonicalComment[];
  history?: CanonicalHistoryEntry[];
  sourceRaw?: unknown;
};
