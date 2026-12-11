import {
  ARCHIVE_FORMAT_ID,
  ARCHIVE_FORMAT_VERSION,
  ARCHIVE_ROOT_FILES,
  type ArchiveAttachmentRecordInput,
  type ArchiveChecksumEntry,
  ArchiveChecksumsFileSchema,
  type ArchiveCollectionManifestEntry,
  type ArchiveErrorEntry,
  type ArchiveManifest,
  ArchiveManifestSchema,
  type ArchiveRelation,
  ArchiveRelationsFileSchema,
  type ArchiveScopeStatus,
  ATTACHMENT_SHARD_THRESHOLD,
  assertSafeArchivePath,
  assertSafeArchiveSegment,
  assertValidAttachmentId,
  buildArtifactArchivePath,
  buildAttachmentArchivePath,
  type CanonicalFieldValue,
  type CanonicalFileRef,
  type CanonicalRecordInput,
  type CanonicalSubtableRow,
  type CollectionAccessScope,
  type ExcludedCollectionManifestEntry,
  findRelationCollectionIssues,
  findRelationWriteIssues,
  findSchemaWriteIssues,
  findUnsupportedFilterOps,
  formatAttachmentId,
  getArchiveCollectionFilePaths,
  isKnownRelationType,
  type NormalizedCollectionSchemaFile,
  NormalizedCollectionSchemaFileSchema,
  type NormalizedField,
  type NormalizedLayoutFile,
  NormalizedLayoutFileSchema,
  type NormalizedViewsFile,
  NormalizedViewsFileSchema,
  resolveFieldType,
  type SourceQueryMeta,
  VIEW_KINDS,
} from '@herita/archive-format';
import { encodeJson, encodeUtf8, sha256Hex } from '../crypto/checksum.ts';
import {
  collectAttachmentRefsFromRecords,
  type DiscoveredAttachmentRef,
} from '../sqlite/field-extractor.ts';
import { buildRecordsSqlite } from '../sqlite/sqlite-builder.ts';
import { collectZipBytes, type ZipStreamEntry } from '../zip/zip-writer.ts';
import { generateArchiveReadme } from './readme-generator.ts';

export const DEFAULT_ATTACHMENT_CONCURRENCY = 3;
export const MAX_ARCHIVE_ENTRY_BYTES = 512 * 1024 * 1024; // 512 MiB（読み取り上限と一致）

export class ArchiveWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveWriteError';
  }
}

export type ArchiveCollectionArtifactInput = {
  /** 保存ファイル名（省略時は `<key>.json` または `<key>.bin`） */
  fileName?: string;
  /** JSON 化可能なオブジェクト、または生バイナリ */
  data: unknown | Uint8Array;
};

export type ArchiveCollectionBuildInput = {
  archiveCollectionId: string;
  /** 取得元システム種別（省略時は `manifest.source.system` と同一） */
  sourceSystem?: string;
  sourceSystemId?: string;
  sourceCollectionId: string;
  namespace?: string | null;
  name: string;
  isRoot?: boolean;
  accessScope?: CollectionAccessScope;
  /** 取得時に元システムへ指定した絞り込み条件（方言付き原文）。全件取得は省略または `null` */
  sourceQuery?: SourceQueryMeta | null;
  includeAttachments: boolean;
  /** true の場合、同一コレクション内で SHA-256 が一致する添付バイナリを 1 ファイルへ重複排除する */
  deduplicateAttachments?: boolean;
  schemaRevision?: string | null;
  expectedRecordCount?: number | null;
  normalizedSchema: NormalizedCollectionSchemaFile;
  sourceSchema?: unknown;
  layout?: NormalizedLayoutFile;
  views?: NormalizedViewsFile;
  /** 元システム固有の補助成果物（例: appSettings, actions 等） */
  artifacts?: Record<string, ArchiveCollectionArtifactInput>;
  warnings?: string[];
  /**
   * 移行などで元の取得状態（`partial` / `failed` 等）を下回らないようにするための下限ステータス。
   * 未指定時は従来どおり自動算出したステータスを採用する。
   */
  minimumStatus?: ArchiveScopeStatus;
  /** コレクションの取得開始日時（移行時など元の取得期間を引き継ぐ場合に指定） */
  startedAt?: string;
  /** コレクションの取得終了日時（移行時など元の取得期間を引き継ぐ場合に指定） */
  finishedAt?: string;
  sourceMeta?: Record<string, unknown>;
  records: readonly CanonicalRecordInput[];
  downloadAttachment?: (ref: DiscoveredAttachmentRef) => Promise<Uint8Array>;
};

