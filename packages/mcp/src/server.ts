import type {
  LoadedArchiveCollection,
  OpenedArchive,
  RecordFieldFilter,
  StoredRecord,
} from '@herita/archive-core';
import {
  type CanonicalFieldType,
  type CanonicalFieldValue,
  type CanonicalSubtableRow,
  type NormalizedField,
  resolveFieldType,
} from '@herita/archive-format';
import { resolveLookupRelation, resolveRelatedRecordsRelation } from '@herita/relation-engine';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ArchiveRegistry } from './archive-registry.ts';

declare const __HERITA_MCP_VERSION__: string | undefined;
const MCP_SERVER_VERSION =
  typeof __HERITA_MCP_VERSION__ === 'string' ? __HERITA_MCP_VERSION__ : '1.1.0';
const MAX_SEARCH_LIMIT = 100;
const MAX_RELATED_RECORDS_PER_RELATION = 50;
const MAX_TEXT_ATTACHMENT_BYTES = 64 * 1024;
const MAX_TEXT_ATTACHMENT_VERIFY_BYTES = 10 * 1024 * 1024; // 10 MiB OOM 防御上限

const SAFE_TEXT_ATTACHMENT_MIMES = new Set([
  'text/plain',
  'text/csv',
  'text/tab-separated-values',
  'text/markdown',
  'application/json',
]);
const SAFE_TEXT_ATTACHMENT_EXTS = new Set(['txt', 'csv', 'tsv', 'json', 'md', 'log']);

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const stripHtmlForText = (html: string): string =>
  html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const formatReadableValue = (
  value: CanonicalFieldValue | undefined,
  fieldType?: CanonicalFieldType,
  fieldFormat?: 'html' | 'markdown'
): unknown => {
  if (value === null || value === undefined) return null;
  if (fieldType === 'rich_text' && fieldFormat !== 'markdown' && typeof value === 'string') {
    return stripHtmlForText(value);
  }
  return value;
};

const summarizeRecord = (
  stored: StoredRecord,
  schemaFields: readonly NormalizedField[]
): Record<string, unknown> => {
  const fields: Record<string, unknown> = {};
  for (const schema of schemaFields) {
    const type = resolveFieldType(schema.type);
    if (type === 'related_list') continue;
    const raw = stored.fields[schema.code];
    if (raw !== undefined) {
      fields[schema.code] = formatReadableValue(raw, type, schema.format);
    }
  }
  return {
    recordId: stored.recordId,
    revision: stored.revision,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
    fields,
    ...(stored.body
      ? {
          body:
            stored.body.format === 'html'
              ? { format: 'text', content: stripHtmlForText(stored.body.content) }
              : stored.body,
        }
      : {}),
  };
};

const extractNormalizedExtension = (fileName: string): string => {
  const cleaned = fileName.trim().replace(/[. ]+$/, '');
  const lastDot = cleaned.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === cleaned.length - 1) return '';
  return cleaned.slice(lastDot + 1).toLowerCase();
};

/**
 * プレーンテキスト添付ファイル判定（厳格ホワイトリスト）。
 */
