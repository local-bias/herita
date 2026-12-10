import {
  AlertTriangle,
  Download,
  FileArchive,
  FolderOpen,
  Lock,
  Play,
  ShieldCheck,
  WifiOff,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { HeritaConceptDiagram } from '@/components/herita-concept-diagram.tsx';
import { HeritaLogo } from '@/components/herita-logo.tsx';
import { HeritaPositioning } from '@/components/herita-positioning.tsx';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert.tsx';
import { Badge } from '@/components/ui/badge.tsx';
import { Button } from '@/components/ui/button.tsx';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card.tsx';
import { BRAND, MESSAGES } from '@/lib/messages.ts';
import { cn } from '@/lib/utils.ts';

export type ArchiveLauncherProps = {
  isOfflineBuild: boolean;
  isLoading: boolean;
  isDownloadingSample: boolean;
  error: { title: string; message: string } | null;
  onOpenZipFile: (file: File) => void;
  onOpenDirectoryHandle: () => void;
  onOpenFileList: (files: FileList) => void;
  onOpenSample: () => void;
  onDownloadSampleZip: () => void;
  supportsDirectoryPicker: boolean;
};

export const ArchiveLauncher = ({
  isOfflineBuild,
  isLoading,
  isDownloadingSample,
  error,
  onOpenZipFile,
  onOpenDirectoryHandle,
  onOpenFileList,
  onOpenSample,
  onDownloadSampleZip,
  supportsDirectoryPicker,
}: ArchiveLauncherProps) => {
  const zipInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);

  const handleDrop = (e: React.DragEvent<HTMLFieldSetElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      onOpenZipFile(file);
    }
  };

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center">
            <HeritaLogo className="h-6" />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isOfflineBuild ? (
              <Badge variant="success">
                <WifiOff aria-hidden="true" />
                {MESSAGES.offlineBadge}
              </Badge>
            ) : (
              <Button variant="outline" size="sm" asChild>
                <a href="./downloads/herita-viewer.html" download="herita-viewer.html">
                  <Download data-icon="inline-start" aria-hidden="true" />
                  {MESSAGES.downloadOfflineHtml}
                </a>
              </Button>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-10 px-4 pb-16 sm:gap-12 sm:px-6">
        <section className="flex flex-col pt-8 sm:pt-12">
          <h1 className="sr-only">{MESSAGES.defaultTitle}</h1>
          <p className="hr-heading__eyebrow">
            <span className="hr-heading__rule" aria-hidden="true" />
            <span>HERITA</span>
          </p>
          <p className="max-w-[44em] text-body text-muted-foreground">{MESSAGES.conceptLead}</p>
          <HeritaConceptDiagram />
        </section>

        {error ? (
          <Alert variant="destructive">
            <AlertTriangle aria-hidden="true" />
            <div className="flex flex-col gap-1">
              <AlertTitle>{error.title}</AlertTitle>
              <AlertDescription>{error.message}</AlertDescription>
            </div>
          </Alert>
        ) : null}

        <section className="flex flex-col gap-4">
          <h2 className="sr-only">アーカイブの読み込み</h2>
          <Card>
            <CardHeader>
              <CardTitle>アーカイブを開く</CardTitle>
              <CardDescription>
                ZIPファイル（無圧縮STOREの場合は大容量添付をメモリ展開せずオンデマンド読込）または展開済みフォルダを選択してください。
              </CardDescription>
            </CardHeader>
            <CardContent>
              <fieldset
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={handleDrop}
                className={cn(
                  'm-0 flex min-w-0 flex-col items-center justify-center gap-4 rounded-md border border-dashed px-6 py-10 text-center transition-colors',
                  isDragging
                    ? 'border-primary bg-info-surface'
                    : 'border-border-strong bg-background'
                )}
              >
                <legend className="sr-only">アーカイブファイルドロップ領域</legend>
                <FileArchive className="size-8 text-muted-foreground" aria-hidden="true" />
                <div className="flex flex-col gap-1">
                  <p className="text-body font-semibold text-foreground">{MESSAGES.dropHint}</p>
                  <p className="text-caption text-muted-foreground">
                    対応形式: herita アーカイブ仕様 v1.x（manifest.json + records.sqlite）
                  </p>
                </div>

                <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
                  <Button disabled={isLoading} onClick={() => zipInputRef.current?.click()}>
                    <FileArchive data-icon="inline-start" aria-hidden="true" />
                    {isLoading ? '読み込み中...' : MESSAGES.openZip}
                  </Button>

                  <Button
                    variant="outline"
                    disabled={isLoading}
                    onClick={() => {
                      if (supportsDirectoryPicker) {
                        onOpenDirectoryHandle();
                      } else {
                        folderInputRef.current?.click();
                      }
                    }}
                  >
                    <FolderOpen data-icon="inline-start" aria-hidden="true" />
                    {MESSAGES.openFolder}
                  </Button>

                  <Button variant="ghost" disabled={isLoading} onClick={onOpenSample}>
                    <Play data-icon="inline-start" aria-hidden="true" />
                    {MESSAGES.trySample}
                  </Button>
                </div>

                <input
                  ref={zipInputRef}
                  type="file"
                  accept=".zip,application/zip"
                  className="sr-only"
                  aria-label="ZIPファイルを選択"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) onOpenZipFile(file);
                    e.target.value = '';
                  }}
                />
                <input
                  ref={folderInputRef}
                  type="file"
                  multiple
                  webkitdirectory=""
                  className="sr-only"
                  aria-label="展開済みアーカイブフォルダを選択"
                  onChange={(e) => {
                    if (e.target.files && e.target.files.length > 0) {
                      onOpenFileList(e.target.files);
                    }
                    e.target.value = '';
                  }}
                />
              </fieldset>
            </CardContent>
            <CardFooter className="grid items-start gap-6 py-6 sm:grid-cols-2">
              <div className="flex items-start gap-3">
                <Lock className="mt-0.5 size-5 shrink-0 text-primary" aria-hidden="true" />
                <div className="flex flex-col gap-1">
                  <p className="text-body-sm font-semibold text-foreground">
                    外部送信ゼロ・ブラウザ内処理
                  </p>
                  <p className="text-caption text-muted-foreground">{MESSAGES.privacyNotice}</p>
                </div>
              </div>
              <div className="flex items-start gap-3">
                <ShieldCheck className="mt-0.5 size-5 shrink-0 text-primary" aria-hidden="true" />
                <div className="flex flex-col gap-1">
                  <p className="text-body-sm font-semibold text-foreground">
                    整合性検証と安全な閲覧
                  </p>
                  <p className="text-caption text-muted-foreground">
                    SHA-256チェックサムによる破損・改変検出、危険なHTML/SVG添付の実行遮断、コピー済みルックアップ原値の保全を行います。
                  </p>
                </div>
              </div>
            </CardFooter>
          </Card>
        </section>

        <HeritaPositioning />

        <section className="flex flex-col gap-4">
          <h2 className="text-heading-2 text-foreground">
            {isOfflineBuild ? 'サンプルデータ' : 'オフライン配布・サンプルデータ'}
          </h2>
          <div className={cn('grid gap-4', !isOfflineBuild && 'sm:grid-cols-2')}>
            {!isOfflineBuild ? (
              <Card className="flex flex-col justify-between">
                <CardHeader>
                  <CardTitle>単一 HTML オフライン版</CardTitle>
                  <CardDescription>
                    JS・CSS・SQLite WASM を 1 ファイル（herita-viewer.html）に同梱しています。
                    ダウンロードしてダブルクリックするだけで、インターネット接続のない環境でもそのまま閲覧できます。
                  </CardDescription>
                </CardHeader>
                <CardFooter>
                  <Button variant="outline" size="sm" asChild>
                    <a href="./downloads/herita-viewer.html" download="herita-viewer.html">
                      <Download data-icon="inline-start" aria-hidden="true" />
                      {MESSAGES.downloadOfflineHtml}
                    </a>
                  </Button>
                </CardFooter>
              </Card>
            ) : null}

            <Card className="flex flex-col justify-between">
              <CardHeader>
                <CardTitle>サンプルアーカイブ（3アプリ連携）</CardTitle>
                <CardDescription>
                  案件管理・顧客マスタ・見積管理の関連付け、ルックアップ原値保持、添付ファイルを含むデモ用アーカイブです。
                  手元のアーカイブがなくても今すぐ試せるほか、オフライン版や CLI・MCP の動作確認用に
                  ZIP として保存できます。
                </CardDescription>
              </CardHeader>
              <CardFooter className="flex-wrap">
                <Button size="sm" disabled={isLoading} onClick={onOpenSample}>
                  <Play data-icon="inline-start" aria-hidden="true" />
                  {MESSAGES.trySample}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={isDownloadingSample}
                  onClick={onDownloadSampleZip}
                >
                  <Download data-icon="inline-start" aria-hidden="true" />
                  {isDownloadingSample ? '生成中...' : MESSAGES.downloadSampleZip}
                </Button>
              </CardFooter>
            </Card>
          </div>
        </section>

        <Alert variant="warning">
          <AlertTriangle aria-hidden="true" />
          <div className="flex flex-col gap-1">
            <AlertTitle>法定保存要件について</AlertTitle>
            <AlertDescription>{MESSAGES.legalNotice}</AlertDescription>
          </div>
        </Alert>
      </main>

      <footer className="border-t border-border bg-card">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-4 px-4 py-5 text-caption text-muted-foreground sm:px-6">
          <p className="m-0">
            <span className="font-semibold text-foreground">{BRAND.name}</span>
          </p>
        </div>
      </footer>
    </div>
  );
};
