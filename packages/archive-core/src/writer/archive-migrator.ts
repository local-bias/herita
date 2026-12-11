import {
  ARCHIVE_FORMAT_VERSION,
  type ArchiveErrorEntry,
  type ArchiveRelation,
  type AttachmentOwnerKind,
  type CanonicalComment,
  type CanonicalFileRef,
  type CanonicalHistoryEntry,
  type CanonicalRecordInput,
  findRelationCollectionIssues,
  findRelationWriteIssues,
  formatArchiveCollectionId,
  isKnownRelationType,
  sanitizeAttachmentFileName,
} from '@herita/archive-format';
import { decodeUtf8 } from '../crypto/checksum.ts';
import {
  type ArchiveFormatVariant,
  ArchiveIntegrityError,
  ArchiveLoadError,
  type ArchiveVerificationReport,
  openArchive,
  verifyArchiveSource,
} from '../reader/archive-reader.ts';
import type { ArchiveSource } from '../source/archive-source.ts';
import {
  collectAttachmentRefsFromRecords,
  type DiscoveredAttachmentRef,
} from '../sqlite/attachment-refs.ts';
import type { StoredAttachment } from '../sqlite/sqlite-reader.ts';
import {
  type ArchiveCollectionArtifactInput,
  type ArchiveCollectionBuildInput,
  type BuiltArchiveBundle,
  buildArchiveBundle,
} from './archive-builder.ts';

export type MigrateArchiveOptions = {
  /**
   * true の場合、元アーカイブに整合性不一致・未登録ファイルがあっても警告を記録して移行を続行する（既定: false）。
   */
  allowTampered?: boolean;
  generator?: { name: string; version: string };
  /** 移行日時（テストの決定性確保用・省略時は現在時刻） */
  migratedAt?: string;
  /**
   * 同一コレクション内の重複添付バイナリを単一ファイルへ共有するか。
   * 省略時は元アーカイブ内で既に同一 `archivePath` が共有されているコレクションで自動的に引き継ぐ。
   */
  deduplicateAttachments?: boolean;
  overrideWasmBinary?: Uint8Array;
};

export type MigrateArchiveResult = {
  bundle: BuiltArchiveBundle;
  sourceFormatVariant: ArchiveFormatVariant;
  sourceVerification: ArchiveVerificationReport;
  /** 旧アーカイブ内部コレクションID → 新アーカイブ内部コレクションID の対応表 */
  collectionIdMap: Record<string, string>;
};

declare const __HERITA_ARCHIVE_CORE_VERSION__: string | undefined;

const DEFAULT_MIGRATOR_GENERATOR = {
  name: 'herita-migrator',
  version:
    typeof __HERITA_ARCHIVE_CORE_VERSION__ === 'string' ? __HERITA_ARCHIVE_CORE_VERSION__ : '1.2.1',
} as const;

const attachmentLookupKey = (parts: {
  recordId: string;
  ownerKind: string;
  ownerId: string | null;
  fieldCode: string | null;
  subtableCode: string | null;
  rowId: string | null;
  sourceFileId: string | null;
}): string =>
  [
    parts.recordId,
    parts.ownerKind,
    parts.ownerId ?? '',
    parts.fieldCode ?? '',
    parts.subtableCode ?? '',
    parts.rowId ?? '',
    parts.sourceFileId ?? '',
  ].join('\0');

const resolveMigrationSourceFileId = (att: StoredAttachment): string | null => {
  if (att.status === 'external' && att.externalUrl !== null) {
    return null;
  }
  return att.sourceFileId ?? att.attachmentId;
};

const toFileRefFromAttachment = (att: StoredAttachment): CanonicalFileRef => ({
  sourceFileId: resolveMigrationSourceFileId(att),
  name: att.originalName,
  mimeType: att.mimeType,
  sizeBytes: att.sizeBytes,
  attachmentId: att.attachmentId,
  ...(att.externalUrl !== null ? { externalUrl: att.externalUrl } : {}),
});