export type BuildArchiveParams = {
  archiveId: string;
  generator: { name: string; version: string };
  source: ArchiveManifest['source'];
  rootArchiveCollectionId?: string | null;
  collections: readonly ArchiveCollectionBuildInput[];
  relations: readonly ArchiveRelation[];
  excludedCollections?: readonly ExcludedCollectionManifestEntry[];
  globalWarnings?: readonly string[];
  knownLimitations?: readonly string[];
  /** 移行時に元のエラー記録を引き継ぐための初期エラー配列 */
  initialErrors?: readonly ArchiveErrorEntry[];
  /** 移行時に元の全体ステータス（`partial` / `failed` 等）を勝手に上位へ昇格させないための下限ステータス */
  minimumStatus?: ArchiveScopeStatus;
  createdAt?: string;
  /** アーカイブ全体の取得開始日時（移行時など元の取得期間を引き継ぐ場合に指定） */
  startedAt?: string;
  /** アーカイブ全体の取得終了日時（移行時など元の取得期間を引き継ぐ場合に指定） */
  finishedAt?: string;
  timezone?: string;
  locale?: string;
  overrideWasmBinary?: Uint8Array;
};

export type BuiltArchiveBundle = {
  manifest: ArchiveManifest;
  entries: Map<string, Uint8Array>;
  zipBytes: Uint8Array;
};

export const DEFAULT_KNOWN_LIMITATIONS: readonly string[] = [
  '元の業務システムのレコード・フィールド単位のアクセス権はアーカイブに自動継承されません。',
  '実行アカウントの権限で見えないデータは取得結果から欠落し、件数照合では検出できません。',
  '複数コレクションにまたがる原子的スナップショットは保証されません。',
  'カスタマイズスクリプト・他プラグイン・外部連携による暗黙のリレーションは自動解析対象外です。',
  '電子帳簿保存法等の法定保存要件（タイムスタンプ・真正性証明）は保証対象外です。',
];

const STATUS_SEVERITY: Record<ArchiveScopeStatus, number> = {
  complete_for_scope: 0,
  partial: 1,
  failed: 2,
};

const worstStatus = (a: ArchiveScopeStatus, b?: ArchiveScopeStatus): ArchiveScopeStatus => {
  if (!b) return a;
  return STATUS_SEVERITY[b] > STATUS_SEVERITY[a] ? b : a;
};

const pushUnique = (list: string[], message: string): void => {
  if (!list.includes(message)) {
    list.push(message);
  }
};

const toAttachmentRecord = (
  ref: DiscoveredAttachmentRef,
  attachmentId: string,
  result: Pick<
    ArchiveAttachmentRecordInput,
    'archivePath' | 'sizeBytes' | 'sha256' | 'status' | 'errorMessage'
  >
): ArchiveAttachmentRecordInput => ({
  attachmentId,
  recordId: ref.recordId,
  ownerKind: ref.ownerKind,
  ownerId: ref.ownerId,
  fieldCode: ref.fieldCode,
  subtableCode: ref.subtableCode,
  rowId: ref.rowId,
  sourceFileId: ref.sourceFileId,
  externalUrl: ref.externalUrl,
  originalName: ref.originalName,
  mimeType: ref.mimeType,
  ...result,
});

/**
 * 発見された添付参照それぞれに衝突のない `attachmentId` を確定する。
 * 事前指定 ID（`preassignedAttachmentId`）の形式検証および重複検出を行ったうえで、
 * 未指定の参照には既存 ID と衝突しない連番 ID（`att000001`〜）を割り当てる。
 */
const allocateAttachmentIds = (
  refs: readonly DiscoveredAttachmentRef[],
  archiveCollectionId: string
): string[] => {
  // 大文字小文字を無視して一意性を検証する（ケース非依存 FS でのエントリパス衝突を事前に防ぐ）
  const usedLower = new Set<string>();
  for (const ref of refs) {
    if (!ref.preassignedAttachmentId) continue;
    const valid = assertValidAttachmentId(ref.preassignedAttachmentId);
    const lower = valid.toLowerCase();
    if (usedLower.has(lower)) {
      throw new ArchiveWriteError(
        `Duplicate preassigned attachmentId "${valid}" (case-insensitive) in collection "${archiveCollectionId}".`
      );
    }
    usedLower.add(lower);
  }
  let nextAuto = 0;
  return refs.map((ref) => {
    if (ref.preassignedAttachmentId) {
      return ref.preassignedAttachmentId;
    }
    for (;;) {
      const candidate = formatAttachmentId(nextAuto++);
      const lower = candidate.toLowerCase();
      if (!usedLower.has(lower)) {
        usedLower.add(lower);
        return candidate;
      }
    }
  });
};

