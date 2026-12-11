import {
  ArchiveIntegrityError,
  type ArchiveVerificationReport,
  DirectoryHandleArchiveSource,
  FileListArchiveSource,
  type OpenedArchive,
  openArchive,
  type StoredAttachment,
  ZipArchiveSource,
} from '@herita/archive-core';
import { buildSampleDemoArchive } from '@herita/test-fixtures';
import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  Database,
  Download,
  FolderClosed,
  Info,
  Loader2,
  ShieldAlert,
  WifiOff,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArchiveLauncher } from '@/components/archive-launcher.tsx';
import { ArchiveOverview } from '@/components/archive-overview.tsx';
import { AttachmentPreviewDialog } from '@/components/attachment-preview-dialog.tsx';
import { HeritaLogo } from '@/components/herita-logo.tsx';
import { RecordDetail } from '@/components/record-detail.tsx';
import {
  createDefaultRecordTableState,
  RecordTable,
  type RecordTableState,
} from '@/components/record-table.tsx';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert.tsx';
import { Badge } from '@/components/ui/badge.tsx';
import { Button } from '@/components/ui/button.tsx';
import { PageHeading } from '@/components/ui/page-heading.tsx';
import { Separator } from '@/components/ui/primitives.tsx';
import {
  type BrowserMigrationError,
  type BrowserMigrationSuccess,
  formatBrowserMigrationError,
  migrateOpenedArchiveInBrowser,
} from '@/lib/archive-migration.ts';
import { formatBytes, triggerBlobDownload } from '@/lib/attachment-safety.ts';
import { buildDocumentTitle, MESSAGES } from '@/lib/messages.ts';
import { cn } from '@/lib/utils.ts';

type ActiveView =
  | { kind: 'list'; archiveCollectionId: string }
  | { kind: 'detail'; archiveCollectionId: string; recordId: string }
  | { kind: 'overview' };

type DirectoryPickerWindow = typeof globalThis & {
  showDirectoryPicker?: () => Promise<{
    kind: 'directory';
    name: string;
    values: () => AsyncIterable<
      | { kind: 'file'; name: string; getFile: () => Promise<File> }
      | { kind: 'directory'; name: string; values: () => AsyncIterable<never> }
    >;
  }>;
};

