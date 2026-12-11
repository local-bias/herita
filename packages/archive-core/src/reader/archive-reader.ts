import {
  ARCHIVE_FORMAT_ID,
  ARCHIVE_ROOT_FILES,
  type ArchiveChecksumEntry,
  type ArchiveChecksumsFile,
  ArchiveChecksumsFileSchema,
  type ArchiveCollectionManifestEntry,
  type ArchiveManifest,
  ArchiveManifestSchema,
  type ArchiveRelation,
  ArchiveRelationsFileSchema,
  assertCompatibleFormatVersion,
  assertNoCaseInsensitivePathCollision,
  assertSafeArchivePath,
  assertSafeArchiveSegment,
  getArchiveCollectionDir,
  getArchiveCollectionFilePaths,
  isLegacyCollectionsArchive,
  isReservedSignaturePath,
  LegacyCollectionsManifestSchema,
  LegacyManifestSchema,
  MAX_SIGNATURE_FILE_BYTES,
  MAX_SIGNATURE_FILES,
  type NormalizedCollectionSchemaFile,
  NormalizedCollectionSchemaFileSchema,
  type NormalizedLayoutFile,
  NormalizedLayoutFileSchema,
  type NormalizedViewsFile,
  NormalizedViewsFileSchema,
} from '@herita/archive-format';
import { decodeUtf8, sha256Hex } from '../crypto/checksum.ts';
import type { ArchiveSource } from '../source/archive-source.ts';
import { CollectionSqliteReader, type StoredAttachment } from '../sqlite/sqlite-reader.ts';
import { loadLegacyCollectionsArchive } from './legacy-v1-collections-loader.ts';
import {
  getLegacyAppDir,
  isLegacyAppsManifest,
  loadLegacyAppsArchive,
} from './legacy-v1-loader.ts';

export type ArchiveFormatVariant = 'v1' | 'legacy-v1-apps' | 'legacy-v1-collections';

export class ArchiveLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveLoadError';
  }
}

export class ArchiveIntegrityError extends Error {
  readonly report: ArchiveVerificationReport;

  constructor(message: string, report: ArchiveVerificationReport) {
    super(message);
    this.name = 'ArchiveIntegrityError';
    this.report = report;
  }
}

export type ChecksumMismatch = {
  path: string;
  reason: 'sha256_mismatch' | 'size_mismatch' | 'missing_file' | 'unreadable';
  expectedSha256?: string;
  actualSha256?: string;
  expectedBytes?: number;
  actualBytes?: number;
  errorMessage?: string;
};

/** `checksums.entries` をプロトタイプチェーンを参照せず安全に引く。 */
const getChecksumEntry = (
  checksums: ArchiveChecksumsFile,
  path: string
): ArchiveChecksumEntry | undefined =>
  Object.hasOwn(checksums.entries, path) ? checksums.entries[path] : undefined;

export type ArchiveVerificationStatus = 'valid' | 'tampered' | 'incomplete';

export type ArchiveVerificationReport = {
  scope: 'startup' | 'full';
  status: ArchiveVerificationStatus;
  verifiedCount: number;
  totalTrackedCount: number;
  mismatches: ChecksumMismatch[];
  unlistedPaths: string[];
  /** `signatures/checksums.json.<ext>` 規約に一致する外部署名・タイムスタンプ証跡パス一覧 */
  signaturePaths: string[];
};

const collectRequiredPathsFromManifest = (manifest: {
  collections: ReadonlyArray<{ archiveCollectionId: string; artifacts: Record<string, string> }>;
}): string[] => {
  const required: string[] = [ARCHIVE_ROOT_FILES.manifest, ARCHIVE_ROOT_FILES.relations];
  const seenCollectionIds = new Set<string>();
  for (const col of manifest.collections) {
    assertSafeArchiveSegment(col.archiveCollectionId);
    if (seenCollectionIds.has(col.archiveCollectionId)) {
      throw new ArchiveLoadError(
        `Duplicate archiveCollectionId in manifest.json: ${col.archiveCollectionId}`
      );
    }
    seenCollectionIds.add(col.archiveCollectionId);
    const paths = getArchiveCollectionFilePaths(col.archiveCollectionId);
    required.push(assertSafeArchivePath(paths.schema));
    required.push(assertSafeArchivePath(paths.recordsSqlite));
    const colDirPrefix = `${getArchiveCollectionDir(col.archiveCollectionId)}/`;
    for (const artifactPath of Object.values(col.artifacts)) {
      const safeArtPath = assertSafeArchivePath(artifactPath);
      if (!safeArtPath.startsWith(colDirPrefix)) {
        throw new ArchiveLoadError(
          `Artifact path "${safeArtPath}" is outside collection directory "${colDirPrefix}".`
        );
      }
      required.push(safeArtPath);
    }
  }
  return required;
};

