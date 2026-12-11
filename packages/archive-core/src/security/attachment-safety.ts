export type AttachmentPreviewKind = 'image' | 'text' | 'pdf' | 'download-only';

const SAFE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
]);
const SAFE_IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);

const SAFE_TEXT_MIMES = new Set([
  'text/plain',
  'text/csv',
  'text/tab-separated-values',
  'text/markdown',
  'application/json',
]);
const SAFE_TEXT_EXTS = new Set(['txt', 'csv', 'tsv', 'json', 'md', 'log']);

const DANGEROUS_EXTS = new Set([
  'html',
  'htm',
  'shtml',
  'xhtml',
  'xht',
  'mht',
  'mhtml',
  'svg',
  'svgz',
  'xml',
  'xsl',
  'xslt',
  'js',
  'mjs',
  'cjs',
  'hta',
  'vbs',
  'vbe',
  'wsf',
  'wsh',
  'exe',
  'bat',
  'cmd',
  'sh',
  'ps1',
  'msi',
  'dmg',
  'pkg',
  'jar',
  'swf',
  'scr',
  'com',
  'pif',
  'lnk',
  'reg',
  'php',
  'phtml',
  'jsp',
  'asp',
  'aspx',
]);

const isTrailingNoiseChar = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return ch === '.' || code <= 0x20 || code === 0x7f || /\s/.test(ch);
};

/**
 * ファイル名（ベース名）から末尾のドット・空白・制御文字を線形時間で取り除いた小文字拡張子を抽出する。
 */
export const extractNormalizedAttachmentExtension = (fileName: string): string => {
  const lastSep = Math.max(fileName.lastIndexOf('/'), fileName.lastIndexOf('\\'));
  const baseName = lastSep >= 0 ? fileName.slice(lastSep + 1) : fileName;
  let end = baseName.length;
  while (end > 0 && isTrailingNoiseChar(baseName[end - 1]!)) {
    end -= 1;
  }
  const cleaned = baseName.slice(0, end).trimStart();
  const lastDot = cleaned.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === cleaned.length - 1) return '';
  return cleaned.slice(lastDot + 1).toLowerCase();
};

const normalizeMime = (mimeType: string | null | undefined): string =>
  (mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';

/**
 * プレーンテキスト添付ファイル判定（厳格ホワイトリスト）。
 * MCP のテキスト添付読取など、安全にテキスト復号できる対象のみを許可する。
 */
export const isSafePlainTextAttachment = (
  fileName: string,
  mimeType: string | null | undefined
): boolean => {
  const ext = extractNormalizedAttachmentExtension(fileName);
  const mime = normalizeMime(mimeType);

  if (ext.length > 0) {
    if (!SAFE_TEXT_EXTS.has(ext)) {
      return false;
    }
    return mime === '' || SAFE_TEXT_MIMES.has(mime);
  }

  return SAFE_TEXT_MIMES.has(mime);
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
  const ext = extractNormalizedAttachmentExtension(fileName);
  const mime = normalizeMime(mimeType);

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
