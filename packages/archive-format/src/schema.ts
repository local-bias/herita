import { z } from 'zod';
import { FieldTypeSchema } from './canonical.ts';
import { ARCHIVE_FORMAT_ID, ARCHIVE_FORMAT_MAJOR, parseFormatVersion } from './constants.ts';
import {
  RelationFilterExprSchema,
  RelationSortClauseSchema,
  SourceFilterMetaSchema,
  SourceQueryMetaSchema,
} from './filter.ts';
import { fallbackEnum, openEnum } from './open-enum.ts';

const COMPATIBLE_FORMAT_VERSION_RE = new RegExp(
  `^${ARCHIVE_FORMAT_MAJOR}\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$`
);

export const CompatibleFormatVersionSchema = z
  .string()
  .regex(
    COMPATIBLE_FORMAT_VERSION_RE,
    `formatVersion must match major version ${ARCHIVE_FORMAT_MAJOR}.x.x (e.g. "1.0.0")`
  )
  .refine(
    (value) => {
      const parsed = parseFormatVersion(value);
      return parsed !== null && parsed.major === ARCHIVE_FORMAT_MAJOR;
    },
    {
      message: `formatVersion must be a valid semver string with major version ${ARCHIVE_FORMAT_MAJOR}`,
    }
  );

/**
 * ISO 8601 / RFC 3339 タイムゾーン付き日時文字列（例: "2026-12-08T09:00:00.000Z" または "+09:00"）。
 */
export const IsoDateTimeSchema = z.iso.datetime({ offset: true });

export const SourceMetaSchema = z.record(z.string(), z.unknown());
export type SourceMeta = z.infer<typeof SourceMetaSchema>;

// --- 列挙値（未知値は「保持」または「安全側へ読み替え」で前方互換を確保する） ---

export const ARCHIVE_SCOPE_STATUSES = ['complete_for_scope', 'partial', 'failed'] as const;
/** 未知のステータスは `partial` として扱う。 */
export const ArchiveScopeStatusSchema = fallbackEnum(ARCHIVE_SCOPE_STATUSES, 'partial');
export type ArchiveScopeStatus = (typeof ARCHIVE_SCOPE_STATUSES)[number];

/**
 * 取得実行アカウントのコレクションに対する閲覧権限スコープ。
 * - `full`: 管理者権限等でアクセス権による欠落がないことを確認済み
 * - `scoped`: 一般ユーザー等による制限付き権限（欠落可能性あり）
 * - `unknown`: 権限の完全性を判定できない（未知の値もこれとして扱う）
 */
export const COLLECTION_ACCESS_SCOPES = ['full', 'scoped', 'unknown'] as const;
export const CollectionAccessScopeSchema = fallbackEnum(COLLECTION_ACCESS_SCOPES, 'unknown');
export type CollectionAccessScope = (typeof COLLECTION_ACCESS_SCOPES)[number];

/**
 * コレクション間リレーション種別。未知の種別は保持し、解決時は `unsupported` とする。
 * - `reference`: 一般的な外部キー／レコードID参照（1:1 / N:1 / N:M、複数参照先も可、コピー値なし）
 * - `lookup`: キー照合＋値のスナップショットコピーを伴う参照（kintone ルックアップ等）
 * - `relatedRecords`: 結合条件＋任意のフィルター／ソートによる関連レコード一覧
 * - `action`: システム間の転記・遷移アクション定義の記録
 */
export const RELATION_TYPES = ['reference', 'lookup', 'relatedRecords', 'action'] as const;
export const RelationTypeSchema = openEnum(RELATION_TYPES);
export type KnownRelationType = (typeof RELATION_TYPES)[number];
export type RelationType = z.infer<typeof RelationTypeSchema>;

export const RELATION_CARDINALITIES = ['one', 'many'] as const;
/** 未知の多重度は `many`（複数一致を許容する安全側）として扱う。 */
export const RelationCardinalitySchema = fallbackEnum(RELATION_CARDINALITIES, 'many');
export type RelationCardinality = (typeof RELATION_CARDINALITIES)[number];