const extractArtifactFileName = (colDir: string, artifactPath: string): string => {
  const artifactsPrefix = `${colDir}/artifacts/`;
  if (artifactPath.startsWith(artifactsPrefix)) {
    return artifactPath.slice(artifactsPrefix.length);
  }
  const idx = artifactPath.lastIndexOf('/');
  return idx >= 0 ? artifactPath.slice(idx + 1) : artifactPath;
};

/**
 * 旧プロトタイプ形式（`apps/` 構造）または既存のアーカイブを読み込み検証したうえで、
 * 現行 v1.0.0 正本仕様のアーカイブ（無圧縮 STORE ZIP＋最新 SQLite 索引＋`checksums.json`）へ移行・再構築する。
 * - 元アーカイブの全エントリ SHA-256 整合性を事前に検証し、`allowTampered !== true` なら破損・改ざん時に停止する
 * - 元レコード（`sourceRaw` 含む）・添付ファイル・レイアウト・ビュー・システム固有成果物・リレーションを可逆的に引き継ぐ
 * - 移行元メタデータ（元 archiveId・元形式種別・元検証状態・移行日時）を `manifest.source.sourceMeta.migratedFrom` に記録する
 * - 呼び出し元が渡した `source` のクローズ責任は呼び出し元が保持する（本関数は `source.close()` を呼ばない）
 */