const throwIfIssues = (context: string, issues: readonly string[]): void => {
  if (issues.length > 0) {
    throw new ArchiveWriteError(`Invalid archive input (${context}): ${issues.join(' ')}`);
  }
};

const MAX_REPORTED_RECORD_VALIDATION_ISSUES = 5;

const findNonFiniteNumberPaths = (
  value: unknown,
  path: string,
  out: string[],
  maxIssues: number
): void => {
  if (out.length >= maxIssues) return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      out.push(`Non-finite number (${String(value)}) at ${path}.`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      findNonFiniteNumberPaths(value[i], `${path}[${i}]`, out, maxIssues);
      if (out.length >= maxIssues) return;
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      findNonFiniteNumberPaths(v, `${path}.${k}`, out, maxIssues);
      if (out.length >= maxIssues) return;
    }
  }
};

const findRecordInputIssues = (records: readonly CanonicalRecordInput[]): string[] => {
  const issues: string[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    if (typeof rec.recordId !== 'string' || rec.recordId.trim().length === 0) {
      issues.push(`Record at index ${i} has an empty recordId.`);
    } else if (seenIds.has(rec.recordId)) {
      issues.push(`Duplicate recordId "${rec.recordId}".`);
    } else {
      seenIds.add(rec.recordId);
    }
    if (issues.length >= MAX_REPORTED_RECORD_VALIDATION_ISSUES) return issues;
    findNonFiniteNumberPaths(
      rec.fields,
      `record["${rec.recordId ?? i}"].fields`,
      issues,
      MAX_REPORTED_RECORD_VALIDATION_ISSUES
    );
    if (issues.length >= MAX_REPORTED_RECORD_VALIDATION_ISSUES) return issues;
  }
  return issues;
};

const MAX_REPORTED_RECORD_ID_MISMATCHES = 5;

/**
 * `record_id` 型フィールドの値が主キー（`recordId`）と一致することを検証する。
 * 仕様上この値は `records.record_id` と同一でなければならず、食い違うと照合結果が経路により変わるため拒否する。
 */
const findRecordIdFieldMismatches = (
  records: readonly CanonicalRecordInput[],
  schema: NormalizedCollectionSchemaFile
): string[] => {
  const codes = schema.fields.filter((f) => f.type === 'record_id').map((f) => f.code);
  if (codes.length === 0) return [];
  const issues: string[] = [];
  for (const record of records) {
    for (const code of codes) {
      const value = record.fields[code];
      if (value === null || value === undefined) continue;
      if (typeof value === 'string' || typeof value === 'number') {
        if (String(value) === record.recordId) continue;
      }
      issues.push(
        `Record "${record.recordId}" has record_id field "${code}" whose value differs from the primary key.`
      );
      if (issues.length >= MAX_REPORTED_RECORD_ID_MISMATCHES) return issues;
    }
  }
  return issues;
};

const KNOWN_VIEW_KINDS = new Set<string>(VIEW_KINDS);

/**
 * 書き込み側の義務（既知の値のみを出力）を満たすことを検証し、満たさない入力は出力前に拒否する。
 */
const assertWritableCollection = (
  collection: ArchiveCollectionBuildInput,
  normalizedSchema: NormalizedCollectionSchemaFile
): void => {
  const context = `collection ${collection.archiveCollectionId}`;
  throwIfIssues(context, findSchemaWriteIssues(normalizedSchema));
  throwIfIssues(context, findRecordInputIssues(collection.records));
  throwIfIssues(context, findRecordIdFieldMismatches(collection.records, normalizedSchema));
};

const assertWritableViews = (
  archiveCollectionId: string,
  parsedViews: NormalizedViewsFile
): void => {
  const context = `collection ${archiveCollectionId}`;
  const issues: string[] = [];
  for (const view of parsedViews.views) {
    if (!KNOWN_VIEW_KINDS.has(view.kind)) {
      issues.push(`View "${view.id}" has unknown kind "${view.kind}".`);
    }
    for (const op of findUnsupportedFilterOps(view.filter)) {
      issues.push(`View "${view.id}" uses unknown filter operator "${op}".`);
    }
  }
  throwIfIssues(context, issues);
};

const DEFAULT_ARCHIVE_TIMEZONE = 'UTC';