export const RELATION_INCLUDE_STATUSES = [
  'included',
  'not_included',
  'inaccessible',
  'unsupported',
] as const;
/** 未知の収録状態は `unsupported` として扱う。 */
export const RelationIncludeStatusSchema = fallbackEnum(RELATION_INCLUDE_STATUSES, 'unsupported');
export type RelationIncludeStatus = (typeof RELATION_INCLUDE_STATUSES)[number];

/**
 * ビューアー／リレーションエンジンが算出する関係解決状態（ファイルには保存しない）。
 */
export const RelationResolutionStatusSchema = z.enum([
  'resolved',
  'not_included',
  'inaccessible',
  'unsupported',
  'not_found',
  'ambiguous',
  'partial',
]);
export type RelationResolutionStatus = z.infer<typeof RelationResolutionStatusSchema>;

export const ATTACHMENT_RECORD_STATUSES = ['saved', 'failed', 'skipped', 'external'] as const;
export type AttachmentRecordStatus = (typeof ATTACHMENT_RECORD_STATUSES)[number];

/**
 * 添付ファイルの所有者種別（`records.sqlite` の `attachments.owner_kind`）。
 * - `field`: `file` 型フィールドの値（`field_code` 必須）
 * - `record`: どのフィールドにも属さずレコードに直接紐づく
 * - `body`: レコード本文（`records.body`）に埋め込まれた添付（v1.1 追加。v1.0 リーダーは `record` として安全に扱う）
 * - `comment`: レコードのコメントに付随（`owner_id` にコメントID）
 * 未知の種別は `record` として扱う。
 */
export const ATTACHMENT_OWNER_KINDS = ['field', 'record', 'body', 'comment'] as const;
export type AttachmentOwnerKind = (typeof ATTACHMENT_OWNER_KINDS)[number];

// --- schema.json ---

export const NormalizedFieldOptionSchema = z.looseObject({
  value: z.string(),
  label: z.string(),
  index: z.number().optional(),
});
export type NormalizedFieldOption = z.infer<typeof NormalizedFieldOptionSchema>;

export const NormalizedSubtableFieldSchema = z.looseObject({
  code: z.string().min(1),
  label: z.string(),
  type: FieldTypeSchema,
  sourceType: z.string().optional(),
  required: z.boolean().optional(),
  unique: z.boolean().optional(),
  /** 数式・集計・自動計算等で元システムが値を算出するフィールド（利用者は直接入力しない） */
  computed: z.boolean().optional(),
  options: z.array(NormalizedFieldOptionSchema).optional(),
  /** `rich_text` 等の本文書式（既定は `html`。Markdown を使う SaaS では `markdown` を指定） */
  format: fallbackEnum(['html', 'markdown'], 'html').optional(),
  /** `currency` 型の ISO 4217 通貨コード（例: "JPY"） */
  currencyCode: z.string().min(1).optional(),
  /** マルチ通貨コレクションでレコードごとの通貨コードを保持する別フィールドのコード */
  currencyFieldCode: z.string().min(1).optional(),
  /** 数値系の表示小数桁数 */
  scale: z.number().int().nonnegative().optional(),
  /** 数値系の表示単位（例: "kg"）とその位置 */
  unit: z.string().optional(),
  unitPosition: fallbackEnum(['before', 'after'], 'after').optional(),
  /** `rating` 型の最大値 */
  ratingMax: z.number().int().positive().optional(),
  sourceMeta: SourceMetaSchema.optional(),
});
export type NormalizedSubtableField = z.infer<typeof NormalizedSubtableFieldSchema>;

export const NormalizedFieldSchema = NormalizedSubtableFieldSchema.extend({
  subtableFields: z.array(NormalizedSubtableFieldSchema).optional(),
});
export type NormalizedField = z.infer<typeof NormalizedFieldSchema>;

