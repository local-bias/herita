import type { StoredAttachment } from '@herita/archive-core';
import { isSafeExternalUrl } from '@herita/archive-format';
import { ExternalLink, FileText, Paperclip } from 'lucide-react';
import { Badge } from '@/components/ui/badge.tsx';
import { Button } from '@/components/ui/button.tsx';
import { classifyAttachmentPreview, formatBytes } from '@/lib/attachment-safety.ts';

const extractDisplayHost = (url: string): string | null => {
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
};

export const AttachmentList = ({
  attachments,
  onPreview,
}: {
  attachments: readonly StoredAttachment[];
  onPreview: (attachment: StoredAttachment) => void;
}) => {
  if (attachments.length === 0) {
    return <span className="text-body-sm text-muted-foreground">—</span>;
  }

  return (
    <ul className="flex flex-col gap-1.5">
      {attachments.map((att) => {
        const previewKind = classifyAttachmentPreview(att.originalName, att.mimeType);
        const canOpen = att.status === 'saved' && att.archivePath !== null;
        const isExternal = att.status === 'external';
        const hasSafeExternalUrl =
          isExternal && typeof att.externalUrl === 'string' && isSafeExternalUrl(att.externalUrl);
        const hasUnsafeExternalUrl =
          isExternal && typeof att.externalUrl === 'string' && !hasSafeExternalUrl;
        const externalHost = hasSafeExternalUrl ? extractDisplayHost(att.externalUrl!) : null;

        return (
          <li
            key={att.attachmentId}
            className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-border bg-card px-3 py-2 text-body-sm"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              {isExternal ? (
                <ExternalLink className="size-4 shrink-0 text-muted-foreground" />
              ) : previewKind === 'download-only' ? (
                <FileText className="size-4 shrink-0 text-muted-foreground" />
              ) : (
                <Paperclip className="size-4 shrink-0 text-primary" />
              )}
              <span className="truncate text-foreground">{att.originalName}</span>
              {att.sizeBytes !== null ? (
                <span className="shrink-0 text-caption tabular-nums text-muted-foreground">
                  ({formatBytes(att.sizeBytes)})
                </span>
              ) : null}
            </div>
            <div className="flex items-center gap-1.5">
              {isExternal ? (
                <>
                  <Badge variant="outline">外部リンク</Badge>
                  {hasSafeExternalUrl ? (
                    <a
                      href={att.externalUrl!}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="hr-link inline-flex items-center gap-1 text-caption font-semibold"
                    >
                      <span>
                        {externalHost ? `外部リンクを開く (${externalHost})` : '外部リンクを開く'}
                      </span>
                      <ExternalLink className="size-3" />
                    </a>
                  ) : hasUnsafeExternalUrl ? (
                    <Badge variant="destructive">不正なURL（遮断）</Badge>
                  ) : null}
                </>
              ) : att.status !== 'saved' ? (
                <Badge variant={att.status === 'failed' ? 'destructive' : 'secondary'}>
                  {att.status === 'failed' ? '取得失敗' : '未収録'}
                </Badge>
              ) : null}
              {canOpen ? (
                <Button variant="outline" size="sm" onClick={() => onPreview(att)}>
                  {previewKind === 'download-only' ? '検証して保存' : 'プレビュー / 保存'}
                </Button>
              ) : null}
            </div>
          </li>
        );
      })}
    </ul>
  );
};