const attachIdsToFileList = (value: unknown, queue: string[] | undefined): CanonicalFieldValue => {
  if (!Array.isArray(value) || !queue || queue.length === 0) {
    return value as CanonicalFieldValue;
  }
  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const file = item as CanonicalFileRef;
    const hasSource = typeof file.sourceFileId === 'string' && file.sourceFileId.length > 0;
    const hasExternal = typeof file.externalUrl === 'string' && file.externalUrl.length > 0;
    if (!hasSource && !hasExternal) return item;
    const attId = queue.shift();
    if (!attId) return item;
    return { ...file, attachmentId: attId };
  }) as CanonicalFileRef[];
};

/**
 * 採番済みの `attachmentId` をレコード内の `file` 型フィールド・レコード添付・本文添付・コメント添付へ
 * 元の入力を破壊せず紐付ける。これにより `fields_json` / 本文参照と `attachments` テーブルの 1 対 1 結合を保証する。
 */
const bindAttachmentIdsToRecords = (
  records: readonly CanonicalRecordInput[],
  schemaFields: readonly NormalizedField[],
  attachments: readonly ArchiveAttachmentRecordInput[]
): CanonicalRecordInput[] => {
  if (attachments.length === 0) return [...records];

  const fileFieldCodes = new Set<string>();
  const subtableFileFields = new Map<string, Set<string>>();
  for (const f of schemaFields) {
    const t = resolveFieldType(f.type);
    if (t === 'file') {
      fileFieldCodes.add(f.code);
    } else if (t === 'subtable' && f.subtableFields) {
      const sub = new Set(
        f.subtableFields.filter((sf) => resolveFieldType(sf.type) === 'file').map((sf) => sf.code)
      );
      if (sub.size > 0) subtableFileFields.set(f.code, sub);
    }
  }

  const fieldQueues = new Map<string, string[]>();
  const recordQueues = new Map<string, string[]>();
  const bodyQueues = new Map<string, string[]>();
  const commentQueues = new Map<string, string[]>();

  const makeFieldKey = (
    recordId: string,
    fieldCode: string,
    subtableCode: string | null,
    rowId: string | null
  ) => `${recordId}\0${fieldCode}\0${subtableCode ?? ''}\0${rowId ?? ''}`;
  const makeCommentKey = (recordId: string, commentId: string) => `${recordId}\0${commentId}`;
  const pushQueue = (map: Map<string, string[]>, key: string, id: string) => {
    const list = map.get(key) ?? [];
    list.push(id);
    map.set(key, list);
  };

  for (const att of attachments) {
    if (att.ownerKind === 'field' && att.fieldCode) {
      pushQueue(
        fieldQueues,
        makeFieldKey(att.recordId, att.fieldCode, att.subtableCode, att.rowId),
        att.attachmentId
      );
    } else if (att.ownerKind === 'record') {
      pushQueue(recordQueues, att.recordId, att.attachmentId);
    } else if (att.ownerKind === 'body') {
      pushQueue(bodyQueues, att.recordId, att.attachmentId);
    } else if (att.ownerKind === 'comment' && att.ownerId) {
      pushQueue(commentQueues, makeCommentKey(att.recordId, att.ownerId), att.attachmentId);
    }
  }

  return records.map((record) => {
    let changed = false;
    let nextFields = record.fields;
    if (fileFieldCodes.size > 0 || subtableFileFields.size > 0) {
      const copiedFields: Record<string, CanonicalFieldValue> = { ...record.fields };
      let fieldsChanged = false;
      for (const [fieldCode, value] of Object.entries(record.fields)) {
        if (fileFieldCodes.has(fieldCode)) {
          const queue = fieldQueues.get(makeFieldKey(record.recordId, fieldCode, null, null));
          if (queue && queue.length > 0) {
            copiedFields[fieldCode] = attachIdsToFileList(value, queue);
            fieldsChanged = true;
          }
          continue;
        }
        const subFiles = subtableFileFields.get(fieldCode);
        if (!subFiles || !Array.isArray(value)) continue;
        let subChanged = false;
        const nextRows = value.map((rawRow, rowIndex) => {
          if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) return rawRow;
          const subRow = rawRow as CanonicalSubtableRow;
          if (!subRow.fields || typeof subRow.fields !== 'object') return rawRow;
          const rowId =
            typeof subRow.rowId === 'string' && subRow.rowId.length > 0
              ? subRow.rowId
              : String(rowIndex + 1);
          let rowChanged = false;
          const nextRowFields: Record<string, CanonicalFieldValue> = { ...subRow.fields };
          for (const [subFieldCode, subVal] of Object.entries(subRow.fields)) {
            if (!subFiles.has(subFieldCode)) continue;
            const queue = fieldQueues.get(
              makeFieldKey(record.recordId, subFieldCode, fieldCode, rowId)
            );
            if (queue && queue.length > 0) {
              nextRowFields[subFieldCode] = attachIdsToFileList(subVal, queue);
              rowChanged = true;
            }
          }
          if (!rowChanged) return rawRow;
          subChanged = true;
          return { ...subRow, fields: nextRowFields };
        });
        if (subChanged) {
          copiedFields[fieldCode] = nextRows as CanonicalSubtableRow[];
          fieldsChanged = true;
        }
      }
      if (fieldsChanged) {
        nextFields = copiedFields;
        changed = true;
      }
    }

    let nextRecordAttachments = record.attachments;
    const recQueue = recordQueues.get(record.recordId);
    if (record.attachments && recQueue && recQueue.length > 0) {
      nextRecordAttachments = attachIdsToFileList(
        record.attachments,
        recQueue
      ) as CanonicalFileRef[];
      changed = true;
    }

    let nextBody = record.body;
    const bodyQueue = bodyQueues.get(record.recordId);
    if (record.body?.attachments && bodyQueue && bodyQueue.length > 0) {
      nextBody = {
        ...record.body,
        attachments: attachIdsToFileList(record.body.attachments, bodyQueue) as CanonicalFileRef[],
      };
      changed = true;
    }

    let nextComments = record.comments;
    if (record.comments && record.comments.length > 0) {
      let commentsChanged = false;
      const mapped = record.comments.map((comment) => {
        const cQueue = commentQueues.get(makeCommentKey(record.recordId, comment.commentId));
        if (!comment.attachments || !cQueue || cQueue.length === 0) return comment;
        commentsChanged = true;
        return {
          ...comment,
          attachments: attachIdsToFileList(comment.attachments, cQueue) as CanonicalFileRef[],
        };
      });
      if (commentsChanged) {
        nextComments = mapped;
        changed = true;
      }
    }

    return changed
      ? {
          ...record,
          fields: nextFields,
          ...(nextRecordAttachments !== record.attachments
            ? { attachments: nextRecordAttachments }
            : {}),
          ...(nextBody !== record.body ? { body: nextBody } : {}),
          ...(nextComments !== record.comments ? { comments: nextComments } : {}),
        }
      : record;
  });
};