export const NormalizedCollectionSchemaFileSchema = z.looseObject({
  formatVersion: CompatibleFormatVersionSchema,
  archiveCollectionId: z.string().min(1),
  sourceSystem: z.string().min(1),
  /** 取得元システムインスタンス識別子（例: サブドメイン・テナントID） */
  sourceSystemId: z.string().min(1).optional(),
  sourceCollectionId: z.string().min(1),
  namespace: z.string().nullable().optional().default(null),
  name: z.string(),
  description: z.string().optional(),
  revision: z.string().nullable(),
  /** レコードの表示名として使うフィールド（Salesforce の Name、Notion のタイトル等） */
  titleFieldCode: z.string().min(1).nullable().optional(),
  /** 利用者向けの採番値（主キーとは別の表示用番号、例: "APP-12"）を持つフィールド */
  displayKeyFieldCode: z.string().min(1).nullable().optional(),
  fields: z.array(NormalizedFieldSchema),
  sourceMeta: SourceMetaSchema.optional(),
});
export type NormalizedCollectionSchemaFile = z.infer<typeof NormalizedCollectionSchemaFileSchema>;

// --- layout.json ---

export const NormalizedLayoutRowSchema = z.looseObject({
  fieldCodes: z.array(z.string().min(1)),
});
export type NormalizedLayoutRow = z.infer<typeof NormalizedLayoutRowSchema>;

export const LAYOUT_SECTION_KINDS = ['row', 'group', 'subtable', 'related_list'] as const;
const KNOWN_LAYOUT_SECTION_KINDS = new Set<string>(LAYOUT_SECTION_KINDS);

export const NormalizedLayoutSectionSchema = z.discriminatedUnion('kind', [
  z.looseObject({
    kind: z.literal('row'),
    fieldCodes: z.array(z.string().min(1)),
  }),
  z.looseObject({
    kind: z.literal('group'),
    code: z.string().min(1),
    label: z.string(),
    rows: z.array(NormalizedLayoutRowSchema),
  }),
  z.looseObject({
    kind: z.literal('subtable'),
    fieldCode: z.string().min(1),
    displayFields: z.array(z.string().min(1)).optional(),
  }),
  z.looseObject({
    kind: z.literal('related_list'),
    fieldCode: z.string().min(1),
  }),
]);
export type NormalizedLayoutSection = z.infer<typeof NormalizedLayoutSectionSchema>;

/** 未知の `kind` を持つセクション（将来のマイナーバージョンの要素）。読み取り時は無視する。 */
const UnknownLayoutSectionSchema = z.looseObject({
  kind: z
    .string()
    .min(1)
    .refine((kind) => !KNOWN_LAYOUT_SECTION_KINDS.has(kind), {
      message: 'Known layout section kind has an invalid shape.',
    }),
});

const isKnownLayoutSection = (section: { kind: string }): section is NormalizedLayoutSection =>
  KNOWN_LAYOUT_SECTION_KINDS.has(section.kind);

export const NormalizedLayoutFileSchema = z.looseObject({
  formatVersion: CompatibleFormatVersionSchema,
  archiveCollectionId: z.string().min(1),
  sections: z
    .array(z.union([NormalizedLayoutSectionSchema, UnknownLayoutSectionSchema]))
    .transform((sections) => sections.filter(isKnownLayoutSection)),
  sourceMeta: SourceMetaSchema.optional(),
});
export type NormalizedLayoutFile = z.infer<typeof NormalizedLayoutFileSchema>;

// --- views.json ---

/** ビュー種別。未知の種別は保持し、既定の一覧表示には `list` を用いる。 */
export const VIEW_KINDS = ['list', 'board', 'calendar', 'gallery', 'timeline', 'custom'] as const;

