import type { OpenedArchive, ReadAttachmentResult, StoredAttachment } from '@herita/archive-core';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileWarning,
  Loader2,
  ShieldAlert,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert.tsx';
import { Badge } from '@/components/ui/badge.tsx';
import { Button } from '@/components/ui/button.tsx';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/primitives.tsx';
import {
  type AttachmentPreviewKind,
  classifyAttachmentPreview,
  formatBytes,
  triggerBlobDownload,
  verifyAttachmentMagicBytes,
} from '@/lib/attachment-safety.ts';

const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;

export const AttachmentPreviewDialog = ({
  archive,
  archiveCollectionId,
  attachment,
  onClose,
}: {
  archive: OpenedArchive;
  archiveCollectionId: string;
  attachment: StoredAttachment | null;
  onClose: () => void;
}) => {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<ReadAttachmentResult | null>(null);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [textPreview, setTextPreview] = useState<string | null>(null);
  const [effectiveKind, setEffectiveKind] = useState<AttachmentPreviewKind>('download-only');
  const [magicMismatch, setMagicMismatch] = useState(false);

  useEffect(() => {
    if (!attachment) {
      setLoaded(null);
      setError(null);
      setObjectUrl(null);
      setTextPreview(null);
      setEffectiveKind('download-only');
      setMagicMismatch(false);
      return;
    }

    let cancelled = false;
    let createdUrl: string | null = null;

    setLoading(true);
    setError(null);
    setLoaded(null);
    setObjectUrl(null);
    setTextPreview(null);
    setMagicMismatch(false);

    archive
      .readAttachment(archiveCollectionId, attachment)
      .then((res) => {
        if (cancelled) return;
        setLoaded(res);

        // SHA-256 検証に失敗したファイルは安全のためインラインプレビューを行わない
        if (!res.verified) {
          setEffectiveKind('download-only');
          return;
        }

        const kind = classifyAttachmentPreview(attachment.originalName, attachment.mimeType);
        if ((kind === 'image' || kind === 'pdf') && !verifyAttachmentMagicBytes(kind, res.bytes)) {
          setMagicMismatch(true);
          setEffectiveKind('download-only');
          return;
        }

        setEffectiveKind(kind);

        if (kind === 'image' || kind === 'pdf') {
          const copy = new Uint8Array(res.bytes.byteLength);
          copy.set(res.bytes);
          const mime =
            kind === 'pdf'
              ? 'application/pdf'
              : (attachment.mimeType ?? 'application/octet-stream');
          const blob = new Blob([copy.buffer], { type: mime });
          createdUrl = URL.createObjectURL(blob);
          setObjectUrl(createdUrl);
        } else if (kind === 'text') {
          const slice =
            res.bytes.byteLength > MAX_TEXT_PREVIEW_BYTES
              ? res.bytes.subarray(0, MAX_TEXT_PREVIEW_BYTES)
              : res.bytes;
          const decoded = new TextDecoder('utf-8', { fatal: false }).decode(slice);
          setTextPreview(
            res.bytes.byteLength > MAX_TEXT_PREVIEW_BYTES
              ? `${decoded}\n\n...（先頭 512 KB のみ表示しています。全体を確認するには保存してください）`
              : decoded
          );
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [archive, archiveCollectionId, attachment]);

  if (!attachment) return null;

  return (
    <Dialog open={attachment !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle className="truncate">{attachment.originalName}</DialogTitle>
          <DialogDescription className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-code">{attachment.mimeType ?? '種別不明'}</span>
            <span>/</span>
            <span className="tabular-nums">
              {formatBytes(loaded?.bytes.byteLength ?? attachment.sizeBytes)}
            </span>
            {loaded ? (
              loaded.verified ? (
                <Badge variant="success">
                  <CheckCircle2 />
                  SHA-256 検証済み
                </Badge>
              ) : (
                <Badge variant="destructive">
                  <ShieldAlert />
                  ハッシュ不一致
                </Badge>
              )
            ) : null}
          </DialogDescription>
        </DialogHeader>

        {error ? (
          <Alert variant="destructive">
            <AlertTriangle />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}

        {loaded && !loaded.verified ? (
          <Alert variant="destructive">
            <ShieldAlert />
            <div className="flex flex-col gap-1">
              <AlertTitle>ファイルの改変・破損を検出しました</AlertTitle>
              <AlertDescription>{loaded.mismatchReason}</AlertDescription>
            </div>
          </Alert>
        ) : null}

        <div className="min-h-40 flex-1 overflow-auto rounded-md border border-border bg-background p-4">
          {loading ? (
            <div className="flex h-48 items-center justify-center gap-2 text-body-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              添付ファイルを読み込み・SHA-256 検証中...
            </div>
          ) : loaded ? (
            !loaded.verified ? (
              <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
                <ShieldAlert className="size-8 text-destructive" />
                <p className="text-heading-3 text-foreground">
                  整合性検証に失敗したためインラインプレビューを停止しました
                </p>
                <p className="max-w-md text-body-sm text-muted-foreground">
                  ファイルが改変・破損している可能性があります。必要な場合のみ内容を確認の上で保存してください。
                </p>
              </div>
            ) : effectiveKind === 'image' && objectUrl ? (
              <div className="flex justify-center">
                <img
                  src={objectUrl}
                  alt={attachment.originalName}
                  className="max-h-[60vh] max-w-full rounded-sm object-contain"
                />
              </div>
            ) : effectiveKind === 'text' && textPreview !== null ? (
              <pre className="whitespace-pre-wrap break-words font-mono text-code text-foreground">
                {textPreview}
              </pre>
            ) : effectiveKind === 'pdf' && objectUrl ? (
              <object
                data={objectUrl}
                type="application/pdf"
                className="h-[62vh] w-full rounded-sm border border-border"
              >
                <div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-body-sm text-muted-foreground">
                  <p>このブラウザでは PDF のインライン表示に対応していません。</p>
                  <p className="text-caption">下のボタンからファイルを保存してご確認ください。</p>
                </div>
              </object>
            ) : (
              <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
                <FileWarning className="size-8 text-muted-foreground" />
                <p className="text-heading-3 text-foreground">
                  {magicMismatch
                    ? 'ファイル形式のヘッダが一致しないためプレビューを停止しました'
                    : '安全のためインライン表示を無効にしています'}
                </p>
                <p className="max-w-md text-body-sm text-muted-foreground">
                  HTML・SVG・Office文書・実行可能ファイル等はブラウザ上で実行せず、明示的に保存して確認する設計です。
                </p>
              </div>
            )
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="truncate font-mono text-caption text-muted-foreground">
            {loaded ? `SHA-256: ${loaded.actualSha256}` : null}
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={onClose}>
              閉じる
            </Button>
            {loaded ? (
              <Button
                size="sm"
                onClick={() =>
                  triggerBlobDownload(
                    loaded.bytes,
                    attachment.originalName,
                    'application/octet-stream'
                  )
                }
              >
                <Download data-icon="inline-start" />
                ファイルを保存
              </Button>
            ) : null}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};