const collectRequiredPathsFromRawManifest = (rawManifest: unknown): string[] => {
  if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) {
    throw new ArchiveLoadError('manifest.json must be a JSON object.');
  }
  const rawObj = rawManifest as Record<string, unknown>;
  if (typeof rawObj.formatVersion !== 'string') {
    throw new ArchiveLoadError('manifest.json is missing formatVersion.');
  }
  assertCompatibleFormatVersion(rawObj.formatVersion);

  if (isLegacyAppsManifest(rawObj)) {
    const legacy = LegacyManifestSchema.parse(rawObj);
    const required: string[] = [ARCHIVE_ROOT_FILES.manifest, ARCHIVE_ROOT_FILES.relations];
    const seenAppIds = new Set<string>();
    for (const app of legacy.apps) {
      assertSafeArchiveSegment(app.archiveAppId);
      if (seenAppIds.has(app.archiveAppId)) {
        throw new ArchiveLoadError(`Duplicate archiveAppId in manifest.json: ${app.archiveAppId}`);
      }
      seenAppIds.add(app.archiveAppId);
      const dir = getLegacyAppDir(app.archiveAppId);
      required.push(assertSafeArchivePath(`${dir}/schema.json`));
      required.push(assertSafeArchivePath(`${dir}/records.sqlite`));
      if (app.includedArtifacts?.layout === true) {
        required.push(assertSafeArchivePath(`${dir}/layout.json`));
      }
      if (app.includedArtifacts?.views === true) {
        required.push(assertSafeArchivePath(`${dir}/views.json`));
      }
      if (app.includedArtifacts?.appSettings === true) {
        required.push(assertSafeArchivePath(`${dir}/app-settings.json`));
      }
      if (app.includedArtifacts?.actions === true) {
        required.push(assertSafeArchivePath(`${dir}/actions.json`));
      }
    }
    return required;
  }

  const parsedStrict = ArchiveManifestSchema.safeParse(rawObj);
  if (parsedStrict.success) {
    return collectRequiredPathsFromManifest(parsedStrict.data);
  }
  if (rawObj.format !== ARCHIVE_FORMAT_ID) {
    const parsedLegacyCols = LegacyCollectionsManifestSchema.safeParse(rawObj);
    if (parsedLegacyCols.success) {
      return collectRequiredPathsFromManifest(parsedLegacyCols.data);
    }
  }
  // 元のバリデーションエラーをそのまま送出する
  ArchiveManifestSchema.parse(rawObj);
  return [ARCHIVE_ROOT_FILES.manifest, ARCHIVE_ROOT_FILES.relations];
};

const appendMissingRequiredPaths = (
  source: ArchiveSource,
  requiredPaths: readonly string[],
  mismatches: ChecksumMismatch[]
): void => {
  const existingMismatchPaths = new Set(mismatches.map((m) => m.path));
  for (const path of requiredPaths) {
    if (!source.hasEntry(path) && !existingMismatchPaths.has(path)) {
      mismatches.push({ path, reason: 'missing_file' });
      existingMismatchPaths.add(path);
    }
  }
};

const classifyUntrackedPaths = (
  source: ArchiveSource,
  checksums: ArchiveChecksumsFile
): { unlistedPaths: string[]; signaturePaths: string[] } => {
  const unlistedPaths: string[] = [];
  const signaturePaths: string[] = [];
  for (const p of source.listPaths()) {
    if (p === ARCHIVE_ROOT_FILES.checksums || getChecksumEntry(checksums, p)) continue;
    const entryInfo = source.getEntryInfo(p);
    if (
      isReservedSignaturePath(p) &&
      signaturePaths.length < MAX_SIGNATURE_FILES &&
      entryInfo !== null &&
      entryInfo.size >= 0 &&
      entryInfo.size <= MAX_SIGNATURE_FILE_BYTES
    ) {
      signaturePaths.push(p);
    } else {
      unlistedPaths.push(p);
    }
  }
  return { unlistedPaths, signaturePaths };
};

export type LoadedArchiveCollection = {
  manifest: ArchiveCollectionManifestEntry;
  schema: NormalizedCollectionSchemaFile;
  reader: CollectionSqliteReader;
  layout?: NormalizedLayoutFile;
  views?: NormalizedViewsFile;
  artifacts: Record<string, string>;
};

export type ReadAttachmentResult = {
  attachment: StoredAttachment;
  bytes: Uint8Array;
  verified: boolean;
  actualSha256: string;
  expectedSha256: string | null;
  mismatchReason: string | null;
};

export type ReadArtifactResult = {
  key: string;
  archivePath: string;
  bytes: Uint8Array;
  verified: boolean;
  actualSha256: string;
  expectedSha256: string | null;
  mismatchReason: string | null;
};

export type OpenArchiveOptions = {
  /** true の場合、起動時チェックサム不一致で例外を投げる */
  throwOnChecksumMismatch?: boolean;
  overrideWasmBinary?: Uint8Array;
};