export const NormalizedViewSchema = z.looseObject({
  id: z.string().min(1),
  name: z.string(),
  kind: openEnum(VIEW_KINDS),
  isDefault: z.boolean().optional(),
  fields: z.array(z.string().min(1)),
  sort: z.array(RelationSortClauseSchema).optional(),
  filter: RelationFilterExprSchema.optional(),
  /** 元システムのビュー絞り込み条件（動的関数等で静的評価不能な場合も黙殺せず記録する） */
  sourceFilter: SourceFilterMetaSchema.optional(),
  /** `board` ビューのグループ化基準フィールドコード（任意） */
  groupByFieldCode: z.string().min(1).optional(),
  /** `calendar` / `timeline` ビューの開始日フィールドコード（任意） */
  dateFieldCode: z.string().min(1).optional(),
  /** `timeline` ビューの終了日フィールドコード（任意） */
  endDateFieldCode: z.string().min(1).optional(),
  /** `gallery` ビューのカバー画像フィールドコード（任意） */
  coverFieldCode: z.string().min(1).optional(),
  sourceMeta: SourceMetaSchema.optional(),
});
export type NormalizedView = z.infer<typeof NormalizedViewSchema>;

export const NormalizedViewsFileSchema = z.looseObject({
  formatVersion: CompatibleFormatVersionSchema,
  archiveCollectionId: z.string().min(1),
  views: z.array(NormalizedViewSchema),
  sourceMeta: SourceMetaSchema.optional(),
});
export type NormalizedViewsFile = z.infer<typeof NormalizedViewsFileSchema>;

// --- relations.json ---

export const RelationFieldMappingSchema = z.looseObject({
  sourceFieldCode: z.string().min(1),
  targetFieldCode: z.string().min(1),
});
export type RelationFieldMapping = z.infer<typeof RelationFieldMappingSchema>;

/** 書き込み側が出力するキー参照（既知の種別のみ）。 */
export type RelationKeyRef =
  | { kind: 'record_id' }
  | { kind: 'field'; fieldCode: string; subtableCode?: string };

/** 読み取り時に未知のキー種別を表す内部ノード。これを使うリレーションは `unsupported`。 */
export type UnsupportedRelationKeyRef = { kind: '$unsupported'; sourceKind: string };
export type ParsedRelationKeyRef = RelationKeyRef | UnsupportedRelationKeyRef;

const KNOWN_KEY_KINDS = new Set<string>(['record_id', 'field']);

/**
 * 照合キーの明示的な指定。
 * - `{ kind: 'record_id' }`: `records.record_id`（元システムの不変主キー）で照合する
 * - `{ kind: 'field', fieldCode, subtableCode? }`: 指定フィールドの値で照合する
 */
export const RelationKeyRefSchema: z.ZodType<ParsedRelationKeyRef> = z.union([
  z.looseObject({ kind: z.literal('record_id') }),
  z.looseObject({
    kind: z.literal('field'),
    fieldCode: z.string().min(1),
    subtableCode: z.string().min(1).optional(),
  }),
  z
    .looseObject({
      kind: z
        .string()
        .min(1)
        .refine((kind) => !KNOWN_KEY_KINDS.has(kind), {
          message: 'Known key kind has an invalid shape.',
        }),
    })
    .transform(
      (ref): UnsupportedRelationKeyRef => ({ kind: '$unsupported', sourceKind: ref.kind })
    ),
]);

/**
 * リレーションの参照先 1 件。`reference` は複数の参照先（多態参照）を持てる。
 */
export const RelationTargetSchema = z.looseObject({
  /** 参照先のシステム種別（例: "kintone", "salesforce"。省略時は manifest.source.system と同一） */
  sourceSystem: z.string().min(1).optional(),
  sourceSystemId: z.string().min(1),
  sourceCollectionId: z.string().min(1),
  namespace: z.string().nullable().optional(),
  archiveCollectionId: z.string().min(1).nullable(),
  status: RelationIncludeStatusSchema,
  /** `reference` / `lookup` で参照値と照合する参照先側のキー */
  key: RelationKeyRefSchema.optional(),
});
export type RelationTarget = z.infer<typeof RelationTargetSchema>;

/** `relatedRecords` の結合条件 1 組（複数指定時はすべての AND）。 */
export const RelationJoinConditionSchema = z.looseObject({
  sourceKey: RelationKeyRefSchema,
  targetKey: RelationKeyRefSchema,
});
export type RelationJoinCondition = z.infer<typeof RelationJoinConditionSchema>;

