import type { ArchiveVerificationReport, OpenedArchive } from '@herita/archive-core';
import { ARCHIVE_FORMAT_VERSION } from '@herita/archive-format';
import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  Info,
  Loader2,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { type MutableRefObject, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert.tsx';
import { Badge } from '@/components/ui/badge.tsx';
import { Button } from '@/components/ui/button.tsx';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card.tsx';
import { PageHeading } from '@/components/ui/page-heading.tsx';
import {
  BROWSER_MIGRATION_LARGE_BYTES_THRESHOLD,
  type BrowserMigrationError,
  type BrowserMigrationSuccess,
  estimateArchiveMigrationSizeBytes,
} from '@/lib/archive-migration.ts';
import { formatBytes } from '@/lib/attachment-safety.ts';
import { formatDateTimeJa } from '@/lib/field-format.ts';
import { MESSAGES } from '@/lib/messages.ts';

export const ArchiveOverview = ({
  archive,
  fullVerification,
  verifyAbortRef,
  onFullVerificationComplete,
  onSelectCollection,
  isMigrating,
  migrationSuccess,
  migrationError,
  onMigrateArchive,
}: {
  archive: OpenedArchive;
  fullVerification: ArchiveVerificationReport | null;
  verifyAbortRef?: MutableRefObject<AbortController | null>;
  onFullVerificationComplete: (
    targetArchive: OpenedArchive,
    report: ArchiveVerificationReport
  ) => void;
  onSelectCollection: (archiveCollectionId: string) => void;
  isMigrating: boolean;
  migrationSuccess: BrowserMigrationSuccess | null;
  migrationError: BrowserMigrationError | null;
  onMigrateArchive: () => void;
}) => {
  const [verifying, setVerifying] = useState(false);
  const [progress, setProgress] = useState<{
    done: number;
    total: number;
    currentPath: string;
  } | null>(null);
  const localAbortRef = useRef<AbortController | null>(null);
  const abortRef = verifyAbortRef ?? localAbortRef;

  const report = fullVerification ?? archive.startupVerification;
  const { manifest } = archive;
  const isLegacyArchive = archive.formatVariant !== 'v1';
  const legacyFormatLabel =
    archive.formatVariant === 'legacy-v1-apps'
      ? '旧プロトタイプ形式（apps/ 構造）'
      : '旧 v1.0.0 形式（collections/ 中間版）';
  const estimatedSizeBytes = useMemo(
    () => (isLegacyArchive ? estimateArchiveMigrationSizeBytes(archive) : 0),
    [archive, isLegacyArchive]
  );
  const isLargeArchive = estimatedSizeBytes >= BROWSER_MIGRATION_LARGE_BYTES_THRESHOLD;
  const canMigrateInBrowser = isLegacyArchive && report.status === 'valid';

  useEffect(() => {
    setVerifying(false);
    setProgress(null);
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [archive, abortRef]);

  const handleRunFullVerify = async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const targetArchive = archive;
    setVerifying(true);
    setProgress({ done: 0, total: report.totalTrackedCount, currentPath: '' });
    try {
      const result = await targetArchive.verifyAllEntries({
        signal: controller.signal,
        onProgress: (p) => {
          if (!controller.signal.aborted && abortRef.current === controller) {
            setProgress(p);
          }
        },
      });
      if (controller.signal.aborted || abortRef.current !== controller) return;
      onFullVerificationComplete(targetArchive, result);
    } catch (error) {
      if (
        !controller.signal.aborted &&
        abortRef.current === controller &&
        !(error instanceof DOMException && error.name === 'AbortError')
      ) {
        console.error(error);
      }
    } finally {
      if (abortRef.current === controller) {
        setVerifying(false);
        abortRef.current = null;
      }
    }
  };

  return (
    <div className="flex flex-col gap-8">
      <PageHeading
        eyebrow={
          isLegacyArchive
            ? `ARCHIVE · V${manifest.formatVersion} · 旧形式互換`
            : `ARCHIVE · V${manifest.formatVersion}`
        }
        title="アーカイブ概要・整合性検証"
        lead={
          <>
            アーカイブID:{' '}
            <code className="font-mono text-code text-foreground">{manifest.archiveId}</code>
          </>
        }
        actions={
          verifying ? (
            <Button variant="outline" size="sm" onClick={() => abortRef.current?.abort()}>
              検証を中断
            </Button>
          ) : (
            <Button variant="outline" size="sm" onClick={handleRunFullVerify}>
              <ShieldCheck data-icon="inline-start" />
              {MESSAGES.verification.runFullCheck}
            </Button>
          )
        }
      />

      {/* 整合性検証結果 */}
      <Alert
        variant={
          report.status === 'tampered'
            ? 'destructive'
            : report.status === 'incomplete'
              ? 'warning'
              : 'success'
        }
      >
        {report.status === 'tampered' ? (
          <ShieldAlert />
        ) : report.status === 'valid' ? (
          <CheckCircle2 />
        ) : (
          <AlertTriangle />
        )}
        <div className="flex flex-1 flex-col gap-1">
          <AlertTitle className="flex flex-wrap items-center gap-2">
            <span>
              {report.scope === 'full' ? '全件整合性チェック結果：' : '起動時整合性チェック：'}
              {MESSAGES.verification[report.status]}
            </span>
            <Badge variant="outline" className="tabular-nums">
              検証済み {report.verifiedCount} / {report.totalTrackedCount} ファイル
            </Badge>
          </AlertTitle>
          <AlertDescription>
            {report.scope === 'startup' && report.status === 'valid' ? (
              <span>
                メタデータおよび SQLite DB の SHA-256
                を検証済みです。添付ファイルは閲覧・保存時に個別検証されるほか、「全件整合性チェック」で一括検証できます。
              </span>
            ) : null}
            {report.scope === 'full' && report.status === 'valid' ? (
              <span>記録された全ファイルの SHA-256 ハッシュとサイズが一致しました。</span>
            ) : null}
            {report.mismatches.length > 0 ? (
              <ul className="mt-2 list-disc pl-5">
                {report.mismatches.map((m) => (
                  <li key={m.path}>
                    <code className="font-mono text-code">{m.path}</code> — {m.reason}
                  </li>
                ))}
              </ul>
            ) : null}
            {report.unlistedPaths.length > 0 ? (
              <div className="mt-2">
                チェックサム未登録ファイル（{report.unlistedPaths.length}件）：{' '}
                <span className="font-mono text-code">
                  {report.unlistedPaths.slice(0, 5).join(', ')}
                </span>
              </div>
            ) : null}
            {report.signaturePaths.length > 0 ? (
              <div className="mt-2">
                外部署名ファイル（{report.signaturePaths.length}
                件・SHA-256 対象外／署名未検証）：{' '}
                <span className="font-mono text-code">
                  {report.signaturePaths.slice(0, 5).join(', ')}
                </span>
              </div>
            ) : null}
            {verifying && progress ? (
              <div className="mt-2 flex items-center gap-2">
                <Loader2 className="size-4 animate-spin" />
                <span className="tabular-nums">
                  検証中 ({progress.done} / {progress.total}): {progress.currentPath}
                </span>
              </div>
            ) : null}
          </AlertDescription>
        </div>
      </Alert>

      {/* 旧プロトタイプ形式からの変換案内（旧形式を開いたときのみ表示） */}
      {isLegacyArchive ? (
        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-2">
                <ArrowRightLeft className="size-5 text-muted-foreground" />
                現行 v{ARCHIVE_FORMAT_VERSION} 形式への変換
              </CardTitle>
              <Badge variant="outline">{legacyFormatLabel}</Badge>
            </div>
            <CardDescription>
              元のアーカイブを変更せず、全ファイルの整合性を検証したうえで現行 v
              {ARCHIVE_FORMAT_VERSION} 形式の ZIP（最新 SQLite 索引・SHA-256
              チェックサム付き）をブラウザ内のみで生成して保存します。
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-3">
              <Button
                variant="default"
                size="sm"
                onClick={onMigrateArchive}
                disabled={isMigrating || !canMigrateInBrowser}
              >
                {isMigrating ? (
                  <>
                    <Loader2 className="animate-spin" data-icon="inline-start" />
                    変換・検証中...
                  </>
                ) : (
                  <>
                    <ArrowRightLeft data-icon="inline-start" />
                    現行 v{ARCHIVE_FORMAT_VERSION} 形式で ZIP 保存
                  </>
                )}
              </Button>
              <span className="text-caption text-muted-foreground tabular-nums">
                元アーカイブ概算サイズ: {formatBytes(estimatedSizeBytes)}
              </span>
            </div>

            {isLargeArchive ? (
              <p className="text-body-sm text-muted-foreground">
                注意：アーカイブ容量が大きいため、ブラウザのメモリ上限により変換が失敗する場合があります。大容量アーカイブは
                CLI（
                <code className="font-mono text-code text-foreground">
                  herita migrate &lt;アーカイブ&gt; --out ./migrated.herita.zip
                </code>
                ）の利用を推奨します。
              </p>
            ) : (
              <p className="text-caption text-muted-foreground">
                処理はブラウザ内で完結し外部送信されません。数百 MB
                を超える大容量アーカイブや強制移行は CLI（
                <code className="font-mono text-code">herita migrate</code>
                ）をご利用ください。
              </p>
            )}

            {migrationSuccess ? (
              <Alert variant="success">
                <CheckCircle2 />
                <div className="flex flex-col gap-1">
                  <AlertTitle>現行 v{ARCHIVE_FORMAT_VERSION} 形式の ZIP を保存しました</AlertTitle>
                  <AlertDescription className="flex flex-col gap-1">
                    <div>
                      ファイル名:{' '}
                      <code className="font-mono text-code">{migrationSuccess.fileName}</code>（
                      <span className="tabular-nums">{formatBytes(migrationSuccess.bytes)}</span> /
                      自己検証: {MESSAGES.verification[migrationSuccess.outputVerificationStatus]}）
                    </div>
                    <div className="font-mono text-code text-muted-foreground">
                      コレクションID対応:{' '}
                      {Object.entries(migrationSuccess.collectionIdMap)
                        .map(([from, to]) => `${from} → ${to}`)
                        .join(', ')}
                    </div>
                    {migrationSuccess.warningCount > 0 ? (
                      <div className="text-caption text-muted-foreground">
                        移行後アーカイブに警告が {migrationSuccess.warningCount}{' '}
                        件記録されています（元の制限事項・補正内容の引き継ぎを含む）。
                      </div>
                    ) : null}
                  </AlertDescription>
                </div>
              </Alert>
            ) : null}

            {migrationError?.kind === 'integrity' ? (
              <Alert variant="destructive">
                <ShieldAlert />
                <div className="flex flex-col gap-1">
                  <AlertTitle>{migrationError.title}</AlertTitle>
                  <AlertDescription className="flex flex-col gap-2">
                    <p>{migrationError.message}</p>
                    <code className="block overflow-x-auto rounded-sm border border-border bg-card px-2.5 py-1.5 font-mono text-code text-foreground">
                      {migrationError.cliHint}
                    </code>
                  </AlertDescription>
                </div>
              </Alert>
            ) : !canMigrateInBrowser ? (
              <Alert variant="warning">
                <AlertTriangle />
                <div className="flex flex-col gap-1">
                  <AlertTitle>整合性に問題があるためブラウザ変換を無効にしています</AlertTitle>
                  <AlertDescription className="flex flex-col gap-2">
                    <p>
                      改変・欠損または未登録ファイルが検出されたアーカイブは、安全のためブラウザでの自動変換を行いません。内容を確認のうえ強制移行する場合は
                      CLI を使用してください。
                    </p>
                    <code className="block overflow-x-auto rounded-sm border border-border bg-card px-2.5 py-1.5 font-mono text-code text-foreground">
                      herita migrate &lt;元のアーカイブ&gt; --out ./migrated.herita.zip
                      --allow-tampered
                    </code>
                  </AlertDescription>
                </div>
              </Alert>
            ) : migrationError ? (
              <Alert variant="warning">
                <AlertTriangle />
                <div className="flex flex-col gap-1">
                  <AlertTitle>{migrationError.title}</AlertTitle>
                  <AlertDescription className="flex flex-col gap-2">
                    <p>{migrationError.message}</p>
                    <code className="block overflow-x-auto rounded-sm border border-border bg-card px-2.5 py-1.5 font-mono text-code text-foreground">
                      {migrationError.cliHint}
                    </code>
                  </AlertDescription>
                </div>
              </Alert>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      {/* 基本メタ情報 */}
      <Card>
        <CardHeader>
          <CardTitle>取得メタデータ</CardTitle>
          <CardDescription>取得元環境・実行アカウント・取得時点の記録</CardDescription>
        </CardHeader>
        <CardContent>
          <dl className="grid gap-x-6 gap-y-5 text-body-sm sm:grid-cols-2 lg:grid-cols-3">
            <div>
              <dt className="text-caption font-semibold text-muted-foreground">取得ステータス</dt>
              <dd className="mt-1">
                <Badge variant={manifest.status === 'complete_for_scope' ? 'success' : 'warning'}>
                  {MESSAGES.scopeStatus[manifest.status]}
                </Badge>
              </dd>
            </div>
            <div>
              <dt className="text-caption font-semibold text-muted-foreground">取得元システム</dt>
              <dd className="mt-1 break-words">
                {manifest.source.system} ({manifest.source.origin})
              </dd>
            </div>
            <div>
              <dt className="text-caption font-semibold text-muted-foreground">
                作成日時 ({manifest.timezone})
              </dt>
              <dd className="mt-1 tabular-nums">
                {formatDateTimeJa(manifest.createdAt, {
                  timezone: manifest.timezone,
                  locale: manifest.locale,
                })}
              </dd>
            </div>
            <div>
              <dt className="text-caption font-semibold text-muted-foreground">実行アカウント</dt>
              <dd className="mt-1">
                {manifest.source.executedBy.name} (
                {manifest.source.executedBy.code ?? manifest.source.executedBy.id})
              </dd>
            </div>
            <div>
              <dt className="text-caption font-semibold text-muted-foreground">生成ツール</dt>
              <dd className="mt-1 font-mono text-code">
                {manifest.generator.name} v{manifest.generator.version}
              </dd>
            </div>
            <div>
              <dt className="text-caption font-semibold text-muted-foreground">読み込み元</dt>
              <dd className="mt-1 truncate">
                {archive.source.label} ({archive.source.kind})
              </dd>
            </div>
          </dl>
        </CardContent>
      </Card>

      {/* 収録コレクション一覧 */}
      <section className="flex flex-col gap-3">
        <h2 className="text-heading-3 text-foreground">
          収録コレクション ({manifest.collections.length})
        </h2>
        <section className="hr-table-wrap" tabIndex={0} aria-label="収録コレクション一覧">
          <table className="hr-table">
            <thead>
              <tr>
                <th scope="col">名称</th>
                <th scope="col">ID (内部 / 元)</th>
                <th scope="col">権限スコープ</th>
                <th scope="col" className="hr-table__num">
                  レコード数
                </th>
                <th scope="col" className="hr-table__num">
                  添付
                </th>
                <th scope="col">ステータス</th>
              </tr>
            </thead>
            <tbody>
              {manifest.collections.map((col) => (
                <tr key={col.archiveCollectionId}>
                  <th scope="row" className="font-semibold">
                    <button
                      type="button"
                      onClick={() => onSelectCollection(col.archiveCollectionId)}
                      className="hr-link text-left font-semibold"
                    >
                      {col.name}
                    </button>
                    {col.isRoot ? (
                      <Badge variant="outline" className="ml-2">
                        起点
                      </Badge>
                    ) : null}
                  </th>
                  <td className="hr-table__mono text-muted-foreground">
                    {col.archiveCollectionId} / #{col.sourceCollectionId}
                  </td>
                  <td>
                    <Badge
                      variant={
                        col.accessScope === 'full'
                          ? 'success'
                          : col.accessScope === 'scoped'
                            ? 'warning'
                            : 'secondary'
                      }
                    >
                      {MESSAGES.accessScope[col.accessScope]}
                    </Badge>
                  </td>
                  <td className="hr-table__num">{col.exportedRecordCount.toLocaleString()}</td>
                  <td className="hr-table__num text-muted-foreground">
                    {col.attachmentSavedCount}/{col.attachmentCount} (
                    {formatBytes(col.attachmentTotalBytes)})
                  </td>
                  <td>
                    <Badge variant={col.status === 'complete_for_scope' ? 'success' : 'warning'}>
                      {MESSAGES.scopeStatus[col.status]}
                    </Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </section>

      {/* 未収録の関連コレクション */}
      {manifest.excludedCollections.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>未収録の関連コレクション ({manifest.excludedCollections.length})</CardTitle>
            <CardDescription>
              収録コレクションから参照されていますが、本アーカイブにはデータが含まれていないコレクションです。
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="flex flex-col divide-y divide-border border-y border-border text-body-sm">
              {manifest.excludedCollections.map((ex) => (
                <li
                  key={`${ex.sourceCollectionId}-${ex.reason}`}
                  className="flex flex-wrap items-center justify-between gap-2 py-3"
                >
                  <div>
                    <span className="font-semibold">
                      {ex.name ?? `コレクション #${ex.sourceCollectionId}`}
                    </span>
                    <span className="ml-2 font-mono text-caption text-muted-foreground">
                      (元ID: {ex.sourceCollectionId})
                    </span>
                  </div>
                  <Badge variant={ex.reason === 'inaccessible' ? 'destructive' : 'secondary'}>
                    {ex.reason === 'inaccessible'
                      ? '権限不足等で取得不可'
                      : ex.reason === 'not_selected'
                        ? '収録対象外'
                        : ex.reason}
                  </Badge>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      ) : null}

      {/* 警告・エラー・既知の制約 */}
      {manifest.warnings.length > 0 || manifest.errors.length > 0 ? (
        <Alert variant="warning">
          <AlertTriangle />
          <div className="flex flex-col gap-1">
            <AlertTitle>取得時の警告・エラー</AlertTitle>
            <AlertDescription>
              <ul className="list-disc pl-5">
                {manifest.warnings.map((w) => (
                  <li key={`w-${w}`}>{w}</li>
                ))}
                {manifest.errors.map((err) => (
                  <li key={`e-${err.scope}-${err.recordId ?? ''}-${err.message}`}>
                    [{err.scope}] {err.message}
                  </li>
                ))}
              </ul>
            </AlertDescription>
          </div>
        </Alert>
      ) : null}

      {manifest.knownLimitations.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Info className="size-5 text-muted-foreground" />
              既知の制約
            </CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="flex list-disc flex-col gap-1 pl-5 text-body-sm text-muted-foreground">
              {manifest.knownLimitations.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
};