const readJsonEntry = async (
  source: ArchiveSource,
  path: string
): Promise<{ rawBytes: Uint8Array; data: unknown }> => {
  if (!source.hasEntry(path)) {
    throw new ArchiveLoadError(`Required archive file is missing: ${path}`);
  }
  const rawBytes = await source.readBytes(path);
  try {
    const text = decodeUtf8(rawBytes);
    return { rawBytes, data: JSON.parse(text) };
  } catch (error) {
    throw new ArchiveLoadError(
      `Failed to parse JSON "${path}": ${error instanceof Error ? error.message : String(error)}`
    );
  }
};

const readAndVerifyOptionalParsedJson = async <T>(
  source: ArchiveSource,
  path: string,
  checksums: ArchiveChecksumsFile,
  mismatches: ChecksumMismatch[],
  warnings: string[],
  checkBytes: (path: string, bytes: Uint8Array) => Promise<void>,
  parser: { safeParse: (input: unknown) => { success: true; data: T } | { success: false } }
): Promise<T | undefined> => {
  if (!source.hasEntry(path)) {
    const expected = getChecksumEntry(checksums, path);
    if (expected) {
      mismatches.push({
        path,
        reason: 'missing_file',
        expectedSha256: expected.sha256,
        expectedBytes: expected.bytes,
      });
    }
    return undefined;
  }
  const rawBytes = await source.readBytes(path);
  await checkBytes(path, rawBytes);
  try {
    const parsedJson: unknown = JSON.parse(decodeUtf8(rawBytes));
    const result = parser.safeParse(parsedJson);
    if (!result.success) {
      warnings.push(`Optional file "${path}" failed schema validation and was ignored.`);
      return undefined;
    }
    return result.data;
  } catch (error) {
    warnings.push(
      `Optional file "${path}" could not be parsed as JSON and was ignored: ${error instanceof Error ? error.message : String(error)}`
    );
    return undefined;
  }
};

const verifyBytesAgainstChecksums = async (
  checksums: ArchiveChecksumsFile,
  path: string,
  bytes: Uint8Array
): Promise<ChecksumMismatch | null> => {
  const expected = getChecksumEntry(checksums, path);
  if (!expected) {
    return null;
  }
  if (bytes.byteLength !== expected.bytes) {
    return {
      path,
      reason: 'size_mismatch',
      expectedBytes: expected.bytes,
      actualBytes: bytes.byteLength,
      expectedSha256: expected.sha256,
    };
  }
  const actualSha256 = await sha256Hex(bytes);
  if (actualSha256 !== expected.sha256) {
    return {
      path,
      reason: 'sha256_mismatch',
      expectedSha256: expected.sha256,
      actualSha256,
      expectedBytes: expected.bytes,
      actualBytes: bytes.byteLength,
    };
  }
  return null;
};

/**
 * 読み込んだ Herita アーカイブのハンドル。
 * コレクションごとの SQLite リーダー・メタデータ・添付/成果物オンデマンド検証・全件整合性チェックを提供する。
 */
export class OpenedArchive {
  readonly source: ArchiveSource;
  readonly formatVariant: ArchiveFormatVariant;
  readonly manifest: ArchiveManifest;
  readonly relations: readonly ArchiveRelation[];
  readonly checksums: ArchiveChecksumsFile;
  readonly startupVerification: ArchiveVerificationReport;
  /** 読み込み時に発生した非致命的警告（壊れた任意ファイル layout.json / views.json / source-schema.json 等） */
  readonly warnings: readonly string[];
  readonly #collections = new Map<string, LoadedArchiveCollection>();
  readonly #collectionOrder: string[];
  readonly #requiredPaths: readonly string[];
  #closed = false;

  private constructor(params: {
    source: ArchiveSource;
    formatVariant: ArchiveFormatVariant;
    manifest: ArchiveManifest;
    relations: readonly ArchiveRelation[];
    checksums: ArchiveChecksumsFile;
    startupVerification: ArchiveVerificationReport;
    warnings: readonly string[];
    collections: LoadedArchiveCollection[];
    requiredPaths: readonly string[];
  }) {
    this.source = params.source;
    this.formatVariant = params.formatVariant;
    this.manifest = params.manifest;
    this.relations = params.relations;
    this.checksums = params.checksums;
    this.startupVerification = params.startupVerification;
    this.warnings = params.warnings;
    this.#collectionOrder = params.collections.map((c) => c.manifest.archiveCollectionId);
    this.#requiredPaths = params.requiredPaths;
    for (const col of params.collections) {
      this.#collections.set(col.manifest.archiveCollectionId, col);
    }
  }