/**
 * 正本仕様 v1.0.0 に従ったアーカイブ一式（エントリマップ + 無圧縮 STORE ZIP バイナリ）を構築する。
 */
export const buildArchiveBundle = async (
  params: BuildArchiveParams
): Promise<BuiltArchiveBundle> => {
  const startedAt = params.startedAt ?? params.createdAt ?? new Date().toISOString();
  const zipEntryTimestamp = params.createdAt ?? startedAt;
  const entriesMap = new Map<string, Uint8Array>();
  const lowerEntryPaths = new Set<string>();
  const zipEntries: ZipStreamEntry[] = [];
  const checksums: Record<string, ArchiveChecksumEntry> = {};

  const collectionManifests: ArchiveCollectionManifestEntry[] = [];
  const errors: ArchiveErrorEntry[] = [...(params.initialErrors ?? [])];
  const globalWarnings: string[] = [];
  for (const w of params.globalWarnings ?? []) {
    pushUnique(globalWarnings, w);
  }

  const registerEntry = async (
    archivePath: string,
    bytes: Uint8Array,
    recordChecksum = true
  ): Promise<void> => {
    const safePath = assertSafeArchivePath(archivePath);
    if (bytes.byteLength > MAX_ARCHIVE_ENTRY_BYTES) {
      throw new ArchiveWriteError(
        `Archive entry "${safePath}" (${bytes.byteLength} bytes) exceeds max single entry limit (${MAX_ARCHIVE_ENTRY_BYTES} bytes).`
      );
    }
    const lowerPath = safePath.normalize('NFC').toLowerCase();
    if (entriesMap.has(safePath) || lowerEntryPaths.has(lowerPath)) {
      throw new ArchiveWriteError(`Duplicate archive entry path: ${safePath}`);
    }
    entriesMap.set(safePath, bytes);
    lowerEntryPaths.add(lowerPath);
    if (recordChecksum) {
      checksums[safePath] = {
        sha256: await sha256Hex(bytes),
        bytes: bytes.byteLength,
      };
    }
    zipEntries.push({
      name: safePath,
      input: bytes,
      size: bytes.byteLength,
      lastModified: new Date(zipEntryTimestamp),
    });
  };

  const seenCollectionIds = new Set<string>();
  for (const collection of params.collections) {
    try {
      assertSafeArchiveSegment(collection.archiveCollectionId);
    } catch (error) {
      throw new ArchiveWriteError(
        `Invalid archiveCollectionId "${collection.archiveCollectionId}": ${error instanceof Error ? error.message : String(error)}`
      );
    }
    if (seenCollectionIds.has(collection.archiveCollectionId)) {
      throw new ArchiveWriteError(
        `Duplicate archiveCollectionId: ${collection.archiveCollectionId}`
      );
    }
    seenCollectionIds.add(collection.archiveCollectionId);
    const colStartedAt = collection.startedAt ?? params.createdAt ?? new Date().toISOString();
    const paths = getArchiveCollectionFilePaths(collection.archiveCollectionId);
    const colWarnings: string[] = [];
    const selfDescribingPrefix = `コレクション「${collection.name}」(ID:${collection.sourceCollectionId})`;
    for (const w of collection.warnings ?? []) {
      pushUnique(colWarnings, w);
      pushUnique(
        globalWarnings,
        w.startsWith(selfDescribingPrefix)
          ? w
          : `[${collection.name} (ID:${collection.sourceCollectionId})] ${w}`
      );
    }

    const accessScope: CollectionAccessScope = collection.accessScope ?? 'unknown';
    if (accessScope === 'scoped') {
      const msg = `${selfDescribingPrefix} は制限付き権限で取得されたため、アクセス権によるレコード/フィールド欠落の可能性があります。`;
      pushUnique(colWarnings, msg);
      pushUnique(globalWarnings, msg);
    } else if (accessScope === 'unknown') {
      const msg = `${selfDescribingPrefix} は取得アカウントの権限スコープが不明なため、完全取得を断定できません。`;
      pushUnique(colWarnings, msg);
      pushUnique(globalWarnings, msg);
    }

    const normalizedSchema = NormalizedCollectionSchemaFileSchema.parse({
      ...collection.normalizedSchema,
      sourceSystemId:
        collection.normalizedSchema.sourceSystemId ??
        collection.sourceSystemId ??
        params.source.sourceSystemId,
    });
    assertWritableCollection(collection, normalizedSchema);
    const attachmentRefs = collectAttachmentRefsFromRecords(
      collection.records,
      normalizedSchema.fields
    );
    const attachmentRecords: ArchiveAttachmentRecordInput[] = [];
    let attachmentSavedCount = 0;
    let attachmentFailedCount = 0;
    let attachmentTotalBytes = 0;

    if (attachmentRefs.length > 0) {
      const allocatedIds = allocateAttachmentIds(attachmentRefs, collection.archiveCollectionId);
      const shardAttachments = attachmentRefs.length >= ATTACHMENT_SHARD_THRESHOLD;
      const savedPathBySha256 = new Map<string, string>();
      for (let i = 0; i < attachmentRefs.length; i++) {
        const ref = attachmentRefs[i]!;
        const attachmentId = allocatedIds[i]!;
        // 外部リンク添付（sourceFileId なし + externalUrl あり）はダウンロードせず external として記録する
        if (!ref.sourceFileId && ref.externalUrl) {
          attachmentRecords.push(
            toAttachmentRecord(ref, attachmentId, {
              archivePath: null,
              sizeBytes: ref.sizeBytes,
              sha256: null,
              status: 'external',
              errorMessage: null,
            })
          );
          continue;
        }
        if (!collection.includeAttachments) {
          attachmentRecords.push(
            toAttachmentRecord(ref, attachmentId, {
              archivePath: null,
              sizeBytes: ref.sizeBytes,
              sha256: null,
              status: 'skipped',
              errorMessage: null,
            })
          );
          continue;
        }
        const archivePath = buildAttachmentArchivePath(
          paths.attachmentsDir,
          attachmentId,
          ref.originalName,
          { shard: shardAttachments }
        );
        let downloaded: { bytes: Uint8Array; sha256: string } | null = null;
        try {
          if (!collection.downloadAttachment) {
            throw new Error('downloadAttachment handler is not provided');
          }
          const bytes = await collection.downloadAttachment(ref);
          if (bytes.byteLength > MAX_ARCHIVE_ENTRY_BYTES) {
            throw new ArchiveWriteError(
              `Archive entry "${archivePath}" exceeds maximum allowed size (${bytes.byteLength} > ${MAX_ARCHIVE_ENTRY_BYTES} bytes).`
            );
          }
          const sha256 = await sha256Hex(bytes);
          downloaded = { bytes, sha256 };
        } catch (error) {
          if (error instanceof ArchiveWriteError) {
            throw error;
          }
          attachmentFailedCount++;
          const errMsg = error instanceof Error ? error.message : String(error);
          errors.push({
            scope: 'attachment',
            sourceCollectionId: collection.sourceCollectionId,
            archiveCollectionId: collection.archiveCollectionId,
            recordId: ref.recordId,
            ...(ref.sourceFileId ? { sourceFileId: ref.sourceFileId } : {}),
            fileName: ref.originalName,
            message: errMsg,
          });
          attachmentRecords.push(
            toAttachmentRecord(ref, attachmentId, {
              archivePath: null,
              sizeBytes: ref.sizeBytes,
              sha256: null,
              status: 'failed',
              errorMessage: errMsg,
            })
          );
        }
        if (downloaded) {
          const { bytes, sha256 } = downloaded;
          const dedupedPath = collection.deduplicateAttachments
            ? savedPathBySha256.get(sha256)
            : undefined;
          let storedPath: string;
          if (dedupedPath) {
            storedPath = dedupedPath;
          } else {
            await registerEntry(archivePath, bytes, true);
            storedPath = archivePath;
            savedPathBySha256.set(sha256, archivePath);
            attachmentTotalBytes += bytes.byteLength;
          }
          attachmentSavedCount++;
          attachmentRecords.push(
            toAttachmentRecord(ref, attachmentId, {
              archivePath: storedPath,
              sizeBytes: bytes.byteLength,
              sha256,
              status: 'saved',
              errorMessage: null,
            })
          );
        }
      }
    }

    const recordsWithAttachmentIds = bindAttachmentIdsToRecords(
      collection.records,
      normalizedSchema.fields,
      attachmentRecords
    );

    const builtSqlite = await buildRecordsSqlite({
      archiveCollectionId: collection.archiveCollectionId,
      sourceCollectionId: collection.sourceCollectionId,
      collectionName: collection.name,
      createdAt: colStartedAt,
      schemaFields: normalizedSchema.fields,
      records: recordsWithAttachmentIds,
      attachments: attachmentRecords,
      overrideWasmBinary: params.overrideWasmBinary,
    });
    await registerEntry(paths.recordsSqlite, builtSqlite.bytes);
    if (builtSqlite.invalidTemporalValueCount > 0) {
      const msg = `${selfDescribingPrefix} の日時値 ${builtSqlite.invalidTemporalValueCount} 件が規定形式（RFC 3339 等）でないため、日時による絞り込み・並べ替えの対象外です（値そのものは保持しています）。`;
      pushUnique(colWarnings, msg);
      pushUnique(globalWarnings, msg);
    }
    await registerEntry(paths.schema, encodeJson(normalizedSchema));
    if (collection.sourceSchema !== undefined) {
      await registerEntry(paths.sourceSchema, encodeJson(collection.sourceSchema));
    }

    const artifactsMap: Record<string, string> = {};

    if (collection.layout !== undefined) {
      const parsedLayout = NormalizedLayoutFileSchema.parse(collection.layout);
      if (parsedLayout.sections.length !== collection.layout.sections.length) {
        throw new ArchiveWriteError(
          `Invalid archive input (collection ${collection.archiveCollectionId}): layout contains unknown section kinds.`
        );
      }
      await registerEntry(paths.layout, encodeJson(parsedLayout));
      artifactsMap.layout = paths.layout;
    }
    if (collection.views !== undefined) {
      const parsedViews = NormalizedViewsFileSchema.parse(collection.views);
      assertWritableViews(collection.archiveCollectionId, parsedViews);
      await registerEntry(paths.views, encodeJson(parsedViews));
      artifactsMap.views = paths.views;
    }
    if (collection.artifacts) {
      for (const [key, artifact] of Object.entries(collection.artifacts)) {
        if (Object.hasOwn(artifactsMap, key)) {
          throw new ArchiveWriteError(
            `Duplicate collection artifact key "${key}" for collection "${collection.archiveCollectionId}".`
          );
        }
        const isBinary = artifact.data instanceof Uint8Array;
        const fileName = artifact.fileName ?? `${key}${isBinary ? '.bin' : '.json'}`;
        const artifactPath = buildArtifactArchivePath(paths.artifactsDir, fileName);
        const bytes = isBinary ? artifact.data : encodeJson(artifact.data);
        await registerEntry(artifactPath, bytes as Uint8Array);
        artifactsMap[key] = artifactPath;
      }
    }

    const expectedRecordCount =
      collection.expectedRecordCount !== undefined
        ? collection.expectedRecordCount
        : collection.records.length;
    const countMismatch =
      expectedRecordCount !== null && expectedRecordCount !== collection.records.length;
    if (countMismatch) {
      const diffMsg = `${selfDescribingPrefix} の取得件数（${collection.records.length}件）が期待件数（${expectedRecordCount}件）と異なります。`;
      pushUnique(colWarnings, diffMsg);
      pushUnique(globalWarnings, diffMsg);
    }

    const lacksFullAccess = accessScope !== 'full';
    const computedColStatus: ArchiveScopeStatus =
      lacksFullAccess || attachmentFailedCount > 0 || countMismatch
        ? 'partial'
        : 'complete_for_scope';
    const colStatus: ArchiveScopeStatus = worstStatus(computedColStatus, collection.minimumStatus);

    collectionManifests.push({
      archiveCollectionId: collection.archiveCollectionId,
      ...(collection.sourceSystem ? { sourceSystem: collection.sourceSystem } : {}),
      ...(collection.sourceSystemId ? { sourceSystemId: collection.sourceSystemId } : {}),
      sourceCollectionId: collection.sourceCollectionId,
      namespace: collection.namespace ?? null,
      name: collection.name,
      isRoot: collection.isRoot ?? false,
      accessScope,
      sourceQuery: collection.sourceQuery ?? null,
      includeAttachments: collection.includeAttachments,
      startedAt: colStartedAt,
      finishedAt: collection.finishedAt ?? params.createdAt ?? new Date().toISOString(),
      expectedRecordCount,
      exportedRecordCount: collection.records.length,
      attachmentCount: attachmentRefs.length,
      attachmentSavedCount,
      attachmentFailedCount,
      attachmentTotalBytes,
      schemaRevision: collection.schemaRevision ?? null,
      artifacts: artifactsMap,
      status: colStatus,
      warnings: colWarnings,
      ...(collection.sourceMeta ? { sourceMeta: collection.sourceMeta } : {}),
    });
  }

  const createdAt = params.createdAt ?? new Date().toISOString();
  const finishedAt = params.finishedAt ?? createdAt;
  let overallStatus: ArchiveScopeStatus = 'complete_for_scope';
  for (const entry of collectionManifests) {
    overallStatus = worstStatus(overallStatus, entry.status);
  }
  overallStatus = worstStatus(overallStatus, params.minimumStatus);

  const manifest = ArchiveManifestSchema.parse({
    format: ARCHIVE_FORMAT_ID,
    formatVersion: ARCHIVE_FORMAT_VERSION,
    archiveId: params.archiveId,
    generator: params.generator,
    createdAt,
    startedAt,
    finishedAt,
    timezone: params.timezone ?? DEFAULT_ARCHIVE_TIMEZONE,
    ...(params.locale ? { locale: params.locale } : {}),
    source: params.source,
    rootArchiveCollectionId: params.rootArchiveCollectionId ?? null,
    collections: collectionManifests,
    excludedCollections: [...(params.excludedCollections ?? [])],
    status: overallStatus,
    warnings: globalWarnings,
    knownLimitations: [...(params.knownLimitations ?? DEFAULT_KNOWN_LIMITATIONS)],
    errors,
  });

  // 読み取り用スキーマは構造の異なる未知 type を黙って除外するため、未知 type は解析前に拒否する
  throwIfIssues(
    'relations.json',
    params.relations
      .filter((relation) => !isKnownRelationType(relation.type))
      .map((relation) => `Relation "${relation.id}" has unknown type "${relation.type}".`)
  );
  const relationsFile = ArchiveRelationsFileSchema.parse({
    formatVersion: ARCHIVE_FORMAT_VERSION,
    relations: [...params.relations],
  });
  const archiveCollectionIds = new Set(params.collections.map((c) => c.archiveCollectionId));
  throwIfIssues('relations.json', [
    ...relationsFile.relations.flatMap(findRelationWriteIssues),
    ...relationsFile.relations.flatMap((relation) =>
      findRelationCollectionIssues(relation, archiveCollectionIds)
    ),
  ]);

  await registerEntry(ARCHIVE_ROOT_FILES.manifest, encodeJson(manifest));
  await registerEntry(ARCHIVE_ROOT_FILES.relations, encodeJson(relationsFile));
  await registerEntry(ARCHIVE_ROOT_FILES.readme, encodeUtf8(generateArchiveReadme(manifest)));

  const checksumsFile = ArchiveChecksumsFileSchema.parse({
    formatVersion: ARCHIVE_FORMAT_VERSION,
    algorithm: 'SHA-256',
    entries: checksums,
  });

  await registerEntry(ARCHIVE_ROOT_FILES.checksums, encodeJson(checksumsFile), false);

  const zipBytes = await collectZipBytes(zipEntries);

  return {
    manifest,
    entries: entriesMap,
    zipBytes,
  };
};