export const isSafePlainTextAttachment = (
  fileName: string,
  mimeType: string | null | undefined
): boolean => {
  const ext = extractNormalizedExtension(fileName);
  const mime = (mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';

  if (ext.length > 0) {
    if (!SAFE_TEXT_ATTACHMENT_EXTS.has(ext)) {
      return false;
    }
    return mime === '' || SAFE_TEXT_ATTACHMENT_MIMES.has(mime);
  }

  return SAFE_TEXT_ATTACHMENT_MIMES.has(mime);
};

/**
 * UTF-8 マルチバイト文字の途中で切断しないよう切り詰め境界をコードポイント先頭へ揃えて復号する。
 * NUL バイトまたは不正 UTF-8 を検出した場合はバイナリ扱いで例外を投げる。
 */
export const decodeSafeUtf8Slice = (
  bytes: Uint8Array,
  maxBytes: number
): { text: string; truncated: boolean } => {
  const truncated = bytes.byteLength > maxBytes;
  let end = truncated ? maxBytes : bytes.byteLength;
  if (truncated) {
    while (end > 0 && (bytes[end]! & 0xc0) === 0x80) {
      end--;
    }
  }
  const slice = bytes.subarray(0, end);
  for (let i = 0; i < slice.byteLength; i++) {
    if (slice[i] === 0x00) {
      throw new Error('バイナリデータ（NULバイト）が含まれているため本文読取を拒否しました。');
    }
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(slice);
    return { text, truncated };
  } catch {
    throw new Error('有効な UTF-8 テキストではないため本文読取を拒否しました。');
  }
};

const collectWarningsForCollection = (
  archive: OpenedArchive,
  collection: LoadedArchiveCollection
): string[] => {
  const warnings: string[] = [];
  if (archive.startupVerification.status !== 'valid') {
    warnings.push(
      `警告: アーカイブの起動時整合性チェック状態が ${archive.startupVerification.status} です。`
    );
  }
  if (collection.manifest.status !== 'complete_for_scope') {
    warnings.push(
      `注意: このコレクションは部分取得（${collection.manifest.status}）のため、権限等による欠落レコードが存在する可能性があります。`
    );
  }
  return warnings;
};

/**
 * 検索・ソート対象フィールドの型を解決する。スキーマにないコード `_id` は主キー（records.record_id）の別名として扱う
 * （スキーマに同名フィールドがあればそちらを優先し、実フィールドと衝突しない）。
 */
const RECORD_ID_ALIAS = '_id';

const resolveQueryFieldType = (
  fieldTypeMap: ReadonlyMap<string, CanonicalFieldType>,
  fieldCode: string
): CanonicalFieldType | undefined =>
  fieldTypeMap.get(fieldCode) ?? (fieldCode === RECORD_ID_ALIAS ? 'record_id' : undefined);

const buildFieldTypeMap = (
  schemaFields: readonly NormalizedField[]
): Map<string, CanonicalFieldType> => {
  const map = new Map<string, CanonicalFieldType>();
  for (const field of schemaFields) {
    map.set(field.code, resolveFieldType(field.type));
  }
  for (const field of schemaFields) {
    if (field.subtableFields) {
      for (const sf of field.subtableFields) {
        if (!map.has(sf.code)) {
          map.set(sf.code, resolveFieldType(sf.type));
        }
      }
    }
  }
  return map;
};

const safeDecodeUriComponent = (raw: string): string => {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new Error(`不正な URI エンコードです: ${raw}`);
  }
};

const jsonTextResult = (payload: unknown, isError = false) => ({
  ...(isError ? { isError: true } : {}),
  content: [
    {
      type: 'text' as const,
      text: JSON.stringify(payload, null, 2),
    },
  ],
});

/**
 * Herita アーカイブに対するローカル・読み取り専用・単一ユーザー向け MCP サーバーを構築する。
 */