  static async open(
    source: ArchiveSource,
    options: OpenArchiveOptions = {}
  ): Promise<OpenedArchive> {
    // 0. 大文字・小文字衝突を含めた全パスの安全性を事前検証
    assertNoCaseInsensitivePathCollision(source.listPaths());

    // 1. manifest.json のバージョンチェックを最優先で実行（未知メジャーバージョンを安全に拒否）
    const manifestEntry = await readJsonEntry(source, ARCHIVE_ROOT_FILES.manifest);
    const rawManifestObj = manifestEntry.data as Record<string, unknown> | null;
    if (!rawManifestObj || typeof rawManifestObj !== 'object') {
      throw new ArchiveLoadError('manifest.json must be a JSON object.');
    }
    if (typeof rawManifestObj.formatVersion !== 'string') {
      throw new ArchiveLoadError('manifest.json is missing formatVersion.');
    }
    assertCompatibleFormatVersion(rawManifestObj.formatVersion);

    // 2. relations.json & checksums.json を読み込み、形式種別（正本 v1 / 旧 apps/ / 中間 collections/）を判別
    const relationsEntry = await readJsonEntry(source, ARCHIVE_ROOT_FILES.relations);
    const checksumsEntry = await readJsonEntry(source, ARCHIVE_ROOT_FILES.checksums);
    const checksums = ArchiveChecksumsFileSchema.parse(checksumsEntry.data);

    const isLegacyApps = isLegacyAppsManifest(rawManifestObj);
    const isLegacyCollections =
      !isLegacyApps && isLegacyCollectionsArchive(rawManifestObj, relationsEntry.data);
    const formatVariant: ArchiveFormatVariant = isLegacyApps
      ? 'legacy-v1-apps'
      : isLegacyCollections
        ? 'legacy-v1-collections'
        : 'v1';

    const mismatches: ChecksumMismatch[] = [];
    const loadWarnings: string[] = [];
    let verifiedCount = 0;
    const verifiedPaths = new Set<string>();

    const checkBytes = async (path: string, bytes: Uint8Array) => {
      if (!getChecksumEntry(checksums, path) || verifiedPaths.has(path)) return;
      verifiedPaths.add(path);
      const mismatch = await verifyBytesAgainstChecksums(checksums, path, bytes);
      if (mismatch) {
        mismatches.push(mismatch);
      } else {
        verifiedCount++;
      }
    };

    await checkBytes(ARCHIVE_ROOT_FILES.manifest, manifestEntry.rawBytes);
    await checkBytes(ARCHIVE_ROOT_FILES.relations, relationsEntry.rawBytes);

    if (source.hasEntry(ARCHIVE_ROOT_FILES.readme)) {
      const readmeBytes = await source.readBytes(ARCHIVE_ROOT_FILES.readme);
      await checkBytes(ARCHIVE_ROOT_FILES.readme, readmeBytes);
    } else if (getChecksumEntry(checksums, ARCHIVE_ROOT_FILES.readme)) {
      const expected = getChecksumEntry(checksums, ARCHIVE_ROOT_FILES.readme);
      mismatches.push({
        path: ARCHIVE_ROOT_FILES.readme,
        reason: 'missing_file',
        expectedSha256: expected?.sha256,
        expectedBytes: expected?.bytes,
      });
    }

    let manifest: ArchiveManifest;
    let relations: ArchiveRelation[];
    let loadedCollections: LoadedArchiveCollection[];

    if (isLegacyApps) {
      const legacy = await loadLegacyAppsArchive({
        source,
        rawManifest: manifestEntry.data,
        rawRelations: relationsEntry.data,
        checksums,
        mismatches,
        warnings: loadWarnings,
        checkBytes,
        options,
        createLoadError: (msg) => new ArchiveLoadError(msg),
      });
      manifest = legacy.manifest;
      relations = legacy.relations;
      loadedCollections = legacy.collections;
    } else if (isLegacyCollections) {
      const legacy = await loadLegacyCollectionsArchive({
        source,
        rawManifest: manifestEntry.data,
        rawRelations: relationsEntry.data,
        checksums,
        mismatches,
        warnings: loadWarnings,
        checkBytes,
        options,
        createLoadError: (msg) => new ArchiveLoadError(msg),
      });
      manifest = legacy.manifest;
      relations = legacy.relations;
      loadedCollections = legacy.collections;
    } else {
      manifest = ArchiveManifestSchema.parse(manifestEntry.data);
      const relationsFile = ArchiveRelationsFileSchema.parse(relationsEntry.data);
      relations = relationsFile.relations;

      // 3. 各コレクションの schema.json / source-schema.json / layout.json / views.json / artifacts / records.sqlite を読み込み・検証
      loadedCollections = [];
      const seenCollectionIds = new Set<string>();
      try {
        for (const colManifest of manifest.collections) {
          assertSafeArchiveSegment(colManifest.archiveCollectionId);
          if (seenCollectionIds.has(colManifest.archiveCollectionId)) {
            throw new ArchiveLoadError(
              `Duplicate archiveCollectionId in manifest.json: ${colManifest.archiveCollectionId}`
            );
          }
          seenCollectionIds.add(colManifest.archiveCollectionId);

          const paths = getArchiveCollectionFilePaths(colManifest.archiveCollectionId);
          assertSafeArchivePath(paths.schema);
          assertSafeArchivePath(paths.recordsSqlite);

          const schemaEntry = await readJsonEntry(source, paths.schema);
          await checkBytes(paths.schema, schemaEntry.rawBytes);
          const schema = NormalizedCollectionSchemaFileSchema.parse(schemaEntry.data);

          if (source.hasEntry(paths.sourceSchema)) {
            const sourceSchemaBytes = await source.readBytes(paths.sourceSchema);
            await checkBytes(paths.sourceSchema, sourceSchemaBytes);
            try {
              JSON.parse(decodeUtf8(sourceSchemaBytes));
            } catch (error) {
              loadWarnings.push(
                `Optional file "${paths.sourceSchema}" could not be parsed as JSON: ${error instanceof Error ? error.message : String(error)}`
              );
            }
          } else if (getChecksumEntry(checksums, paths.sourceSchema)) {
            const expected = getChecksumEntry(checksums, paths.sourceSchema);
            mismatches.push({
              path: paths.sourceSchema,
              reason: 'missing_file',
              expectedSha256: expected?.sha256,
              expectedBytes: expected?.bytes,
            });
          }

          const layout = await readAndVerifyOptionalParsedJson(
            source,
            paths.layout,
            checksums,
            mismatches,
            loadWarnings,
            checkBytes,
            NormalizedLayoutFileSchema
          );
          const views = await readAndVerifyOptionalParsedJson(
            source,
            paths.views,
            checksums,
            mismatches,
            loadWarnings,
            checkBytes,
            NormalizedViewsFileSchema
          );

          // manifest に宣言された追加成果物（artifacts/ 配下）のパス検証とチェックサム検証を SQLite 展開前に実施
          const colDirPrefix = `${getArchiveCollectionDir(colManifest.archiveCollectionId)}/`;
          for (const artifactPath of Object.values(colManifest.artifacts)) {
            const safeArtPath = assertSafeArchivePath(artifactPath);
            if (!safeArtPath.startsWith(colDirPrefix)) {
              throw new ArchiveLoadError(
                `Artifact path "${safeArtPath}" is outside collection directory "${colDirPrefix}".`
              );
            }
            if (safeArtPath === paths.layout || safeArtPath === paths.views) continue;
            if (source.hasEntry(safeArtPath)) {
              const artBytes = await source.readBytes(safeArtPath);
              await checkBytes(safeArtPath, artBytes);
            } else {
              const expected = getChecksumEntry(checksums, safeArtPath);
              mismatches.push({
                path: safeArtPath,
                reason: 'missing_file',
                ...(expected
                  ? { expectedSha256: expected.sha256, expectedBytes: expected.bytes }
                  : {}),
              });
            }
          }

          if (!source.hasEntry(paths.recordsSqlite)) {
            throw new ArchiveLoadError(
              `Missing SQLite database for collection ${colManifest.archiveCollectionId}`
            );
          }
          const sqliteBytes = await source.readBytes(paths.recordsSqlite);
          await checkBytes(paths.recordsSqlite, sqliteBytes);

          const reader = await CollectionSqliteReader.open(sqliteBytes, {
            overrideWasmBinary: options.overrideWasmBinary,
          });

          loadedCollections.push({
            manifest: colManifest,
            schema,
            reader,
            ...(layout !== undefined ? { layout } : {}),
            ...(views !== undefined ? { views } : {}),
            artifacts: { ...colManifest.artifacts },
          });
        }
      } catch (error) {
        for (const col of loadedCollections) {
          col.reader.close();
        }
        throw error;
      }
    }

    // manifest 記載の必須ファイル（旧 apps/ の includedArtifacts や layout / views / artifacts を含む）の欠落を確認
    const requiredPaths = collectRequiredPathsFromRawManifest(manifestEntry.data);
    appendMissingRequiredPaths(source, requiredPaths, mismatches);

    // 未登録ファイル検出（checksums.json 自体と規約内 signatures/checksums.json.<ext> は対象外）
    const { unlistedPaths, signaturePaths } = classifyUntrackedPaths(source, checksums);

    const totalTrackedCount = Object.keys(checksums.entries).length;
    const status: ArchiveVerificationStatus =
      mismatches.length > 0 ? 'tampered' : unlistedPaths.length > 0 ? 'incomplete' : 'valid';

    const startupVerification: ArchiveVerificationReport = {
      scope: 'startup',
      status,
      verifiedCount,
      totalTrackedCount,
      mismatches,
      unlistedPaths,
      signaturePaths,
    };

    if (options.throwOnChecksumMismatch && mismatches.length > 0) {
      for (const col of loadedCollections) {
        col.reader.close();
      }
      throw new ArchiveIntegrityError(
        `Archive checksum verification failed (${mismatches.length} mismatch(es)).`,
        startupVerification
      );
    }

    return new OpenedArchive({
      source,
      formatVariant,
      manifest,
      relations,
      checksums,
      startupVerification,
      warnings: loadWarnings,
      collections: loadedCollections,
      requiredPaths,
    });
  }

