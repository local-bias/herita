import type { OpenedArchive, StoredAttachment } from '@herita/archive-core';
import { useEffect, useRef } from 'react';
import {
  classifyAttachmentPreview,
  readAttachmentCached,
  verifyAttachmentMagicBytes,
} from '@/lib/attachment-safety.ts';
import { renderSanitizedRichText } from '@/lib/html-sanitizer.ts';
import { renderMarkdownToSafeHtml } from '@/lib/markdown-renderer.ts';

export type InlineAttachmentContext = {
  archive: OpenedArchive;
  archiveCollectionId: string;
  /** 対象レコードに紐づく添付一覧（他レコードの添付解決を遮断するための境界） */
  recordAttachments: readonly StoredAttachment[];
  onPreviewAttachment?: (attachment: StoredAttachment) => void;
};

const SAFE_IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

const SAFE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

const resolveSafeImageMime = (att: StoredAttachment): string => {
  const mime = (att.mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (mime === 'image/jpg') return 'image/jpeg';
  if (SAFE_IMAGE_MIMES.has(mime)) return mime;
  const dot = att.originalName.lastIndexOf('.');
  const ext = dot > 0 ? att.originalName.slice(dot + 1).toLowerCase() : '';
  return SAFE_IMAGE_MIME_BY_EXT[ext] ?? 'application/octet-stream';
};

const toBlobBuffer = (bytes: Uint8Array): ArrayBuffer => {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
};

const statusLabel = (status: StoredAttachment['status']): string => {
  switch (status) {
    case 'failed':
      return '取得失敗';
    case 'external':
      return '外部リンク';
    default:
      return '未収録';
  }
};

export const SanitizedHtml = ({
  html,
  markdown = false,
  inlineAttachments,
}: {
  html: string;
  markdown?: boolean;
  inlineAttachments?: InlineAttachmentContext;
}) => {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const preparedHtml = markdown ? renderMarkdownToSafeHtml(html) : html;
    renderSanitizedRichText(el, preparedHtml, {
      allowInlineAttachments: Boolean(inlineAttachments),
    });

    if (!inlineAttachments) return;

    let cancelled = false;
    const createdBlobUrls: string[] = [];
    const controller = new AbortController();
    const attachmentById = new Map(
      inlineAttachments.recordAttachments.map((att) => [att.attachmentId, att])
    );

    // インライン添付リンク（`herita-attachment://<id>` の <a> → <button>）を接続
    const linkButtons = el.querySelectorAll<HTMLButtonElement>('button[data-herita-inline-link]');
    for (const btn of linkButtons) {
      const id = btn.getAttribute('data-herita-inline-link') ?? '';
      const att = attachmentById.get(id);
      if (!att) {
        btn.disabled = true;
        btn.classList.add('opacity-60', 'cursor-not-allowed', 'no-underline');
        btn.title = '添付ファイルが見つかりません（別レコードまたは未登録）';
        continue;
      }
      if (att.status !== 'saved' || att.archivePath === null) {
        btn.disabled = true;
        btn.classList.add('opacity-60', 'cursor-not-allowed', 'no-underline');
        btn.title = `添付は${statusLabel(att.status)}のためプレビューできません`;
        continue;
      }
      if (inlineAttachments.onPreviewAttachment) {
        const handler = inlineAttachments.onPreviewAttachment;
        btn.addEventListener(
          'click',
          () => {
            handler(att);
          },
          { signal: controller.signal }
        );
      }
    }

    // インライン画像プレースホルダーを同一レコード境界・SHA-256 検証・マジックバイト検証付きで解決
    const imgPlaceholders = el.querySelectorAll<HTMLSpanElement>('span[data-herita-inline-img]');
    const resolveImagePlaceholder = async (placeholder: HTMLSpanElement) => {
      const id = placeholder.getAttribute('data-herita-inline-img') ?? '';
      const alt = placeholder.getAttribute('data-herita-alt') ?? '';
      const att = attachmentById.get(id);
      if (!att) {
        placeholder.textContent = `[画像未収録: ${alt || id}]`;
        return;
      }
      if (att.status !== 'saved' || att.archivePath === null) {
        placeholder.textContent = `[画像（${statusLabel(att.status)}）: ${alt || att.originalName}]`;
        return;
      }
      const kind = classifyAttachmentPreview(att.originalName, att.mimeType);
      if (kind !== 'image') {
        placeholder.textContent = `[プレビュー不可の添付: ${att.originalName}]`;
        return;
      }
      try {
        const res = await readAttachmentCached(
          inlineAttachments.archive,
          inlineAttachments.archiveCollectionId,
          att
        );
        if (cancelled) return;
        if (!res.verified) {
          placeholder.textContent = `[整合性エラー（表示拒否）: ${att.originalName}]`;
          return;
        }
        if (!verifyAttachmentMagicBytes('image', res.bytes)) {
          placeholder.textContent = `[画像形式検証エラー（表示拒否）: ${att.originalName}]`;
          return;
        }
        const blob = new Blob([toBlobBuffer(res.bytes)], { type: resolveSafeImageMime(att) });
        const url = URL.createObjectURL(blob);
        if (cancelled) {
          URL.revokeObjectURL(url);
          return;
        }
        createdBlobUrls.push(url);
        const img = placeholder.ownerDocument.createElement('img');
        img.src = url;
        img.alt = alt || att.originalName;
        img.className = 'my-2 max-h-96 max-w-full rounded-sm border border-border object-contain';
        placeholder.removeAttribute('class');
        placeholder.replaceChildren(img);
      } catch {
        if (!cancelled) {
          placeholder.textContent = `[画像読み込みエラー: ${alt || att.originalName}]`;
        }
      }
    };

    for (const placeholder of imgPlaceholders) {
      void resolveImagePlaceholder(placeholder);
    }

    return () => {
      cancelled = true;
      controller.abort();
      for (const url of createdBlobUrls) {
        URL.revokeObjectURL(url);
      }
    };
  }, [html, markdown, inlineAttachments]);

  return <div ref={containerRef} className="herita-richtext text-foreground" />;
};