export const migrateArchive = async (
  source: ArchiveSource,
  options: MigrateArchiveOptions = {}
): Promise<MigrateArchiveResult> => {
  const allowTampered = options.allowTampered ?? false;
  const migratedAt = options.migratedAt ?? new Date().toISOString();

  // 1. 元アーカイブの全エントリ整合性を事前検証
  const sourceVerification = await verifyArchiveSource(source);
  if (!allowTampered && sourceVerification.status !== 'valid') {
    throw new ArchiveIntegrityError(
      `Source archive failed integrity verification (status: ${sourceVerification.status}, mismatches: ${sourceVerification.mismatches.length}, unlisted: ${sourceVerification.unlistedPaths.length}). Pass allowTampered=true to force migration.`,
      sourceVerification
    );
  }

  // 2. 透過リーダーで元アーカイブを開く（旧 apps/ 構造・現行 collections/ 構造の双方に対応）
  const opened = await openArchive(source, {
    throwOnChecksumMismatch: !allowTampered,
    overrideWasmBinary: options.overrideWasmBinary,
  });

  try {
    const collections = opened.getCollections();
    const collectionIdMap: Record<string, string> = {};
    for (let i = 0; i < collections.length; i++) {
      const oldId = collections[i]!.manifest.archiveCollectionId;
      collectionIdMap[oldId] = formatArchiveCollectionId(i);
    }

    const buildCollections: ArchiveCollectionBuildInput[] = [];
    const nonSavedAttachmentKeysByOldCol = new Map<string, Set<string>>();

    for (const col of collections) {
      const oldId = col.manifest.archiveCollectionId;
      const newId = collectionIdMap[oldId]!;
      const colDir = opened.getCollectionDir(oldId);
      const colExtraWarnings: string[] = [];

      // source-schema.json の無加工引き継ぎ（破損時は allowTampered でなければ失敗させ、黙って消失するのを防ぐ）
      let sourceSchema: unknown;
      const sourceSchemaPath = `${colDir}/source-schema.json`;
      if (source.hasEntry(sourceSchemaPath)) {
        try {
          sourceSchema = JSON.parse(decodeUtf8(await source.readBytes(sourceSchemaPath)));
        } catch (error) {
          const msg = `source-schema.json (${sourceSchemaPath}) の解析に失敗しました: ${error instanceof Error ? error.message : String(error)}`;
          if (!allowTampered) {
            throw new ArchiveLoadError(msg);
          }
          colExtraWarnings.push(`${msg}（allowTampered=true のためスキップしました）`);
          sourceSchema = undefined;
        }
      }

      // layout.json / views.json が存在するのに解析に失敗していた場合も黙って消失させない
      const layoutPath = `${colDir}/layout.json`;
      if (source.hasEntry(layoutPath) && col.layout === undefined) {
        const msg = `layout.json (${layoutPath}) が破損またはスキーマ不適合のため引き継げませんでした。`;
        if (!allowTampered) {
          throw new ArchiveLoadError(msg);
        }
        colExtraWarnings.push(`${msg}（allowTampered=true のためスキップしました）`);
      }
      const viewsPath = `${colDir}/views.json`;
      if (source.hasEntry(viewsPath) && col.views === undefined) {
        const msg = `views.json (${viewsPath}) が破損またはスキーマ不適合のため引き継げませんでした。`;
        if (!allowTampered) {
          throw new ArchiveLoadError(msg);
        }
        colExtraWarnings.push(`${msg}（allowTampered=true のためスキップしました）`);
      }

      // layout / views 以外の追加成果物（appSettings / actions 等）の引き継ぎ
      const extraArtifacts: Record<string, ArchiveCollectionArtifactInput> = {};
      const usedArtifactNames = new Set<string>();
      for (const [key, artifactPath] of Object.entries(col.artifacts)) {
        if (key === 'layout' || key === 'views') continue;
        if (!source.hasEntry(artifactPath)) {
          if (allowTampered) {
            colExtraWarnings.push(
              `成果物 "${key}" (${artifactPath}) が元アーカイブに存在しないため移行をスキップしました（allowTampered=true）。`
            );
            continue;
          }
          throw new Error(`Artifact "${key}" (${artifactPath}) is missing from source archive.`);
        }
        let readRes: Awaited<ReturnType<typeof opened.readArtifact>>;
        try {
          readRes = await opened.readArtifact(oldId, key);
        } catch (err) {
          if (allowTampered) {
            colExtraWarnings.push(
              `成果物 "${key}" (${artifactPath}) の読み込みに失敗したため移行をスキップしました（allowTampered=true）: ${err instanceof Error ? err.message : String(err)}`
            );
            continue;
          }
          throw err;
        }
        if (!readRes.verified && !allowTampered) {
          throw new Error(
            `Artifact "${key}" (${artifactPath}) failed verification: ${readRes.mismatchReason ?? 'unknown'}`
          );
        }
        let fileName = extractArtifactFileName(colDir, artifactPath);
        let normalizedKey = sanitizeAttachmentFileName(fileName).toLowerCase();
        if (usedArtifactNames.has(normalizedKey)) {
          fileName = `${key}_${fileName}`;
          normalizedKey = sanitizeAttachmentFileName(fileName).toLowerCase();
          let suffix = 2;
          while (usedArtifactNames.has(normalizedKey)) {
            fileName = `${key}_${suffix}_${extractArtifactFileName(colDir, artifactPath)}`;
            normalizedKey = sanitizeAttachmentFileName(fileName).toLowerCase();
            suffix++;
          }
        }
        usedArtifactNames.add(normalizedKey);
        if (fileName.toLowerCase().endsWith('.json')) {
          try {
            extraArtifacts[key] = { fileName, data: JSON.parse(decodeUtf8(readRes.bytes)) };
            continue;
          } catch {
            // JSON パース不可なら生バイナリとして引き継ぐ
          }
        }
        extraArtifacts[key] = { fileName, data: readRes.bytes };
      }

      // 先に全レコードを取得し、body が null のレコードに属する body 添付を record 添付へ救済できるようにする
      const storedRecords = col.reader.listAllRecords();
      const recordIdsWithBody = new Set(
        storedRecords.filter((rec) => rec.body !== null).map((rec) => rec.recordId)
      );

      // 添付ファイル参照テーブル（attachmentId 優先＋旧形式向けフォールバックキュー）を構築
      const storedAttachments = col.reader.listAttachments();
      const nonSavedKeys = new Set<string>();
      const attachmentsById = new Map<
        string,
        { att: StoredAttachment; effectiveOwnerKind: AttachmentOwnerKind }
      >();
      const consumedAttachmentIds = new Set<string>();
      const attachmentQueues = new Map<string, StoredAttachment[]>();
      const recordLevelAttachments = new Map<string, CanonicalFileRef[]>();
      const bodyLevelAttachments = new Map<string, CanonicalFileRef[]>();
      const commentLevelAttachments = new Map<string, CanonicalFileRef[]>();
      const seenSavedArchivePaths = new Set<string>();
      let hasDeduplicatedAttachments = false;

      for (const att of storedAttachments) {
        if (att.status === 'saved' && att.archivePath !== null) {
          if (seenSavedArchivePaths.has(att.archivePath)) {
            hasDeduplicatedAttachments = true;
          } else {
            seenSavedArchivePaths.add(att.archivePath);
          }
        }
        if (att.status !== 'saved' && att.status !== 'external' && att.sourceFileId) {
          nonSavedKeys.add(`${att.recordId}\0${att.sourceFileId}`);
        }
        const effectiveOwnerKind: AttachmentOwnerKind =
          att.ownerKind === 'body' && !recordIdsWithBody.has(att.recordId)
            ? 'record'
            : att.ownerKind;
        attachmentsById.set(att.attachmentId, { att, effectiveOwnerKind });
        const key = attachmentLookupKey({
          recordId: att.recordId,
          ownerKind: effectiveOwnerKind,
          ownerId: att.ownerId,
          fieldCode: att.fieldCode,
          subtableCode: att.subtableCode,
          rowId: att.rowId,
          sourceFileId: resolveMigrationSourceFileId(att),
        });
        const queue = attachmentQueues.get(key) ?? [];
        queue.push(att);
        attachmentQueues.set(key, queue);

        if (effectiveOwnerKind === 'record') {
          const list = recordLevelAttachments.get(att.recordId) ?? [];
          list.push(toFileRefFromAttachment(att));
          recordLevelAttachments.set(att.recordId, list);
        } else if (effectiveOwnerKind === 'body') {
          const list = bodyLevelAttachments.get(att.recordId) ?? [];
          list.push(toFileRefFromAttachment(att));
          bodyLevelAttachments.set(att.recordId, list);
        } else if (effectiveOwnerKind === 'comment' && att.ownerId) {
          const cKey = `${att.recordId}\0${att.ownerId}`;
          const list = commentLevelAttachments.get(cKey) ?? [];
          list.push(toFileRefFromAttachment(att));
          commentLevelAttachments.set(cKey, list);
        }
      }
      if (col.manifest.includeAttachments && nonSavedKeys.size > 0) {
        nonSavedAttachmentKeysByOldCol.set(oldId, nonSavedKeys);
      }

      const recordIdFieldCodes = col.schema.fields
        .filter((f) => f.type === 'record_id')
        .map((f) => f.code);
      const canonicalRecords: CanonicalRecordInput[] = storedRecords.map((rec) => {
        const nextFields = { ...rec.fields };
        for (const code of recordIdFieldCodes) {
          if (nextFields[code] === undefined) {
            nextFields[code] = rec.recordId;
          }
        }
        const comments: CanonicalComment[] = col.reader
          .getCommentsForRecord(rec.recordId)
          .map((c) => {
            const cAtts = commentLevelAttachments.get(`${rec.recordId}\0${c.commentId}`);
            return {
              commentId: c.commentId,
              parentCommentId: c.parentCommentId,
              author:
                c.author ??
                (c.authorId || c.authorName ? { id: c.authorId ?? '', name: c.authorName } : null),
              createdAt: c.createdAt,
              updatedAt: c.updatedAt,
              body: c.body,
              ...(c.visibility !== null ? { visibility: c.visibility } : {}),
              ...(c.visibilityDetail !== null ? { visibilityDetail: c.visibilityDetail } : {}),
              ...(c.mentions.length > 0 ? { mentions: c.mentions } : {}),
              ...(cAtts && cAtts.length > 0 ? { attachments: cAtts } : {}),
              ...(c.sourceRaw !== undefined ? { sourceRaw: c.sourceRaw } : {}),
            };
          });

        const history: CanonicalHistoryEntry[] = col.reader
          .getHistoryForRecord(rec.recordId)
          .map((h) => ({
            eventId: h.eventId,
            occurredAt: h.occurredAt,
            actor:
              h.actor ??
              (h.actorId || h.actorName ? { id: h.actorId ?? '', name: h.actorName } : null),
            kind: h.kind,
            summary: h.summary,
            ...(h.changes.length > 0 ? { changes: h.changes } : {}),
            ...(h.sourceRaw !== undefined ? { sourceRaw: h.sourceRaw } : {}),
          }));

        const recAtts = recordLevelAttachments.get(rec.recordId);
        const bodyAtts = bodyLevelAttachments.get(rec.recordId);
        const migratedBody =
          rec.body && bodyAtts && bodyAtts.length > 0 && !rec.body.attachments
            ? { ...rec.body, attachments: bodyAtts }
            : rec.body;

        return {
          recordId: rec.recordId,
          revision: rec.revision,
          createdAt: rec.createdAt,
          updatedAt: rec.updatedAt,
          creator:
            rec.creator ??
            (rec.creatorId || rec.creatorName
              ? { id: rec.creatorId ?? '', name: rec.creatorName }
              : null),
          modifier:
            rec.modifier ??
            (rec.modifierId || rec.modifierName
              ? { id: rec.modifierId ?? '', name: rec.modifierName }
              : null),
          fields: nextFields,
          body: migratedBody,
          ...(recAtts && recAtts.length > 0 ? { attachments: recAtts } : {}),
          ...(comments.length > 0 ? { comments } : {}),
          ...(history.length > 0 ? { history } : {}),
          ...(rec.sourceRaw !== undefined ? { sourceRaw: rec.sourceRaw } : {}),
        };
      });

      // 明示的に attachmentId を持つ参照を事前予約し、ID 省略参照が後続の ID 付き添付を先取りしないようにする
      const reservedAttachmentIds = new Set<string>();
      for (const discoveredRef of collectAttachmentRefsFromRecords(
        canonicalRecords,
        col.schema.fields
      )) {
        if (discoveredRef.preassignedAttachmentId) {
          reservedAttachmentIds.add(discoveredRef.preassignedAttachmentId);
        }
      }

      const downloadAttachment = async (ref: DiscoveredAttachmentRef): Promise<Uint8Array> => {
        let att: StoredAttachment | undefined;
        if (ref.preassignedAttachmentId) {
          const entry = attachmentsById.get(ref.preassignedAttachmentId);
          if (!entry) {
            throw new Error(
              `Attachment entry "${ref.preassignedAttachmentId}" not found in source archive (record=${ref.recordId}, file=${ref.originalName})`
            );
          }
          if (consumedAttachmentIds.has(entry.att.attachmentId)) {
            throw new Error(
              `Attachment entry "${entry.att.attachmentId}" was already consumed during migration (record=${ref.recordId}, file=${ref.originalName})`
            );
          }
          if (
            entry.att.recordId !== ref.recordId ||
            entry.effectiveOwnerKind !== ref.ownerKind ||
            (entry.att.ownerId ?? null) !== (ref.ownerId ?? null) ||
            (entry.att.fieldCode ?? null) !== (ref.fieldCode ?? null) ||
            (entry.att.subtableCode ?? null) !== (ref.subtableCode ?? null) ||
            (entry.att.rowId ?? null) !== (ref.rowId ?? null)
          ) {
            throw new Error(
              `Attachment entry "${entry.att.attachmentId}" ownership mismatch in source archive (record=${ref.recordId}, file=${ref.originalName})`
            );
          }
          consumedAttachmentIds.add(entry.att.attachmentId);
          att = entry.att;
        } else {
          const key = attachmentLookupKey({
            recordId: ref.recordId,
            ownerKind: ref.ownerKind,
            ownerId: ref.ownerId,
            fieldCode: ref.fieldCode,
            subtableCode: ref.subtableCode,
            rowId: ref.rowId,
            sourceFileId: ref.sourceFileId,
          });
          const queue = attachmentQueues.get(key);
          while (queue && queue.length > 0) {
            const candidate = queue.shift()!;
            if (
              !consumedAttachmentIds.has(candidate.attachmentId) &&
              !reservedAttachmentIds.has(candidate.attachmentId)
            ) {
              consumedAttachmentIds.add(candidate.attachmentId);
              att = candidate;
              break;
            }
          }
        }
        if (!att) {
          throw new Error(
            `Attachment entry not found in source archive (record=${ref.recordId}, file=${ref.originalName})`
          );
        }
        if (att.status !== 'saved') {
          throw new Error(
            att.errorMessage ?? `Original attachment was not saved (status: ${att.status})`
          );
        }
        const readRes = await opened.readAttachment(oldId, att);
        if (!readRes.verified && !allowTampered) {
          throw new Error(
            `Attachment "${att.originalName}" failed checksum verification: ${readRes.mismatchReason ?? 'unknown'}`
          );
        }
        return readRes.bytes;
      };

      const normalizedSchema = {
        ...col.schema,
        formatVersion: ARCHIVE_FORMAT_VERSION,
        archiveCollectionId: newId,
      };
      const layout = col.layout
        ? {
            ...col.layout,
            formatVersion: ARCHIVE_FORMAT_VERSION,
            archiveCollectionId: newId,
          }
        : undefined;
      const views = col.views
        ? {
            ...col.views,
            formatVersion: ARCHIVE_FORMAT_VERSION,
            archiveCollectionId: newId,
          }
        : undefined;

      buildCollections.push({
        archiveCollectionId: newId,
        ...(col.manifest.sourceSystem ? { sourceSystem: col.manifest.sourceSystem } : {}),
        ...(col.manifest.sourceSystemId ? { sourceSystemId: col.manifest.sourceSystemId } : {}),
        sourceCollectionId: col.manifest.sourceCollectionId,
        namespace: col.manifest.namespace,
        name: col.manifest.name,
        isRoot: col.manifest.isRoot,
        accessScope: col.manifest.accessScope,
        sourceQuery: col.manifest.sourceQuery,
        includeAttachments: col.manifest.includeAttachments,
        deduplicateAttachments: options.deduplicateAttachments ?? hasDeduplicatedAttachments,
        schemaRevision: col.manifest.schemaRevision,
        expectedRecordCount: col.manifest.expectedRecordCount,
        normalizedSchema,
        ...(sourceSchema !== undefined ? { sourceSchema } : {}),
        ...(layout !== undefined ? { layout } : {}),
        ...(views !== undefined ? { views } : {}),
        ...(Object.keys(extraArtifacts).length > 0 ? { artifacts: extraArtifacts } : {}),
        warnings: [...col.manifest.warnings, ...colExtraWarnings],
        minimumStatus: col.manifest.status,
        startedAt: col.manifest.startedAt,
        finishedAt: col.manifest.finishedAt,
        ...(col.manifest.sourceMeta ? { sourceMeta: col.manifest.sourceMeta } : {}),
        records: canonicalRecords,
        downloadAttachment,
      });
    }

    const newCollectionIdSet = new Set(Object.values(collectionIdMap));
    const migrationWarnings: string[] = [];
    const droppedInvalidRelations: Array<{ relation: ArchiveRelation; issues: string[] }> = [];
    const remappedRelations: ArchiveRelation[] = [];

    for (const rel of opened.relations) {
      const mappedSourceId =
        collectionIdMap[rel.source.archiveCollectionId] ?? rel.source.archiveCollectionId;
      const mappedTargets = rel.targets.map((target) => {
        if (target.status !== 'included') {
          return { ...target, archiveCollectionId: null };
        }
        const mappedTargetId =
          target.archiveCollectionId !== null
            ? (collectionIdMap[target.archiveCollectionId] ?? null)
            : null;
        if (mappedTargetId && newCollectionIdSet.has(mappedTargetId)) {
          return { ...target, archiveCollectionId: mappedTargetId };
        }
        migrationWarnings.push(
          `リレーション "${rel.id}" の参照先コレクション (${target.archiveCollectionId ?? target.sourceCollectionId}) が収録外のため status を "not_included" に補正しました。`
        );
        return { ...target, status: 'not_included' as const, archiveCollectionId: null };
      });

      const candidate: ArchiveRelation = {
        ...rel,
        source: {
          ...rel.source,
          archiveCollectionId: mappedSourceId,
        },
        targets: mappedTargets,
      };

      const issues: string[] = [];
      if (!isKnownRelationType(candidate.type)) {
        issues.push(`Relation "${candidate.id}" has unknown type "${candidate.type}".`);
      } else {
        issues.push(...findRelationWriteIssues(candidate));
        issues.push(...findRelationCollectionIssues(candidate, newCollectionIdSet));
      }

      if (issues.length > 0) {
        droppedInvalidRelations.push({ relation: candidate, issues });
        migrationWarnings.push(
          `リレーション "${candidate.id}" は移行時に必要条件を満たさないため relations.json から除外しました（詳細は sourceMeta.migratedFrom.droppedInvalidRelations を参照）: ${issues.join(' ')}`
        );
      } else {
        remappedRelations.push(candidate);
      }
    }

    const preservedErrors: ArchiveErrorEntry[] = [];
    for (const err of opened.manifest.errors) {
      // 添付再取得を行うコレクションで、downloadAttachment が同一エラーを再記録する対象は重複を避ける
      if (
        err.scope === 'attachment' &&
        err.archiveCollectionId &&
        err.recordId &&
        err.sourceFileId
      ) {
        const nonSavedKeys = nonSavedAttachmentKeysByOldCol.get(err.archiveCollectionId);
        if (nonSavedKeys?.has(`${err.recordId}\0${err.sourceFileId}`)) {
          continue;
        }
      }
      const remappedColId = err.archiveCollectionId
        ? (collectionIdMap[err.archiveCollectionId] ?? err.archiveCollectionId)
        : undefined;
      preservedErrors.push({
        ...err,
        ...(remappedColId !== undefined ? { archiveCollectionId: remappedColId } : {}),
      });
    }

    const rootArchiveCollectionId = opened.manifest.rootArchiveCollectionId
      ? (collectionIdMap[opened.manifest.rootArchiveCollectionId] ?? null)
      : null;

    const collectionWarningSet = new Set<string>();
    for (const col of collections) {
      for (const w of col.manifest.warnings) {
        collectionWarningSet.add(w);
        collectionWarningSet.add(
          `[${col.manifest.name} (ID:${col.manifest.sourceCollectionId})] ${w}`
        );
      }
    }
    const globalWarnings: string[] = opened.manifest.warnings.filter(
      (w) => !collectionWarningSet.has(w)
    );
    globalWarnings.push(...migrationWarnings);
    if (sourceVerification.status !== 'valid') {
      globalWarnings.push(
        `元アーカイブの検証状態が "${sourceVerification.status}" の状態で強制移行されました（allowTampered=true）。`
      );
    }

    const bundle = await buildArchiveBundle({
      archiveId: opened.manifest.archiveId,
      generator: options.generator ?? DEFAULT_MIGRATOR_GENERATOR,
      createdAt: opened.manifest.createdAt,
      startedAt: opened.manifest.startedAt,
      finishedAt: opened.manifest.finishedAt,
      timezone: opened.manifest.timezone,
      ...(opened.manifest.locale ? { locale: opened.manifest.locale } : {}),
      source: {
        ...opened.manifest.source,
        sourceMeta: {
          ...(opened.manifest.source.sourceMeta ?? {}),
          migratedFrom: {
            formatVariant: opened.formatVariant,
            formatVersion: opened.manifest.formatVersion,
            originalArchiveId: opened.manifest.archiveId,
            originalGenerator: opened.manifest.generator,
            sourceVerificationStatus: sourceVerification.status,
            migratedAt,
            collectionIdMap,
            ...(droppedInvalidRelations.length > 0 ? { droppedInvalidRelations } : {}),
          },
        },
      },
      rootArchiveCollectionId,
      collections: buildCollections,
      relations: remappedRelations,
      excludedCollections: opened.manifest.excludedCollections,
      globalWarnings,
      knownLimitations: opened.manifest.knownLimitations,
      initialErrors: preservedErrors,
      minimumStatus: opened.manifest.status,
      overrideWasmBinary: options.overrideWasmBinary,
    });

    return {
      bundle,
      sourceFormatVariant: opened.formatVariant,
      sourceVerification,
      collectionIdMap,
    };
  } finally {
    await opened.closeAsync({ keepSourceOpen: true });
  }
};