  getCollections(): LoadedArchiveCollection[] {
    return this.#collectionOrder
      .map((id) => this.#collections.get(id))
      .filter((col): col is LoadedArchiveCollection => col !== undefined);
  }

  getCollection(archiveCollectionId: string): LoadedArchiveCollection | undefined {
    return this.#collections.get(archiveCollectionId);
  }

  getRootCollection(): LoadedArchiveCollection | undefined {
    if (this.manifest.rootArchiveCollectionId) {
      const root = this.#collections.get(this.manifest.rootArchiveCollectionId);
      if (root) return root;
    }
    return this.getCollections()[0];
  }

  getCollectionDir(archiveCollectionId: string): string {
    return this.formatVariant === 'legacy-v1-apps'
      ? getLegacyAppDir(archiveCollectionId)
      : getArchiveCollectionDir(archiveCollectionId);
  }

  getRelationsForCollection(archiveCollectionId: string): ArchiveRelation[] {
    return this.relations.filter((r) => r.source.archiveCollectionId === archiveCollectionId);
  }

  /**
   * 添付ファイルをオンデマンド読み込みし、SHA-256 を検証して返す。
   */
  async readAttachment(
    archiveCollectionId: string,
    attachment: StoredAttachment
  ): Promise<ReadAttachmentResult> {
    if (this.#closed) {
      throw new Error('Archive is already closed.');
    }
    if (!this.#collections.has(archiveCollectionId)) {
      throw new ArchiveLoadError(`Unknown archiveCollectionId: ${archiveCollectionId}`);
    }
    if (!attachment.archivePath) {
      throw new ArchiveLoadError(
        `Attachment "${attachment.originalName}" is not stored in archive (status: ${attachment.status}).`
      );
    }

    const safeAttachmentPath = assertSafeArchivePath(attachment.archivePath);
    const expectedPrefix = `${this.getCollectionDir(archiveCollectionId)}/attachments/`;
    if (!safeAttachmentPath.startsWith(expectedPrefix)) {
      throw new ArchiveLoadError(
        `Attachment path "${safeAttachmentPath}" is outside collection attachments directory "${expectedPrefix}".`
      );
    }
    if (!this.source.hasEntry(safeAttachmentPath)) {
      throw new ArchiveLoadError(`Attachment file missing from archive: ${safeAttachmentPath}`);
    }

    const bytes = await this.source.readBytes(safeAttachmentPath);
    const actualSha256 = await sha256Hex(bytes);

    const checksumEntry = getChecksumEntry(this.checksums, safeAttachmentPath);
    const expectedSha256 = checksumEntry?.sha256 ?? attachment.sha256 ?? null;

    let verified = true;
    let mismatchReason: string | null = null;

    if (!checksumEntry && !attachment.sha256) {
      verified = false;
      mismatchReason = 'チェックサムが記録されていないため整合性を検証できません';
    } else if (checksumEntry && bytes.byteLength !== checksumEntry.bytes) {
      verified = false;
      mismatchReason = `サイズ不一致（期待: ${checksumEntry.bytes} bytes, 実際: ${bytes.byteLength} bytes）`;
    } else if (expectedSha256 && actualSha256 !== expectedSha256) {
      verified = false;
      mismatchReason = 'SHA-256 ハッシュ不一致（ファイルが改変・破損している可能性があります）';
    } else if (attachment.sha256 && actualSha256 !== attachment.sha256) {
      verified = false;
      mismatchReason = 'SQLite 記録の SHA-256 と一致しません';
    }

    return {
      attachment,
      bytes,
      verified,
      actualSha256,
      expectedSha256,
      mismatchReason,
    };
  }

  /**
   * コレクションの任意成果物（`artifacts/` 配下等）を SHA-256 検証付きで読み込む。
   */
  async readArtifact(
    archiveCollectionId: string,
    artifactKey: string
  ): Promise<ReadArtifactResult> {
    if (this.#closed) {
      throw new Error('Archive is already closed.');
    }
    const collection = this.#collections.get(archiveCollectionId);
    if (!collection) {
      throw new ArchiveLoadError(`Unknown archiveCollectionId: ${archiveCollectionId}`);
    }
    const artifactPath = Object.hasOwn(collection.artifacts, artifactKey)
      ? collection.artifacts[artifactKey]
      : undefined;
    if (!artifactPath) {
      throw new ArchiveLoadError(
        `Artifact "${artifactKey}" is not registered for collection ${archiveCollectionId}.`
      );
    }

    const safePath = assertSafeArchivePath(artifactPath);
    const expectedPrefix = `${this.getCollectionDir(archiveCollectionId)}/`;
    if (!safePath.startsWith(expectedPrefix)) {
      throw new ArchiveLoadError(
        `Artifact path "${safePath}" is outside collection directory "${expectedPrefix}".`
      );
    }
    if (!this.source.hasEntry(safePath)) {
      throw new ArchiveLoadError(`Artifact file missing from archive: ${safePath}`);
    }

    const bytes = await this.source.readBytes(safePath);
    const actualSha256 = await sha256Hex(bytes);
    const checksumEntry = getChecksumEntry(this.checksums, safePath);
    const expectedSha256 = checksumEntry?.sha256 ?? null;

    let verified = true;
    let mismatchReason: string | null = null;
    if (!checksumEntry) {
      verified = false;
      mismatchReason = 'チェックサムが記録されていないため整合性を検証できません';
    } else if (bytes.byteLength !== checksumEntry.bytes) {
      verified = false;
      mismatchReason = `サイズ不一致（期待: ${checksumEntry.bytes} bytes, 実際: ${bytes.byteLength} bytes）`;
    } else if (actualSha256 !== checksumEntry.sha256) {
      verified = false;
      mismatchReason = 'SHA-256 ハッシュ不一致（ファイルが改変・破損している可能性があります）';
    }

    return {
      key: artifactKey,
      archivePath: safePath,
      bytes,
      verified,
      actualSha256,
      expectedSha256,
      mismatchReason,
    };
  }

  /**
   * `checksums.json` に記録された全エントリ（全添付ファイル含む）の SHA-256 を一括検証する。
   */
  async verifyAllEntries(options?: {
    onProgress?: (info: { done: number; total: number; currentPath: string }) => void;
    signal?: AbortSignal;
  }): Promise<ArchiveVerificationReport> {
    if (options?.signal?.aborted) {
      throw new DOMException('Verification aborted', 'AbortError');
    }
    if (this.#closed) {
      throw new Error('Archive is already closed.');
    }

    const trackedPaths = Object.keys(this.checksums.entries);
    const mismatches: ChecksumMismatch[] = [];
    let verifiedCount = 0;

    for (let i = 0; i < trackedPaths.length; i++) {
      if (options?.signal?.aborted) {
        throw new DOMException('Verification aborted', 'AbortError');
      }
      const path = trackedPaths[i]!;
      options?.onProgress?.({ done: i, total: trackedPaths.length, currentPath: path });

      if (!this.source.hasEntry(path)) {
        const expected = getChecksumEntry(this.checksums, path);
        mismatches.push({
          path,
          reason: 'missing_file',
          expectedSha256: expected?.sha256,
          expectedBytes: expected?.bytes,
        });
        continue;
      }

      let bytes: Uint8Array;
      try {
        bytes = await this.source.readBytes(path);
      } catch (error) {
        if (options?.signal?.aborted) {
          throw new DOMException('Verification aborted', 'AbortError');
        }
        if (
          (error instanceof DOMException || error instanceof Error) &&
          error.name === 'AbortError'
        ) {
          throw error;
        }
        if (this.#closed) {
          throw new Error('Archive is already closed.');
        }
        const expected = getChecksumEntry(this.checksums, path);
        mismatches.push({
          path,
          reason: 'unreadable',
          expectedSha256: expected?.sha256,
          expectedBytes: expected?.bytes,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (options?.signal?.aborted) {
        throw new DOMException('Verification aborted', 'AbortError');
      }
      if (this.#closed) {
        throw new Error('Archive is already closed.');
      }
      const mismatch = await verifyBytesAgainstChecksums(this.checksums, path, bytes);
      if (options?.signal?.aborted) {
        throw new DOMException('Verification aborted', 'AbortError');
      }
      if (this.#closed) {
        throw new Error('Archive is already closed.');
      }
      if (mismatch) {
        mismatches.push(mismatch);
      } else {
        verifiedCount++;
      }
    }

    if (options?.signal?.aborted) {
      throw new DOMException('Verification aborted', 'AbortError');
    }

    appendMissingRequiredPaths(this.source, this.#requiredPaths, mismatches);

    options?.onProgress?.({
      done: trackedPaths.length,
      total: trackedPaths.length,
      currentPath: '',
    });

    const { unlistedPaths, signaturePaths } = classifyUntrackedPaths(this.source, this.checksums);

    const status: ArchiveVerificationStatus =
      mismatches.length > 0 ? 'tampered' : unlistedPaths.length > 0 ? 'incomplete' : 'valid';

    return {
      scope: 'full',
      status,
      verifiedCount,
      totalTrackedCount: trackedPaths.length,
      mismatches,
      unlistedPaths,
      signaturePaths,
    };
  }

  close(options?: { keepSourceOpen?: boolean }): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const col of this.#collections.values()) {
      col.reader.close();
    }
    if (!options?.keepSourceOpen) {
      const maybePromise = this.source.close?.();
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
        (maybePromise as Promise<void>).catch(() => {});
      }
    }
  }

  async closeAsync(options?: { keepSourceOpen?: boolean }): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const col of this.#collections.values()) {
      col.reader.close();
    }
    if (!options?.keepSourceOpen) {
      await this.source.close?.();
    }
  }
}