export const createHeritaMcpServer = (registry: ArchiveRegistry): McpServer => {
  const server = new McpServer(
    {
      name: 'herita-mcp',
      version: MCP_SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    }
  );

  // 1. list_archives
  server.registerTool(
    'list_archives',
    {
      title: 'マウント済みアーカイブ一覧',
      description:
        '現在マウントされている Herita アーカイブの一覧、収録コレクション概要、起動時整合性検証ステータス、警告・既知の制約を返します。',
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async () => {
      const archives = registry.list().map((m) => ({
        archiveId: m.mountId,
        label: m.archive.source.label,
        sourceKind: m.archive.source.kind,
        formatVersion: m.archive.manifest.formatVersion,
        createdAt: m.archive.manifest.createdAt,
        timezone: m.archive.manifest.timezone,
        sourceSystem: m.archive.manifest.source.system,
        sourceOrigin: m.archive.manifest.source.origin,
        scopeStatus: m.archive.manifest.status,
        startupVerification: {
          status: m.archive.startupVerification.status,
          verifiedCount: m.archive.startupVerification.verifiedCount,
          totalTrackedCount: m.archive.startupVerification.totalTrackedCount,
          mismatchCount: m.archive.startupVerification.mismatches.length,
          signaturePathCount: m.archive.startupVerification.signaturePaths.length,
        },
        collections: m.archive.manifest.collections.map((c) => ({
          archiveCollectionId: c.archiveCollectionId,
          sourceCollectionId: c.sourceCollectionId,
          name: c.name,
          isRoot: c.isRoot,
          accessScope: c.accessScope,
          exportedRecordCount: c.exportedRecordCount,
          attachmentSavedCount: c.attachmentSavedCount,
          status: c.status,
        })),
        excludedCollectionCount: m.archive.manifest.excludedCollections.length,
        warnings: m.archive.manifest.warnings,
        knownLimitations: m.archive.manifest.knownLimitations,
      }));
      return jsonTextResult({ archives });
    }
  );

  // 2. get_archive_overview
  server.registerTool(
    'get_archive_overview',
    {
      title: 'アーカイブ詳細概要・整合性検証',
      description:
        '指定アーカイブのマニフェスト詳細、収録/未収録コレクション、リレーション定義概要を返します。verifyAll=true で全ファイル SHA-256 検証も実行できます。',
      inputSchema: {
        archiveId: z.string().optional().describe('対象アーカイブID（1件のみマウント時は省略可）'),
        verifyAll: z
          .boolean()
          .optional()
          .describe('true の場合、全添付ファイルを含む全件 SHA-256 整合性チェックを実行'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ archiveId, verifyAll }) => {
      try {
        const mounted = registry.get(archiveId);
        const verification = verifyAll
          ? await mounted.archive.verifyAllEntries()
          : mounted.archive.startupVerification;

        return jsonTextResult({
          archiveId: mounted.mountId,
          manifest: mounted.archive.manifest,
          relations: mounted.archive.relations.map((r) => ({
            id: r.id,
            type: r.type,
            cardinality: r.cardinality,
            source: r.source,
            targets: r.targets,
            join: r.join,
            filter: r.filter,
            sourceFilter: r.sourceFilter,
            sort: r.sort,
          })),
          verification,
        });
      } catch (error) {
        return jsonTextResult(
          { error: error instanceof Error ? error.message : String(error) },
          true
        );
      }
    }
  );

  // 3. get_collection_schema
  server.registerTool(
    'get_collection_schema',
    {
      title: 'コレクションのスキーマとリレーション定義取得',
      description:
        '指定コレクションの正規化フィールド定義（コード・ラベル・型・選択肢・サブテーブル）とリレーション定義を返します。search_records でフィルターやソートを組む前に参照してください。',
      inputSchema: {
        archiveId: z.string().optional().describe('対象アーカイブID（1件のみマウント時は省略可）'),
        collection: z
          .string()
          .describe('コレクション指定（archiveCollectionId 例: c001 / 元ID / 名称）'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ archiveId, collection: collectionSelector }) => {
      try {
        const mounted = registry.get(archiveId);
        const collection = registry.resolveCollection(mounted.archive, collectionSelector);
        const relations = mounted.archive.getRelationsForCollection(
          collection.manifest.archiveCollectionId
        );
        return jsonTextResult({
          archiveId: mounted.mountId,
          collectionManifest: collection.manifest,
          schema: collection.schema,
          relations,
        });
      } catch (error) {
        return jsonTextResult(
          { error: error instanceof Error ? error.message : String(error) },
          true
        );
      }
    }
  );

  // 4. search_records
  server.registerTool(
    'search_records',
    {
      title: 'レコード検索・絞り込み',
      description:
        '指定コレクションのレコードを全文検索（1〜2文字の日本語も検索可能・スペース区切りAND）、フィールド条件フィルター、ソート、ページングで取得します。',
      inputSchema: {
        archiveId: z.string().optional().describe('対象アーカイブID（1件のみマウント時は省略可）'),
        collection: z.string().describe('コレクション指定（archiveCollectionId / 元ID / 名称）'),
        search: z.string().optional().describe('全文検索キーワード（スペース区切りAND）'),
        filters: z
          .array(
            z.object({
              fieldCode: z
                .string()
                .describe(
                  'フィールドコード（例: status, budget）。"_id" はスキーマに同名フィールドがない場合に主キー（record_id）の別名として扱う'
                ),
              operator: z.enum([
                'eq',
                'neq',
                'contains',
                'gt',
                'gte',
                'lt',
                'lte',
                'is_empty',
                'is_not_empty',
              ]),
              value: z.string().optional().describe('比較値（is_empty / is_not_empty 以外は必須）'),
            })
          )
          .optional(),
        sortField: z
          .string()
          .optional()
          .describe(
            'ソート対象フィールドコード（既定: 主キー順）。"_id" はスキーマに同名フィールドがない場合に主キーの別名として扱う'
          ),
        sortDirection: z.enum(['asc', 'desc']).optional().describe('ソート順（既定: desc）'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_SEARCH_LIMIT)
          .optional()
          .describe(`取得件数上限（既定: 20、最大: ${MAX_SEARCH_LIMIT}）`),
        offset: z.number().int().min(0).optional().describe('ページング開始位置（既定: 0）'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({
      archiveId,
      collection: collectionSelector,
      search,
      filters,
      sortField,
      sortDirection,
      limit,
      offset,
    }) => {
      try {
        if (filters) {
          for (const f of filters) {
            if (
              f.operator !== 'is_empty' &&
              f.operator !== 'is_not_empty' &&
              f.value === undefined
            ) {
              return jsonTextResult(
                {
                  error: `フィルター演算子 "${f.operator}" (fieldCode="${f.fieldCode}") には value が必須です。`,
                },
                true
              );
            }
          }
        }

        const mounted = registry.get(archiveId);
        const collection = registry.resolveCollection(mounted.archive, collectionSelector);
        const fieldTypeMap = buildFieldTypeMap(collection.schema.fields);

        const typedFilters: RecordFieldFilter[] | undefined = filters?.map((f) => ({
          fieldCode: f.fieldCode,
          fieldType: resolveQueryFieldType(fieldTypeMap, f.fieldCode),
          operator: f.operator,
          value: f.value,
        }));

        const effectiveLimit = Math.min(limit ?? 20, MAX_SEARCH_LIMIT);
        const effectiveOffset = offset ?? 0;

        const result = collection.reader.queryRecords({
          search,
          filters: typedFilters,
          sort: sortField
            ? {
                fieldCode: sortField,
                direction: sortDirection ?? 'desc',
                fieldType: resolveQueryFieldType(fieldTypeMap, sortField),
              }
            : undefined,
          limit: effectiveLimit,
          offset: effectiveOffset,
        });

        return jsonTextResult({
          archiveId: mounted.mountId,
          archiveCollectionId: collection.manifest.archiveCollectionId,
          collectionName: collection.manifest.name,
          scopeStatus: collection.manifest.status,
          total: result.total,
          limit: effectiveLimit,
          offset: effectiveOffset,
          warnings: collectWarningsForCollection(mounted.archive, collection),
          records: result.records.map((r) => summarizeRecord(r, collection.schema.fields)),
        });
      } catch (error) {
        return jsonTextResult(
          { error: error instanceof Error ? error.message : String(error) },
          true
        );
      }
    }
  );

  // 5. get_record
  server.registerTool(
    'get_record',
    {
      title: 'レコード詳細・リレーション・添付一覧取得',
      description:
        '指定レコードの全フィールド値、参照・ルックアップ解決結果（サブテーブル内含む・コピー済み原値とマスタ現在値の差分含む）、関連レコード一覧（動的条件の評価不能理由含む）、および添付ファイル一覧を返します。',
      inputSchema: {
        archiveId: z.string().optional().describe('対象アーカイブID（1件のみマウント時は省略可）'),
        collection: z.string().describe('コレクション指定（archiveCollectionId / 元ID / 名称）'),
        recordId: z.string().describe('レコードID（例: "1"）'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ archiveId, collection: collectionSelector, recordId }) => {
      try {
        const mounted = registry.get(archiveId);
        const collection = registry.resolveCollection(mounted.archive, collectionSelector);
        const record = collection.reader.getRecordById(recordId);
        if (!record) {
          return jsonTextResult(
            {
              error: `レコード #${recordId} はコレクション「${collection.manifest.name}」に見つかりません。`,
            },
            true
          );
        }

        const relations = mounted.archive.getRelationsForCollection(
          collection.manifest.archiveCollectionId
        );

        const formatRefRes = (rel: (typeof relations)[number], rowId?: string) => {
          const res = resolveLookupRelation(mounted.archive, rel, record, { subtableRowId: rowId });
          return {
            relationId: rel.id,
            type: rel.type,
            fieldCode: rel.source.fieldCode ?? null,
            ...(rel.source.subtableCode ? { subtableCode: rel.source.subtableCode } : {}),
            ...(rowId !== undefined ? { rowId } : {}),
            copiedKeyValue: res.copiedKeyValue,
            keyValues: res.keyValues,
            status: res.status,
            isInferredByKey: res.isInferredByKey,
            targetIsPartial: res.targetIsPartial,
            targetArchiveCollectionId: res.targetCollection?.manifest.archiveCollectionId ?? null,
            targetCollectionName: res.targetCollection?.manifest.name ?? null,
            targetRecordId: res.targetRecord?.recordId ?? null,
            targetRecordIds: res.targetRecords.map((r) => r.recordId),
            matches: res.matches.map((m) => ({
              archiveCollectionId: m.targetCollection.manifest.archiveCollectionId,
              recordId: m.record.recordId,
            })),
            ambiguousRecordIds: res.ambiguousRecordIds,
            copiedValueDiffers: res.copiedValueDiffers,
            mappingDiffs: res.mappingDiffs,
            reason: res.reason,
          };
        };

        const references: ReturnType<typeof formatRefRes>[] = [];
        for (const rel of relations) {
          if (rel.type !== 'lookup' && rel.type !== 'reference') continue;
          if (!rel.source.subtableCode) {
            references.push(formatRefRes(rel));
          } else {
            const subVal = record.fields[rel.source.subtableCode];
            if (Array.isArray(subVal)) {
              for (let idx = 0; idx < subVal.length; idx++) {
                const row = subVal[idx] as Partial<CanonicalSubtableRow> | undefined;
                const rowId =
                  typeof row?.rowId === 'string' && row.rowId.length > 0
                    ? row.rowId
                    : String(idx + 1);
                references.push(formatRefRes(rel, rowId));
              }
            }
          }
        }

        const relatedRecords = relations
          .filter((r) => r.type === 'relatedRecords')
          .map((rel) => {
            const res = resolveRelatedRecordsRelation(mounted.archive, rel, record);
            const targetFields = res.targetCollection?.schema.fields ?? [];
            return {
              relationId: rel.id,
              fieldCode: rel.source.fieldCode ?? null,
              ...((rel.label ?? rel.name) ? { label: rel.label ?? rel.name } : {}),
              status: res.status,
              targetArchiveCollectionId: res.targetCollection?.manifest.archiveCollectionId ?? null,
              targetCollectionName: res.targetCollection?.manifest.name ?? null,
              filter: rel.filter ?? null,
              sourceFilter: rel.sourceFilter ?? null,
              totalMatched: res.records.length,
              truncated: res.records.length > MAX_RELATED_RECORDS_PER_RELATION,
              reason: res.reason,
              warning: res.warning,
              records: res.records
                .slice(0, MAX_RELATED_RECORDS_PER_RELATION)
                .map((rec) => summarizeRecord(rec, targetFields)),
            };
          });

        const actions = relations
          .filter((r) => r.type === 'action')
          .map((rel) => ({
            relationId: rel.id,
            actionName: rel.label ?? rel.name ?? rel.source.fieldCode ?? rel.id,
            targets: rel.targets.map((t) => ({
              sourceCollectionId: t.sourceCollectionId,
              archiveCollectionId: t.archiveCollectionId,
              status: t.status,
            })),
          }));

        const attachments = collection.reader
          .getAttachmentsForRecord(record.recordId)
          .map((att) => ({
            attachmentId: att.attachmentId,
            ownerKind: att.ownerKind,
            ownerId: att.ownerId,
            fieldCode: att.fieldCode,
            subtableCode: att.subtableCode,
            rowId: att.rowId,
            originalName: att.originalName,
            mimeType: att.mimeType,
            sizeBytes: att.sizeBytes,
            status: att.status,
            sha256: att.sha256,
            ...(att.externalUrl ? { externalUrl: att.externalUrl } : {}),
            readableAsPlainText:
              att.status === 'saved' && isSafePlainTextAttachment(att.originalName, att.mimeType),
          }));

        return jsonTextResult({
          archiveId: mounted.mountId,
          archiveCollectionId: collection.manifest.archiveCollectionId,
          collectionName: collection.manifest.name,
          scopeStatus: collection.manifest.status,
          archivedAt: collection.manifest.finishedAt,
          warnings: collectWarningsForCollection(mounted.archive, collection),
          record: summarizeRecord(record, collection.schema.fields),
          references,
          relatedRecords,
          actions,
          attachments,
          comments: collection.reader.getCommentsForRecord(record.recordId).map((c) => ({
            commentId: c.commentId,
            parentCommentId: c.parentCommentId,
            author: c.authorName ?? c.authorId,
            ...(c.author ? { authorEntity: c.author } : {}),
            ...(c.visibility ? { visibility: c.visibility } : {}),
            ...(c.visibilityDetail ? { visibilityDetail: c.visibilityDetail } : {}),
            createdAt: c.createdAt,
            text: c.body.format === 'html' ? stripHtmlForText(c.body.content) : c.body.content,
          })),
          history: collection.reader.getHistoryForRecord(record.recordId),
        });
      } catch (error) {
        return jsonTextResult(
          { error: error instanceof Error ? error.message : String(error) },
          true
        );
      }
    }
  );

  // 6. read_text_attachment
  server.registerTool(
    'read_text_attachment',
    {
      title: 'プレーンテキスト添付ファイルの安全読取',
      description:
        '指定レコードに添付されたプレーンテキスト（txt / csv / tsv / md / json / log）を SHA-256 検証した上で最大 64 KB（UTF-8 文字境界切り詰め）まで読み取ります。HTML・SVG・バイナリ・改変検出ファイル・10 MB 超ファイルは拒否します。',
      inputSchema: {
        archiveId: z.string().optional().describe('対象アーカイブID（1件のみマウント時は省略可）'),
        collection: z.string().describe('コレクション指定（archiveCollectionId / 元ID / 名称）'),
        recordId: z.string().describe('レコードID'),
        attachmentId: z.string().describe('添付ファイルID（例: att000001）'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ archiveId, collection: collectionSelector, recordId, attachmentId }) => {
      try {
        const mounted = registry.get(archiveId);
        const collection = registry.resolveCollection(mounted.archive, collectionSelector);
        const attachments = collection.reader.getAttachmentsForRecord(recordId);
        const attachment = attachments.find((a) => a.attachmentId === attachmentId);
        if (!attachment) {
          return jsonTextResult(
            {
              error: `添付ファイル "${attachmentId}" はレコード #${recordId} に存在しません。`,
            },
            true
          );
        }

        if (!isSafePlainTextAttachment(attachment.originalName, attachment.mimeType)) {
          return jsonTextResult(
            {
              error: `添付ファイル "${attachment.originalName}" (${attachment.mimeType ?? 'unknown'}) はプレーンテキストではないため MCP からの本文読取対象外です。`,
            },
            true
          );
        }

        const entrySize = attachment.archivePath
          ? (mounted.archive.source.getEntryInfo(attachment.archivePath)?.size ??
            attachment.sizeBytes)
          : attachment.sizeBytes;
        if (entrySize !== null && entrySize > MAX_TEXT_ATTACHMENT_VERIFY_BYTES) {
          return jsonTextResult(
            {
              error: `添付ファイル "${attachment.originalName}" (${entrySize} bytes) は MCP 読取検証上限 (${MAX_TEXT_ATTACHMENT_VERIFY_BYTES} bytes) を超えているため拒否しました。`,
            },
            true
          );
        }

        const loaded = await mounted.archive.readAttachment(
          collection.manifest.archiveCollectionId,
          attachment
        );
        if (!loaded.verified) {
          return jsonTextResult(
            {
              error: `添付ファイル "${attachment.originalName}" の SHA-256 整合性検証に失敗したため読取を拒否しました: ${loaded.mismatchReason}`,
              expectedSha256: loaded.expectedSha256,
              actualSha256: loaded.actualSha256,
            },
            true
          );
        }

        const { text: content, truncated } = decodeSafeUtf8Slice(
          loaded.bytes,
          MAX_TEXT_ATTACHMENT_BYTES
        );

        return jsonTextResult({
          archiveId: mounted.mountId,
          archiveCollectionId: collection.manifest.archiveCollectionId,
          recordId,
          attachmentId: attachment.attachmentId,
          originalName: attachment.originalName,
          mimeType: attachment.mimeType,
          sizeBytes: loaded.bytes.byteLength,
          sha256: loaded.actualSha256,
          verified: true,
          truncated,
          content,
        });
      } catch (error) {
        return jsonTextResult(
          { error: error instanceof Error ? error.message : String(error) },
          true
        );
      }
    }
  );

  // MCP Resources（読み取り専用）
  server.registerResource(
    'archives',
    'herita://archives',
    {
      title: 'マウント済み Herita アーカイブ一覧',
      description: 'マウント中のアーカイブ概要 JSON',
      mimeType: 'application/json',
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(
            registry.list().map((m) => ({
              archiveId: m.mountId,
              label: m.archive.source.label,
              formatVersion: m.archive.manifest.formatVersion,
              status: m.archive.manifest.status,
              startupVerification: m.archive.startupVerification.status,
              collections: m.archive.manifest.collections.map((c) => ({
                archiveCollectionId: c.archiveCollectionId,
                name: c.name,
                exportedRecordCount: c.exportedRecordCount,
              })),
            })),
            null,
            2
          ),
        },
      ],
    })
  );

  server.registerResource(
    'archive-manifest',
    new ResourceTemplate('herita://archive/{archiveId}/manifest', {
      list: async () => ({
        resources: registry.list().map((m) => ({
          uri: `herita://archive/${encodeURIComponent(m.mountId)}/manifest`,
          name: `${m.mountId} manifest.json`,
          mimeType: 'application/json',
        })),
      }),
    }),
    {
      title: 'アーカイブ manifest.json',
      description: '指定アーカイブの manifest.json 全文',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const archiveId = safeDecodeUriComponent(String(variables.archiveId ?? ''));
      const mounted = registry.get(archiveId);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(mounted.archive.manifest, null, 2),
          },
        ],
      };
    }
  );

  server.registerResource(
    'archive-relations',
    new ResourceTemplate('herita://archive/{archiveId}/relations', {
      list: async () => ({
        resources: registry.list().map((m) => ({
          uri: `herita://archive/${encodeURIComponent(m.mountId)}/relations`,
          name: `${m.mountId} relations.json`,
          mimeType: 'application/json',
        })),
      }),
    }),
    {
      title: 'アーカイブ relations.json',
      description: '指定アーカイブの relations.json 全文',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const archiveId = safeDecodeUriComponent(String(variables.archiveId ?? ''));
      const mounted = registry.get(archiveId);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify({ relations: mounted.archive.relations }, null, 2),
          },
        ],
      };
    }
  );

  return server;
};