export const ArchiveRelationSchema = z.looseObject({
  id: z.string().min(1),
  type: RelationTypeSchema,
  /** リレーションの識別名・表示名（親側に仮想フィールドを持たない逆参照 `relatedRecords` 等で使用） */
  name: z.string().optional(),
  label: z.string().optional(),
  cardinality: RelationCardinalitySchema.optional(),
  source: z.looseObject({
    archiveCollectionId: z.string().min(1),
    /** `reference` / `lookup` では必須。親側に仮想フィールドを持たない `relatedRecords` / `action` では省略可 */
    fieldCode: z.string().min(1).optional(),
    subtableCode: z.string().min(1).optional(),
  }),
  targets: z.array(RelationTargetSchema).min(1),
  join: z.array(RelationJoinConditionSchema).optional(),
  fieldMappings: z.array(RelationFieldMappingSchema).optional(),
  filter: RelationFilterExprSchema.optional(),
  sourceFilter: SourceFilterMetaSchema.optional(),
  sort: z.array(RelationSortClauseSchema).optional(),
  displayFields: z.array(z.string()).optional(),
  rawDefinition: z.unknown().optional(),
});
export type ArchiveRelation = z.infer<typeof ArchiveRelationSchema>;

const KNOWN_RELATION_TYPE_SET = new Set<string>(RELATION_TYPES);

/**
 * 既知 type の必須構造を満たさない「未知 type」のリレーション。前方互換のため、ファイル全体を
 * 検証エラーにせず読み取り時に除外する（既知 type で構造が不正な場合は従来どおり検証エラー）。
 */
const UnrecognizedRelationSchema = z
  .looseObject({
    id: z.string().min(1),
    type: z
      .string()
      .min(1)
      .refine((type) => !KNOWN_RELATION_TYPE_SET.has(type)),
  })
  .transform(() => null);

export const ArchiveRelationsFileSchema = z.looseObject({
  formatVersion: CompatibleFormatVersionSchema,
  relations: z
    .array(z.union([ArchiveRelationSchema, UnrecognizedRelationSchema]))
    .transform((items) => items.filter((item): item is ArchiveRelation => item !== null)),
});
export type ArchiveRelationsFile = z.infer<typeof ArchiveRelationsFileSchema>;

// --- manifest.json ---

export const ARCHIVE_ERROR_SCOPES = [
  'discovery',
  'collection',
  'record',
  'attachment',
  'archive',
] as const;

export const ArchiveErrorEntrySchema = z.looseObject({
  /** 未知のスコープは `archive` として扱う。 */
  scope: fallbackEnum(ARCHIVE_ERROR_SCOPES, 'archive'),
  sourceCollectionId: z.string().optional(),
  archiveCollectionId: z.string().optional(),
  recordId: z.string().optional(),
  sourceFileId: z.string().optional(),
  fileName: z.string().optional(),
  code: z.string().optional(),
  message: z.string(),
});
export type ArchiveErrorEntry = z.infer<typeof ArchiveErrorEntrySchema>;

export const ArchiveCollectionManifestEntrySchema = z.looseObject({
  archiveCollectionId: z.string().min(1),
  /** 取得元システム種別（省略時は `manifest.source.system` と同一） */
  sourceSystem: z.string().min(1).optional(),
  /** 取得元システムインスタンス識別子（省略時は `manifest.source.sourceSystemId` と同一） */
  sourceSystemId: z.string().min(1).optional(),
  sourceCollectionId: z.string().min(1),
  namespace: z.string().nullable().optional().default(null),
  name: z.string(),
  isRoot: z.boolean().optional().default(false),
  accessScope: CollectionAccessScopeSchema.optional().default('unknown'),
  /** 取得時に元システムへ指定した絞り込み条件（方言付き原文）。全件取得は `null` */
  sourceQuery: SourceQueryMetaSchema.nullable(),
  includeAttachments: z.boolean(),
  startedAt: IsoDateTimeSchema,
  finishedAt: IsoDateTimeSchema,
  expectedRecordCount: z.number().int().nonnegative().nullable(),
  exportedRecordCount: z.number().int().nonnegative(),
  attachmentCount: z.number().int().nonnegative(),
  attachmentSavedCount: z.number().int().nonnegative(),
  attachmentFailedCount: z.number().int().nonnegative(),
  attachmentTotalBytes: z.number().int().nonnegative(),
  schemaRevision: z.string().nullable(),
  artifacts: z.record(z.string(), z.string()).optional().default({}),
  status: ArchiveScopeStatusSchema,
  warnings: z.array(z.string()),
  sourceMeta: SourceMetaSchema.optional(),
});
export type ArchiveCollectionManifestEntry = z.infer<typeof ArchiveCollectionManifestEntrySchema>;

