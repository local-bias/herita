import {
  ArchiveIntegrityError,
  type ArchiveVerificationReport,
  migrateArchive,
  type OpenedArchive,
  verifyArchiveSource,
  ZipArchiveSource,
} from '@herita/archive-core';
import { ARCHIVE_FORMAT_VERSION, sanitizeAttachmentFileName } from '@herita/archive-format';
import { MESSAGES } from './messages.ts';

export const BROWSER_MIGRATION_GENERATOR = {
  name: 'herita-viewer-migrate',
  version: ARCHIVE_FORMAT_VERSION,
} as const;

/** ブラウザでのメモリ確保負荷が高くなり始める目安サイズ（300 MiB） */
export const BROWSER_MIGRATION_LARGE_BYTES_THRESHOLD = 300 * 1024 * 1024;

export type BrowserMigrationSuccess = {
  fileName: string;
  bytes: number;
  collectionCount: number;
  collectionIdMap: Record<string, string>;
  outputVerificationStatus: ArchiveVerificationReport['status'];
  migratedAt: string;
  warningCount: number;
};

export type BrowserMigrationError = {
  kind: 'integrity' | 'unexpected';
  title: string;
  message: string;
  cliHint: string;
};

export type BrowserMigrationRunResult = {
  summary: BrowserMigrationSuccess;
  zipBytes: Uint8Array;
  sourceVerification: ArchiveVerificationReport;
};

/**
 * 移行後 ZIP のダウンロード用ファイル名を生成する（元アーカイブ名を尊重しつつ拡張子重複を防ぐ）。
 */
export const buildMigratedZipFileName = (sourceLabel: string, archiveId: string): string => {
  const leaf = sourceLabel
    .trim()
    .replace(/[/\\]+$/, '')
    .replace(/^.*[/\\]/, '');
  const stripped = leaf
    .replace(/\.herita\.zip$/i, '')
    .replace(/\.zip$/i, '')
    .trim();
  const usableStripped = stripped && !/^\.+$/.test(stripped) ? stripped : '';
  const baseRaw = usableStripped || archiveId.trim() || 'herita-archive';
  const safeBase = sanitizeAttachmentFileName(baseRaw, 120);
  return `${safeBase}-v1.herita.zip`;
};

/**
 * チェックサム記録から元アーカイブの概算合計バイト数を算出する（大容量警告用）。
 */
export const estimateArchiveMigrationSizeBytes = (archive: OpenedArchive): number =>
  Object.values(archive.checksums.entries).reduce((sum, entry) => sum + entry.bytes, 0);

/**
 * ブラウザ内で開いている旧アーカイブを検証のうえ現行 v1.1.0 形式 ZIP へ変換し、生成結果も自己検証する。
 * - 整合性異常時は既定（`allowTampered: false`）で `ArchiveIntegrityError` を送出する
 * - 呼び出し中の `archive.source` は閉じないため、変換後も現在の閲覧状態を維持できる
 */
export const migrateOpenedArchiveInBrowser = async (
  archive: OpenedArchive,
  options?: { migratedAt?: string }
): Promise<BrowserMigrationRunResult> => {
  const migratedAt = options?.migratedAt ?? new Date().toISOString();
  const fileName = buildMigratedZipFileName(archive.source.label, archive.manifest.archiveId);

  const migrated = await migrateArchive(archive.source, {
    allowTampered: false,
    generator: BROWSER_MIGRATION_GENERATOR,
    migratedAt,
  });

  const zipBytes = migrated.bundle.zipBytes;
  const collectionCount = migrated.bundle.manifest.collections.length;
  const warningCount = migrated.bundle.manifest.warnings.length;
  // 自己検証前に中間エントリマップを解放し、大容量アーカイブ時のピークメモリ消費を抑える
  migrated.bundle.entries.clear();

  // ダウンロード前に生成済み ZIP の SHA-256 整合性を自己検証
  const outputSource = await ZipArchiveSource.fromBytes(zipBytes, fileName);
  const outputVerification = await verifyArchiveSource(outputSource);
  if (outputVerification.status !== 'valid') {
    throw new Error(
      `生成された移行後アーカイブの自己検証に失敗しました（status: ${outputVerification.status}）。`
    );
  }

  return {
    zipBytes,
    sourceVerification: migrated.sourceVerification,
    summary: {
      fileName,
      bytes: zipBytes.byteLength,
      collectionCount,
      collectionIdMap: migrated.collectionIdMap,
      outputVerificationStatus: outputVerification.status,
      migratedAt,
      warningCount,
    },
  };
};

/**
 * ブラウザ内移行の失敗理由をユーザー向けの説明と CLI 案内へ整形する。
 */
export const formatBrowserMigrationError = (error: unknown): BrowserMigrationError => {
  if (error instanceof ArchiveIntegrityError) {
    const { status, mismatches, unlistedPaths } = error.report;
    const details: string[] = [];
    if (mismatches.length > 0) details.push(`不一致・欠損 ${mismatches.length}件`);
    if (unlistedPaths.length > 0) details.push(`未登録ファイル ${unlistedPaths.length}件`);
    const detailText = details.length > 0 ? `（${details.join('、')}）` : '';
    const statusLabel = MESSAGES.verification[status];
    return {
      kind: 'integrity',
      title: '整合性に問題があるためブラウザでは変換できません',
      message: `元アーカイブの全件検証結果が「${statusLabel}」${detailText}でした。安全のためブラウザでは「${MESSAGES.verification.valid}」のアーカイブのみ変換できます。内容を確認のうえ強制移行する場合は CLI を使用してください。`,
      cliHint: 'herita migrate <元のアーカイブ> --out ./migrated.herita.zip --allow-tampered',
    };
  }

  const rawMessage = error instanceof Error ? error.message : String(error);
  return {
    kind: 'unexpected',
    title: `現行 v${ARCHIVE_FORMAT_VERSION} 形式への変換に失敗しました`,
    message: `変換処理中にエラーが発生しました（${rawMessage}）。アーカイブ容量が大きい場合はブラウザのメモリ上限に達している可能性があります。CLI での移行をお試しください。`,
    cliHint: 'herita migrate <元のアーカイブ> --out ./migrated.herita.zip',
  };
};