export const App = () => {
  const isOfflineBuild = __HERITA_BUILD_MODE__ === 'offline';
  const supportsDirectoryPicker =
    typeof (globalThis as DirectoryPickerWindow).showDirectoryPicker === 'function' &&
    globalThis.isSecureContext;

  const [archive, setArchive] = useState<OpenedArchive | null>(null);
  const archiveRef = useRef<OpenedArchive | null>(null);
  const verifyAbortRef = useRef<AbortController | null>(null);
  const [fullVerification, setFullVerification] = useState<ArchiveVerificationReport | null>(null);
  const [isVerifying, setIsVerifying] = useState(false);
  const [verificationProgress, setVerificationProgress] = useState<{
    done: number;
    total: number;
    currentPath: string;
  } | null>(null);
  const [navState, setNavState] = useState<{ view: ActiveView; history: ActiveView[] }>({
    view: { kind: 'overview' },
    history: [],
  });
  const { view, history } = navState;
  const [tableStatesByCollection, setTableStatesByCollection] = useState<
    Map<string, RecordTableState>
  >(() => new Map());
  const [isLoading, setIsLoading] = useState(false);
  const [isDownloadingSample, setIsDownloadingSample] = useState(false);
  const [isMigrating, setIsMigrating] = useState(false);
  const isMigratingRef = useRef(false);
  const [migrationSuccess, setMigrationSuccess] = useState<BrowserMigrationSuccess | null>(null);
  const [migrationError, setMigrationError] = useState<BrowserMigrationError | null>(null);
  const [launcherError, setLauncherError] = useState<{ title: string; message: string } | null>(
    null
  );
  const [previewTarget, setPreviewTarget] = useState<{
    archiveCollectionId: string;
    attachment: StoredAttachment;
  } | null>(null);

  const abortFullVerification = useCallback(() => {
    verifyAbortRef.current?.abort();
    verifyAbortRef.current = null;
    setIsVerifying(false);
    setVerificationProgress(null);
  }, []);

  const loadOpenedArchive = useCallback(
    (opened: OpenedArchive) => {
      abortFullVerification();
      const previous = archiveRef.current;
      archiveRef.current = opened;
      if (previous && previous !== opened) {
        previous.close();
      }
      setArchive(opened);
      setFullVerification(null);
      isMigratingRef.current = false;
      setIsMigrating(false);
      setMigrationSuccess(null);
      setMigrationError(null);
      setTableStatesByCollection(new Map());
      setLauncherError(null);
      const rootCollection = opened.getRootCollection();
      setNavState({
        view: rootCollection
          ? {
              kind: 'list',
              archiveCollectionId: rootCollection.manifest.archiveCollectionId,
            }
          : { kind: 'overview' },
        history: [],
      });
    },
    [abortFullVerification]
  );

  useEffect(() => {
    return () => {
      verifyAbortRef.current?.abort();
      verifyAbortRef.current = null;
      archiveRef.current?.close();
      archiveRef.current = null;
    };
  }, []);

  const handleOpenZipFile = async (file: File) => {
    setIsLoading(true);
    setLauncherError(null);
    try {
      const source = await ZipArchiveSource.fromBlob(file, file.name);
      const opened = await openArchive(source);
      loadOpenedArchive(opened);
    } catch (error) {
      setLauncherError({
        title: 'アーカイブを開けませんでした',
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setIsLoading(false);
    }
  };

  const handleOpenDirectoryHandle = async () => {
    const picker = (globalThis as DirectoryPickerWindow).showDirectoryPicker;
    if (typeof picker !== 'function') return;
    setIsLoading(true);
    setLauncherError(null);
    try {
      const handle = await picker();
      const source = await DirectoryHandleArchiveSource.open(handle as never);
      const opened = await openArchive(source);
      loadOpenedArchive(opened);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        setLauncherError({
          title: 'アーカイブを開けませんでした',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      setIsLoading(false);
    }
  };

  const handleOpenFileList = async (files: FileList) => {
    setIsLoading(true);
    setLauncherError(null);
    try {
      const source = FileListArchiveSource.fromFiles(files);
      const opened = await openArchive(source);
      loadOpenedArchive(opened);
    } catch (error) {
      setLauncherError({
        title: 'アーカイブを開けませんでした',
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setIsLoading(false);
    }
  };

  const handleOpenSample = async () => {
    setIsLoading(true);
    setLauncherError(null);
    try {
      const built = await buildSampleDemoArchive();
      const source = await ZipArchiveSource.fromBytes(built.zipBytes, 'herita-sample-demo.zip');
      const opened = await openArchive(source);
      loadOpenedArchive(opened);
    } catch (error) {
      setLauncherError({
        title: 'アーカイブを開けませんでした',
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setIsLoading(false);
    }
  };

  const handleDownloadSampleZip = async () => {
    setIsDownloadingSample(true);
    setLauncherError(null);
    try {
      const built = await buildSampleDemoArchive();
      triggerBlobDownload(built.zipBytes, 'herita-sample-demo.zip', 'application/zip');
    } catch (error) {
      if (!archiveRef.current) {
        setLauncherError({
          title: 'サンプルZIPを保存できませんでした',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      setIsDownloadingSample(false);
    }
  };

  const handleRunFullVerify = useCallback(async () => {
    const targetArchive = archiveRef.current;
    if (!targetArchive) return;
    verifyAbortRef.current?.abort();
    const controller = new AbortController();
    verifyAbortRef.current = controller;
    setIsVerifying(true);
    setVerificationProgress({
      done: 0,
      total: targetArchive.startupVerification.totalTrackedCount,
      currentPath: '',
    });
    try {
      const result = await targetArchive.verifyAllEntries({
        signal: controller.signal,
        onProgress: (p) => {
          if (
            !controller.signal.aborted &&
            verifyAbortRef.current === controller &&
            archiveRef.current === targetArchive
          ) {
            setVerificationProgress(p);
          }
        },
      });
      if (
        controller.signal.aborted ||
        verifyAbortRef.current !== controller ||
        archiveRef.current !== targetArchive
      ) {
        return;
      }
      setFullVerification(result);
    } catch (error) {
      if (
        !controller.signal.aborted &&
        verifyAbortRef.current === controller &&
        archiveRef.current === targetArchive &&
        !(error instanceof DOMException && error.name === 'AbortError')
      ) {
        console.error(error);
      }
    } finally {
      if (verifyAbortRef.current === controller) {
        verifyAbortRef.current = null;
        setIsVerifying(false);
        setVerificationProgress(null);
      }
    }
  }, []);

  const handleCloseArchive = () => {
    abortFullVerification();
    archiveRef.current?.close();
    archiveRef.current = null;
    setArchive(null);
    setFullVerification(null);
    setMigrationSuccess(null);
    setMigrationError(null);
    isMigratingRef.current = false;
    setIsMigrating(false);
    setNavState({ view: { kind: 'overview' }, history: [] });
    setTableStatesByCollection(new Map());
    setLauncherError(null);
    setPreviewTarget(null);
  };

  const handleMigrateLegacyArchive = async () => {
    const targetArchive = archiveRef.current;
    if (!targetArchive || isMigratingRef.current) return;
    isMigratingRef.current = true;
    setIsMigrating(true);
    setMigrationSuccess(null);
    setMigrationError(null);
    try {
      const result = await migrateOpenedArchiveInBrowser(targetArchive);
      if (archiveRef.current !== targetArchive) return;
      setFullVerification(result.sourceVerification);
      triggerBlobDownload(result.zipBytes, result.summary.fileName, 'application/zip');
      setMigrationSuccess(result.summary);
    } catch (error) {
      if (archiveRef.current !== targetArchive) return;
      setMigrationSuccess(null);
      if (error instanceof ArchiveIntegrityError) {
        setFullVerification(error.report);
      }
      setMigrationError(formatBrowserMigrationError(error));
    } finally {
      if (archiveRef.current === targetArchive) {
        isMigratingRef.current = false;
        setIsMigrating(false);
      }
    }
  };

  const replaceView = useCallback((next: ActiveView, clearHistory = false) => {
    setNavState((prev) => ({
      view: next,
      history: clearHistory ? [] : prev.history,
    }));
  }, []);

  const pushView = useCallback((next: ActiveView) => {
    setNavState((prev) => ({
      view: next,
      history: [...prev.history.slice(-20), prev.view],
    }));
  }, []);

  const handleGoBack = useCallback(() => {
    setNavState((prev) => {
      if (prev.history.length > 0) {
        const previousView = prev.history[prev.history.length - 1]!;
        return {
          view: previousView,
          history: prev.history.slice(0, -1),
        };
      }
      if (prev.view.kind === 'detail') {
        return {
          view: { kind: 'list', archiveCollectionId: prev.view.archiveCollectionId },
          history: prev.history,
        };
      }
      return prev;
    });
  }, []);

  const handleNavigateRecord = useCallback(
    (archiveCollectionId: string, recordId: string) => {
      pushView({ kind: 'detail', archiveCollectionId, recordId });
    },
    [pushView]
  );

  const handlePreviewAttachment = useCallback(
    (archiveCollectionId: string, attachment: StoredAttachment) => {
      setPreviewTarget({ archiveCollectionId, attachment });
    },
    []
  );

  const handleClosePreview = useCallback(() => {
    setPreviewTarget(null);
  }, []);

  const activeCollection = useMemo(
    () =>
      archive && (view.kind === 'list' || view.kind === 'detail')
        ? archive.getCollection(view.archiveCollectionId)
        : undefined,
    [archive, view]
  );

  const activeRecord = useMemo(
    () =>
      view.kind === 'detail' && activeCollection
        ? activeCollection.reader.getRecordById(view.recordId)
        : null,
    [view, activeCollection]
  );

  const activeTableState = useMemo(() => {
    if (!activeCollection) return null;
    const colId = activeCollection.manifest.archiveCollectionId;
    return tableStatesByCollection.get(colId) ?? createDefaultRecordTableState(activeCollection);
  }, [activeCollection, tableStatesByCollection]);

  const handleActiveTableStateChange = useCallback(
    (updater: (prev: RecordTableState) => RecordTableState) => {
      if (!activeCollection) return;
      const colId = activeCollection.manifest.archiveCollectionId;
      setTableStatesByCollection((prev) => {
        const current = prev.get(colId) ?? createDefaultRecordTableState(activeCollection);
        const nextMap = new Map(prev);
        nextMap.set(colId, updater(current));
        return nextMap;
      });
    },
    [activeCollection]
  );

  const handleSelectRecordFromList = useCallback(
    (recordId: string) => {
      if (!activeCollection) return;
      pushView({
        kind: 'detail',
        archiveCollectionId: activeCollection.manifest.archiveCollectionId,
        recordId,
      });
    },
    [activeCollection, pushView]
  );

  useEffect(() => {
    if (!archive) {
      document.title = buildDocumentTitle({ kind: 'launcher' });
      return;
    }
    if (view.kind === 'overview') {
      document.title = buildDocumentTitle({
        kind: 'overview',
        archiveLabel: archive.source.label,
      });
      return;
    }
    if (view.kind === 'list' && activeCollection) {
      document.title = buildDocumentTitle({
        kind: 'list',
        collectionName: activeCollection.manifest.name,
      });
      return;
    }
    if (view.kind === 'detail' && activeCollection) {
      document.title = buildDocumentTitle({
        kind: 'detail',
        collectionName: activeCollection.manifest.name,
        recordId: view.recordId,
      });
      return;
    }
    document.title = buildDocumentTitle({ kind: 'launcher' });
  }, [archive, view, activeCollection]);

  if (!archive) {
    return (
      <ArchiveLauncher
        isOfflineBuild={isOfflineBuild}
        isLoading={isLoading}
        isDownloadingSample={isDownloadingSample}
        error={launcherError}
        onOpenZipFile={handleOpenZipFile}
        onOpenDirectoryHandle={handleOpenDirectoryHandle}
        onOpenFileList={handleOpenFileList}
        onOpenSample={handleOpenSample}
        onDownloadSampleZip={handleDownloadSampleZip}
        supportsDirectoryPicker={supportsDirectoryPicker}
      />
    );
  }

  const verificationReport = fullVerification ?? archive.startupVerification;

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      {/* トップバー */}
      <header className="sticky top-0 z-20 border-b border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <HeritaLogo className="h-5 shrink-0" />
            <Separator orientation="vertical" className="h-4" />
            <span className="truncate text-body-sm text-muted-foreground">
              {archive.source.label}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isOfflineBuild ? (
              <Badge variant="success">
                <WifiOff />
                オフライン版
              </Badge>
            ) : (
              <Button variant="ghost" size="sm" asChild>
                <a href="./downloads/herita-viewer.html" download="herita-viewer.html">
                  <Download data-icon="inline-start" />
                  オフライン版
                </a>
              </Button>
            )}

            <button
              type="button"
              onClick={() => replaceView({ kind: 'overview' })}
              className="rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring cursor-pointer"
            >
              <Badge
                variant={
                  verificationReport.status === 'tampered'
                    ? 'destructive'
                    : verificationReport.status === 'incomplete'
                      ? 'warning'
                      : 'success'
                }
              >
                {verificationReport.status === 'tampered' ? <ShieldAlert /> : <CheckCircle2 />}
                {MESSAGES.verification[verificationReport.status]}
              </Badge>
            </button>

            <Button
              variant={view.kind === 'overview' ? 'secondary' : 'outline'}
              size="sm"
              onClick={() => replaceView({ kind: 'overview' })}
            >
              <Info data-icon="inline-start" />
              概要・検証
            </Button>

            <Button variant="ghost" size="sm" onClick={handleCloseArchive}>
              <X data-icon="inline-start" />
              閉じる
            </Button>
          </div>
        </div>
      </header>

      <div className="flex flex-1 flex-col md:flex-row">
        {/* 左サイドバー: 収録コレクション一覧 */}
        <aside className="w-full shrink-0 border-b border-border bg-card px-3 py-4 md:w-64 md:border-b-0 md:border-r">
          <div className="flex flex-col gap-6">
            <div className="flex flex-col gap-1">
              <p className="px-2 pb-1 text-caption font-semibold text-muted-foreground">
                収録コレクション ({archive.getCollections().length})
              </p>
              <nav aria-label="収録コレクション" className="flex flex-col gap-1">
                {archive.getCollections().map((col) => {
                  const isActive =
                    (view.kind === 'list' || view.kind === 'detail') &&
                    view.archiveCollectionId === col.manifest.archiveCollectionId;
                  return (
                    <button
                      key={col.manifest.archiveCollectionId}
                      type="button"
                      onClick={() =>
                        replaceView(
                          {
                            kind: 'list',
                            archiveCollectionId: col.manifest.archiveCollectionId,
                          },
                          true
                        )
                      }
                      className={cn(
                        'flex w-full items-center justify-between gap-2 rounded-sm px-2.5 py-2 text-left text-body-sm transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring cursor-pointer',
                        isActive
                          ? 'bg-info-surface font-semibold text-info'
                          : 'text-foreground hover:bg-muted'
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Database className="size-4 shrink-0 opacity-80" />
                        <span className="truncate">{col.manifest.name}</span>
                      </span>
                      <span
                        className={cn(
                          'shrink-0 text-caption tabular-nums',
                          isActive ? 'text-info' : 'text-muted-foreground'
                        )}
                      >
                        {col.manifest.exportedRecordCount.toLocaleString()}
                      </span>
                    </button>
                  );
                })}
              </nav>
            </div>

            {archive.manifest.excludedCollections.length > 0 ? (
              <div className="flex flex-col gap-1">
                <p className="px-2 pb-1 text-caption font-semibold text-muted-foreground">
                  未収録の関連コレクション ({archive.manifest.excludedCollections.length})
                </p>
                <div className="flex flex-col gap-1 px-2 text-caption text-muted-foreground">
                  {archive.manifest.excludedCollections.map((ex) => (
                    <div
                      key={`${ex.sourceCollectionId}-${ex.reason}`}
                      className="flex items-center gap-1.5 truncate"
                    >
                      <FolderClosed className="size-3.5 shrink-0 opacity-70" />
                      <span className="truncate">
                        {ex.name ?? `コレクション #${ex.sourceCollectionId}`}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </aside>

        {/* メインエリア */}
        <main className="min-w-0 flex-1 px-4 py-6 sm:px-8 sm:py-8">
          {verificationReport.status === 'tampered' ? (
            <Alert variant="destructive" className="mb-6">
              <ShieldAlert />
              <div className="flex flex-col gap-1">
                <AlertTitle>整合性チェックで改変・破損を検出しました</AlertTitle>
                <AlertDescription>
                  「概要・検証」タブで不一致ファイルを確認してください。表示内容は改変されている可能性があります。
                </AlertDescription>
              </div>
            </Alert>
          ) : null}

          {archive.formatVariant !== 'v1' && view.kind !== 'overview' ? (
            <Alert variant="default" className="mb-6">
              <ArrowRightLeft />
              <div className="flex flex-1 flex-col gap-2">
                <AlertTitle>
                  {archive.formatVariant === 'legacy-v1-apps'
                    ? '旧プロトタイプ形式を互換モードで表示しています'
                    : '旧 v1.0.0 中間形式を互換モードで表示しています'}
                </AlertTitle>
                <AlertDescription className="flex flex-col gap-2">
                  <p>
                    閲覧・検索・出力はそのまま利用できます。元ファイルを変更せず、現行 v1.1.0 形式の
                    ZIP として保存し直すこともできます。
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleMigrateLegacyArchive}
                      disabled={isMigrating || verificationReport.status !== 'valid'}
                    >
                      {isMigrating ? (
                        <>
                          <Loader2 className="animate-spin" data-icon="inline-start" />
                          変換・検証中...
                        </>
                      ) : (
                        <>
                          <ArrowRightLeft data-icon="inline-start" />
                          現行 v1.1.0 形式で ZIP 保存
                        </>
                      )}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => replaceView({ kind: 'overview' })}
                    >
                      概要・検証で詳細を見る
                    </Button>
                  </div>
                  {migrationSuccess ? (
                    <p className="text-caption text-foreground">
                      変換済み ZIP（
                      <code className="font-mono text-code">{migrationSuccess.fileName}</code>・
                      <span className="tabular-nums">{formatBytes(migrationSuccess.bytes)}</span>
                      ）を保存しました。
                    </p>
                  ) : null}
                  {migrationError ? (
                    <p className="text-caption text-destructive">
                      {migrationError.title} — 詳細は「概要・検証」を確認してください。
                    </p>
                  ) : verificationReport.status !== 'valid' ? (
                    <p className="text-caption text-muted-foreground">
                      整合性に問題があるためブラウザでの変換は無効です。詳細は「概要・検証」を確認してください。
                    </p>
                  ) : null}
                </AlertDescription>
              </div>
            </Alert>
          ) : null}

          {view.kind === 'overview' ? (
            <ArchiveOverview
              archive={archive}
              fullVerification={fullVerification}
              isVerifying={isVerifying}
              verificationProgress={verificationProgress}
              onRunFullVerify={handleRunFullVerify}
              onCancelFullVerify={abortFullVerification}
              onSelectCollection={(archiveCollectionId) => {
                replaceView({ kind: 'list', archiveCollectionId }, true);
              }}
              isMigrating={isMigrating}
              migrationSuccess={migrationSuccess}
              migrationError={migrationError}
              onMigrateArchive={handleMigrateLegacyArchive}
            />
          ) : view.kind === 'list' && activeCollection ? (
            <div className="flex flex-col gap-6">
              <PageHeading
                eyebrow={`COLLECTION · ${activeCollection.manifest.archiveCollectionId} · SRC #${activeCollection.manifest.sourceCollectionId}`}
                title={activeCollection.manifest.name}
                badges={
                  activeCollection.manifest.isRoot ||
                  activeCollection.manifest.status !== 'complete_for_scope' ? (
                    <>
                      {activeCollection.manifest.isRoot ? (
                        <Badge variant="outline">起点</Badge>
                      ) : null}
                      {activeCollection.manifest.status !== 'complete_for_scope' ? (
                        <Badge variant="warning">
                          <AlertTriangle />
                          {MESSAGES.scopeStatus[activeCollection.manifest.status]}
                        </Badge>
                      ) : null}
                    </>
                  ) : undefined
                }
              />

              {activeTableState ? (
                <RecordTable
                  key={`${archive.manifest.archiveId}:${activeCollection.manifest.archiveCollectionId}`}
                  collection={activeCollection}
                  timezone={archive.manifest.timezone}
                  locale={archive.manifest.locale}
                  state={activeTableState}
                  onStateChange={handleActiveTableStateChange}
                  onSelectRecord={handleSelectRecordFromList}
                />
              ) : null}
            </div>
          ) : view.kind === 'detail' && activeCollection && activeRecord ? (
            <RecordDetail
              archive={archive}
              collection={activeCollection}
              record={activeRecord}
              canGoBack={history.length > 0}
              onGoBack={handleGoBack}
              onNavigateRecord={handleNavigateRecord}
              onPreviewAttachment={handlePreviewAttachment}
            />
          ) : (
            <Alert variant="warning">
              <AlertTriangle />
              <AlertDescription>
                選択されたコレクションまたはレコードが見つかりません。
              </AlertDescription>
            </Alert>
          )}
        </main>
      </div>

      <AttachmentPreviewDialog
        archive={archive}
        archiveCollectionId={previewTarget?.archiveCollectionId ?? ''}
        attachment={previewTarget?.attachment ?? null}
        onClose={handleClosePreview}
      />
    </div>
  );
};