export const EXCLUDED_COLLECTION_REASONS = [
  'not_selected',
  'inaccessible',
  'depth_limit',
  'node_limit',
] as const;

export const ExcludedCollectionManifestEntrySchema = z.looseObject({
  sourceSystemId: z.string().min(1).optional(),
  sourceCollectionId: z.string().min(1),
  namespace: z.string().nullable().optional().default(null),
  name: z.string().nullable(),
  reason: openEnum(EXCLUDED_COLLECTION_REASONS),
  referencedBy: z.array(
    z.looseObject({
      sourceCollectionId: z.string().min(1),
      namespace: z.string().nullable().optional(),
      relationType: RelationTypeSchema,
      fieldCode: z.string().min(1).optional(),
    })
  ),
});
export type ExcludedCollectionManifestEntry = z.infer<typeof ExcludedCollectionManifestEntrySchema>;

export const ArchiveManifestSchema = z.looseObject({
  /** パッケージ形式識別子（他ツールの manifest.json と機械的に区別するための固定マーカー） */
  format: z.literal(ARCHIVE_FORMAT_ID).optional().default(ARCHIVE_FORMAT_ID),
  formatVersion: CompatibleFormatVersionSchema,
  archiveId: z.string().min(1),
  generator: z.looseObject({
    name: z.string().min(1),
    version: z.string().min(1),
  }),
  createdAt: IsoDateTimeSchema,
  startedAt: IsoDateTimeSchema,
  finishedAt: IsoDateTimeSchema,
  /** 取得元システムで日時を表示する際の IANA タイムゾーン名（例: "Asia/Tokyo"） */
  timezone: z.string().min(1),
  /** アーカイブ生成時の既定ロケール（BCP 47、例: "ja-JP"） */
  locale: z.string().min(1).optional(),
  source: z.looseObject({
    system: z.string().min(1),
    sourceSystemId: z.string().min(1),
    origin: z.string(),
    namespace: z.string().nullable().optional().default(null),
    executedBy: z.looseObject({
      id: z.string(),
      name: z.string(),
      code: z.string().optional(),
      email: z.string().optional(),
    }),
    sourceMeta: SourceMetaSchema.optional(),
  }),
  rootArchiveCollectionId: z.string().nullable().optional().default(null),
  collections: z.array(ArchiveCollectionManifestEntrySchema),
  excludedCollections: z.array(ExcludedCollectionManifestEntrySchema),
  status: ArchiveScopeStatusSchema,
  warnings: z.array(z.string()),
  knownLimitations: z.array(z.string()),
  errors: z.array(ArchiveErrorEntrySchema),
});
export type ArchiveManifest = z.infer<typeof ArchiveManifestSchema>;

// --- checksums.json ---

export const ArchiveChecksumEntrySchema = z.looseObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().nonnegative(),
});
export type ArchiveChecksumEntry = z.infer<typeof ArchiveChecksumEntrySchema>;

/** 検証アルゴリズムは閉じた値とする（未知のアルゴリズムは検証不能のため拒否）。 */
export const ArchiveChecksumsFileSchema = z.looseObject({
  formatVersion: CompatibleFormatVersionSchema,
  algorithm: z.literal('SHA-256'),
  entries: z.record(z.string(), ArchiveChecksumEntrySchema),
});
export type ArchiveChecksumsFile = z.infer<typeof ArchiveChecksumsFileSchema>;

// --- records.sqlite 入力 ---

export type ArchiveAttachmentRecordInput = {
  attachmentId: string;
  recordId: string;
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