export const openArchive = (
  source: ArchiveSource,
  options?: OpenArchiveOptions
): Promise<OpenedArchive> => OpenedArchive.open(source, options);

/**
 * SQLite やコレクション本体の展開を行わず、`ArchiveSource` レベルで `checksums.json` の全エントリ
 * SHA-256 整合性を検証する。`records.sqlite` 自体が破損・改変されている場合でも不一致箇所を正確に報告できる。
 */
export const verifyArchiveSource = async (
  source: ArchiveSource,
  options?: {
    onProgress?: (info: { done: number; total: number; currentPath: string }) => void;
    signal?: AbortSignal;
  }
): Promise<ArchiveVerificationReport> => {
  if (options?.signal?.aborted) {
    throw new DOMException('Verification aborted', 'AbortError');
  }
  assertNoCaseInsensitivePathCollision(source.listPaths());

  const checksumsEntry = await readJsonEntry(source, ARCHIVE_ROOT_FILES.checksums);
  const checksums = ArchiveChecksumsFileSchema.parse(checksumsEntry.data);

  const trackedPaths = Object.keys(checksums.entries);
  const mismatches: ChecksumMismatch[] = [];
  let verifiedCount = 0;

  for (let i = 0; i < trackedPaths.length; i++) {
    if (options?.signal?.aborted) {
      throw new DOMException('Verification aborted', 'AbortError');
    }
    const path = trackedPaths[i]!;
    options?.onProgress?.({ done: i, total: trackedPaths.length, currentPath: path });

    if (!source.hasEntry(path)) {
      const expected = getChecksumEntry(checksums, path);
      mismatches.push({
        path,
        reason: 'missing_file',
        expectedSha256: expected?.sha256,
        expectedBytes: expected?.bytes,
      });
      continue;
    }

    let bytes: Uint8Array;
    try {
      bytes = await source.readBytes(path);
    } catch (error) {
      if (options?.signal?.aborted) {
        throw new DOMException('Verification aborted', 'AbortError');
      }
      if (
        (error instanceof DOMException || error instanceof Error) &&
        error.name === 'AbortError'
      ) {
        throw error;
      }
      const expected = getChecksumEntry(checksums, path);
      mismatches.push({
        path,
        reason: 'unreadable',
        expectedSha256: expected?.sha256,
        expectedBytes: expected?.bytes,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (options?.signal?.aborted) {
      throw new DOMException('Verification aborted', 'AbortError');
    }
    const mismatch = await verifyBytesAgainstChecksums(checksums, path, bytes);
    if (options?.signal?.aborted) {
      throw new DOMException('Verification aborted', 'AbortError');
    }
    if (mismatch) {
      mismatches.push(mismatch);
    } else {
      verifiedCount++;
    }
  }

  let requiredPaths: string[] = [ARCHIVE_ROOT_FILES.manifest, ARCHIVE_ROOT_FILES.relations];
  if (source.hasEntry(ARCHIVE_ROOT_FILES.manifest)) {
    try {
      const manifestEntry = await readJsonEntry(source, ARCHIVE_ROOT_FILES.manifest);
      if (options?.signal?.aborted) {
        throw new DOMException('Verification aborted', 'AbortError');
      }
      requiredPaths = collectRequiredPathsFromRawManifest(manifestEntry.data);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw error;
      }
      // 既に他ファイルまたは manifest.json 自体で不一致を検出している場合は、検出済み不一致を失わずに検証結果へ残す
      if (mismatches.length === 0) {
        throw error;
      }
    }
  }
  if (options?.signal?.aborted) {
    throw new DOMException('Verification aborted', 'AbortError');
  }
  appendMissingRequiredPaths(source, requiredPaths, mismatches);

  options?.onProgress?.({
    done: trackedPaths.length,
    total: trackedPaths.length,
    currentPath: '',
  });

  const { unlistedPaths, signaturePaths } = classifyUntrackedPaths(source, checksums);

  const status: ArchiveVerificationStatus =
    mismatches.length > 0 ? 'tampered' : unlistedPaths.length > 0 ? 'incomplete' : 'valid';

  return {
    scope: 'full',
    status,
    verifiedCount,
    totalTrackedCount: trackedPaths.length,
    mismatches,
    unlistedPaths,
    signaturePaths,
  };
};
