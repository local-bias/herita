export type AttachmentPreviewKind = 'image' | 'text' | 'pdf' | 'download-only';

const SAFE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
]);
const SAFE_IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);

const SAFE_TEXT_MIMES = new Set(['text/plain', 'text/csv', 'text/markdown', 'application/json']);
const SAFE_TEXT_EXTS = new Set(['txt', 'csv', 'tsv', 'json', 'md', 'log']);

const DANGEROUS_EXTS = new Set([
  'html',
  'htm',
  'xhtml',
  'svg',
  'svgz',
  'xml',
  'js',
  'mjs',
  'cjs',
  'exe',
  'bat',
  'cmd',
  'sh',
  'ps1',
  'msi',
  'dmg',
  'pkg',
]);

const getExtension = (fileName: string): string => {
  const lastDot = fileName.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === fileName.length - 1) return '';
  return fileName.slice(lastDot + 1).toLowerCase();
};

/**
 * 添付ファイルのプレビュー可否を MIME タイプと拡張子の両面から安全判定する。
 * - HTML / SVG / 実行可能ファイルは XSS・任意実行を防ぐため常に `download-only` とする
 * - 画像（PNG/JPEG/GIF/WebP）・プレーンテキスト・PDF のみインラインプレビューを許可する
 */
export const classifyAttachmentPreview = (
  fileName: string,
  mimeType: string | null | undefined
): AttachmentPreviewKind => {
  const ext = getExtension(fileName);
  const mime = (mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';

  if (
    DANGEROUS_EXTS.has(ext) ||
    mime === 'text/html' ||
    mime === 'application/xhtml+xml' ||
    mime === 'image/svg+xml' ||
    mime.includes('javascript')
  ) {
    return 'download-only';
  }

  if (SAFE_IMAGE_MIMES.has(mime) || (mime === '' && SAFE_IMAGE_EXTS.has(ext))) {
    return 'image';
  }

  if (mime === 'application/pdf' || (mime === '' && ext === 'pdf')) {
    return 'pdf';
  }

  if (SAFE_TEXT_MIMES.has(mime) || (mime === '' && SAFE_TEXT_EXTS.has(ext))) {
    return 'text';
  }

  return 'download-only';
};

const matchesPrefix = (bytes: Uint8Array, prefix: readonly number[]): boolean => {
  if (bytes.byteLength < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
};

/**
 * インラインプレビュー対象のバイナリ先頭マジックバイトを検証する。
 * 拡張子・MIME偽装ファイルがプレビューされるのを防ぐ。
 */
export const verifyAttachmentMagicBytes = (
  kind: AttachmentPreviewKind,
  bytes: Uint8Array
): boolean => {
  if (kind === 'pdf') {
    // %PDF-
    return matchesPrefix(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d]);
  }
  if (kind === 'image') {
    const isPng = matchesPrefix(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const isJpeg = matchesPrefix(bytes, [0xff, 0xd8, 0xff]);
    const isGif =
      matchesPrefix(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
      matchesPrefix(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
    const isWebp =
      bytes.byteLength >= 12 &&
      matchesPrefix(bytes, [0x52, 0x49, 0x46, 0x46]) &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50;
    return isPng || isJpeg || isGif || isWebp;
  }
  return true;
};

export const formatBytes = (bytes: number | null | undefined): string => {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};

export const triggerBlobDownload = (
  bytes: Uint8Array | string,
  fileName: string,
  mimeType = 'application/octet-stream'
): void => {
  const blobPart: BlobPart =
    typeof bytes === 'string'
      ? bytes
      : bytes.buffer instanceof ArrayBuffer &&
          bytes.byteOffset === 0 &&
          bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer
        : (() => {
            const copy = new Uint8Array(bytes.byteLength);
            copy.set(bytes);
            return copy.buffer;
          })();
  const blob = new Blob([blobPart], { type: mimeType });
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
};
