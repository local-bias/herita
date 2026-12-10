const UNSAFE_FILENAME_CHARS_RE = /[\\/:*?"<>|]/g;
const WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
/** POSIX / macOS (APFS) / Linux (ext4) の単一パスセグメント上限（UTF-8 バイト長） */
export const MAX_ARCHIVE_PATH_SEGMENT_BYTES = 255;
/** プレフィックス（例: `att000001_`）を含めても 255 バイトを十分に下回るサニタイズ上限 */
const MAX_SANITIZED_FILENAME_BYTES = 180;
const MAX_SANITIZED_EXT_BYTES = 32;

const utf8Encoder = new TextEncoder();

const utf8ByteLength = (input: string): number => utf8Encoder.encode(input).byteLength;

/**
 * 文字列を UTF-8 バイト長上限に収まるよう Unicode コードポイント単位で切り詰める（サロゲートペア分断を防止）。
 */
const truncateUtf8ByBytes = (input: string, maxBytes: number): string => {
  if (maxBytes <= 0) return '';
  if (utf8ByteLength(input) <= maxBytes) return input;
  let out = '';
  let used = 0;
  for (const ch of input) {
    const len = utf8ByteLength(ch);
    if (used + len > maxBytes) break;
    out += ch;
    used += len;
  }
  return out;
};

const hasControlChar = (input: string): boolean => {
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
};

const stripControlChars = (input: string): string => {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += input[i];
    }
  }
  return out;
};

const OS_METADATA_BASENAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);

/**
 * macOS Finder や Windows Explorer が展開済みフォルダを閲覧した際に自動生成する OS 補助ファイルかを判定する。
 * 展開ディレクトリ読み込み時に改ざん・未登録ファイルとして誤検知しないために用いる。
 */
export const isOsMetadataPath = (archivePath: string): boolean => {
  const normalized = archivePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return false;
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '__MACOSX')) return true;
  const base = segments[segments.length - 1] ?? '';
  if (base.startsWith('._')) return true;
  return OS_METADATA_BASENAMES.has(base.toLowerCase());
};

export class UnsafeArchivePathError extends Error {
  readonly archivePath: string;

  constructor(archivePath: string, reason: string) {
    super(`Unsafe archive path (${reason}): ${archivePath}`);
    this.name = 'UnsafeArchivePathError';
    this.archivePath = archivePath;
  }
}

/**
 * アーカイブ内の相対パスを検証し、ZIP Slip・制御文字・バックスラッシュ・255 バイト超セグメント等の不正パスを拒否する。
 */
export const assertSafeArchivePath = (archivePath: string): string => {
  if (!archivePath || archivePath.length === 0) {
    throw new UnsafeArchivePathError(archivePath, 'empty path');
  }
  if (hasControlChar(archivePath) || archivePath.includes('\\')) {
    throw new UnsafeArchivePathError(archivePath, 'control char or backslash');
  }
  if (archivePath.startsWith('/') || /^[A-Za-z]:/.test(archivePath)) {
    throw new UnsafeArchivePathError(archivePath, 'must be relative');
  }
  const segments = archivePath.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new UnsafeArchivePathError(archivePath, 'invalid segment');
    }
    if (utf8ByteLength(segment) > MAX_ARCHIVE_PATH_SEGMENT_BYTES) {
      throw new UnsafeArchivePathError(
        archivePath,
        `segment exceeds ${MAX_ARCHIVE_PATH_SEGMENT_BYTES} UTF-8 bytes`
      );
    }
  }
  return archivePath;
};

/**
 * 単一のパスセグメント（コレクションID等）として安全であることを検証する（`/` を禁止）。
 */
export const assertSafeArchiveSegment = (segment: string): string => {
  if (segment.includes('/')) {
    throw new UnsafeArchivePathError(segment, 'segment must not contain "/"');
  }
  return assertSafeArchivePath(segment);
};

/**
 * Windows / macOS などの大文字小文字・Unicode 正規化（NFC/NFD）を区別しないファイルシステム展開時のパス衝突を検出する。
 */
export const assertNoCaseInsensitivePathCollision = (paths: Iterable<string>): void => {
  const seen = new Map<string, string>();
  for (const rawPath of paths) {
    const safePath = assertSafeArchivePath(rawPath);
    const key = safePath.normalize('NFC').toLowerCase();
    const existing = seen.get(key);
    if (existing !== undefined) {
      throw new UnsafeArchivePathError(
        safePath,
        `case-insensitive or normalization path collision with "${existing}"`
      );
    }
    seen.set(key, safePath);
  }
};

const isWindowsReservedName = (name: string): boolean => {
  const firstDot = name.indexOf('.');
  const head = (firstDot >= 0 ? name.slice(0, firstDot) : name).replace(/[. ]+$/, '').trim();
  return WINDOWS_RESERVED_BASENAME_RE.test(head);
};

const guardWindowsReservedStem = (stem: string, maxBytes: number): string => {
  const trimmed = stem.replace(/[. ]+$/, '').trim();
  const safe = isWindowsReservedName(trimmed) ? `_${trimmed}` : trimmed;
  let truncated = truncateUtf8ByBytes(safe, maxBytes)
    .replace(/[. ]+$/, '')
    .trim();
  if (isWindowsReservedName(truncated)) {
    truncated = truncateUtf8ByBytes(`_${truncated}`, maxBytes)
      .replace(/[. ]+$/, '')
      .trim();
  }
  return truncated;
};

/**
 * 添付ファイル・成果物の元ファイル名をアーカイブ内の安全なファイル名へサニタイズする。
 * - Unicode NFC 正規化を行い、macOS/Linux/Windows 間の正規化差異を防ぐ
 * - Windows 予約デバイス名（CON/NUL/COM1 等、複拡張子・連続ドット・切り詰め後を含む）および末尾の `.`・空白を安全化する
 * - UTF-8 バイト長（既定 180 バイト）でコードポイント単位に切り詰め、255 バイト上限超過を防ぐ
 */
export const sanitizeAttachmentFileName = (
  originalName: string,
  maxBytes: number = MAX_SANITIZED_FILENAME_BYTES
): string => {
  const cleaned = stripControlChars(originalName.normalize('NFC'))
    .replace(UNSAFE_FILENAME_CHARS_RE, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'file';
  }

  const lastDot = cleaned.lastIndexOf('.');
  if (lastDot > 0 && lastDot < cleaned.length - 1) {
    const rawExt = cleaned.slice(lastDot).replace(/[. ]+$/, '');
    const ext = truncateUtf8ByBytes(
      rawExt,
      Math.min(MAX_SANITIZED_EXT_BYTES, Math.max(0, maxBytes - 4))
    );
    const extBytes = utf8ByteLength(ext);
    const stemBudget = Math.max(1, maxBytes - extBytes);
    const rawStem = cleaned
      .slice(0, lastDot)
      .replace(/[. ]+$/, '')
      .trim();
    const stem = guardWindowsReservedStem(rawStem || 'file', stemBudget);
    const joined = `${stem || 'file'}${ext}`.replace(/[. ]+$/, '');
    return joined || 'file';
  }

  return guardWindowsReservedStem(cleaned, maxBytes) || 'file';
};

/** コレクションの添付ファイル数がこの件数以上の場合、サブディレクトリへ自動シャーディングする。 */
export const ATTACHMENT_SHARD_THRESHOLD = 1000;
/** シャーディング時の 1 バケットあたり連番件数上限。 */
export const ATTACHMENT_SHARD_BUCKET_SIZE = 1000;

const SEQUENTIAL_ATTACHMENT_ID_RE = /^att(\d+)$/;

/**
 * 添付IDから決定論的なバケットサブディレクトリ名（`000`, `001`, ... または 2 桁 HEX）を求める。
 * 大量添付（1,000 件超）を展開した際に単一ディレクトリへファイルが集中する性能劣化を防ぐ。
 */
export const computeAttachmentShardDir = (attachmentId: string): string => {
  const match = SEQUENTIAL_ATTACHMENT_ID_RE.exec(attachmentId);
  if (match) {
    const seq = Number(match[1]);
    if (Number.isSafeInteger(seq) && seq >= 1) {
      const bucket = Math.floor((seq - 1) / ATTACHMENT_SHARD_BUCKET_SIZE);
      return String(bucket).padStart(3, '0');
    }
  }
  let hash = 0x811c9dc5;
  for (let i = 0; i < attachmentId.length; i++) {
    hash ^= attachmentId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return ((hash >>> 0) % 256).toString(16).padStart(2, '0');
};

/**
 * 添付ファイルのアーカイブ内相対パスを生成する（例: `collections/c001/attachments/att000001_invoice.pdf`）。
 * `options.shard` が true の場合はバケットサブディレクトリ配下へ配置する（例: `collections/c001/attachments/000/att000001_invoice.pdf`）。
 */
export const buildAttachmentArchivePath = (
  attachmentsDir: string,
  attachmentId: string,
  originalName: string,
  options?: { shard?: boolean }
): string => {
  const safeName = sanitizeAttachmentFileName(originalName);
  const shardPrefix = options?.shard ? `${computeAttachmentShardDir(attachmentId)}/` : '';
  return assertSafeArchivePath(`${attachmentsDir}/${shardPrefix}${attachmentId}_${safeName}`);
};

/**
 * システム固有成果物のアーカイブ内相対パスを生成する（例: `collections/c001/artifacts/app-settings.json`）。
 */
export const buildArtifactArchivePath = (artifactsDir: string, fileName: string): string => {
  const safeName = sanitizeAttachmentFileName(fileName);
  return assertSafeArchivePath(`${artifactsDir}/${safeName}`);
};

/** 外部署名・タイムスタンプ配置用の予約ディレクトリ（`checksums.json` の対象外）。 */
export const SIGNATURE_DIR = 'signatures' as const;
/** 予約署名ディレクトリ内で許容する最大ファイル数（整合性検証の死角防止）。 */
export const MAX_SIGNATURE_FILES = 16;
/** 予約署名ファイルの単一ファイル最大バイト数（1 MiB）。 */
export const MAX_SIGNATURE_FILE_BYTES = 1024 * 1024;

const RESERVED_SIGNATURE_PATH_RE = /^signatures\/checksums\.json\.[A-Za-z0-9._-]+$/;

/**
 * 外部署名・タイムスタンプ用の予約パス規約（`signatures/checksums.json.<ext>` 直下のみ）に
 * 厳格一致するかを判定する。サブディレクトリや無関係なファイルは false とし未登録ファイル検知の対象に残す。
 */
export const isReservedSignaturePath = (archivePath: string): boolean => {
  if (!RESERVED_SIGNATURE_PATH_RE.test(archivePath)) return false;
  if (archivePath.endsWith('.') || archivePath.includes('..')) return false;
  try {
    assertSafeArchivePath(archivePath);
    return true;
  } catch {
    return false;
  }
};

/** 添付IDの許可文字規則（事前指定時・`herita-attachment://` 参照時の共通契約）。 */
export const VALID_ATTACHMENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const HERITA_ATTACHMENT_URI_RE = /^herita-attachment:\/\/([A-Za-z0-9_-]{1,64})$/;

/**
 * 添付ID（事前指定または採番済み）が安全規則を満たすことを検証する。
 */
export const assertValidAttachmentId = (attachmentId: string): string => {
  if (!VALID_ATTACHMENT_ID_RE.test(attachmentId)) {
    throw new UnsafeArchivePathError(
      attachmentId,
      'attachmentId must match /^[A-Za-z0-9_-]{1,64}$/'
    );
  }
  return attachmentId;
};

/**
 * 本文・リッチテキスト内の予約添付参照 URI（`herita-attachment://<attachmentId>`）から
 * 添付IDを取り出す。規約外の URI は `null` を返す。
 */
export const parseHeritaAttachmentUri = (rawUri: string): string | null => {
  const match = HERITA_ATTACHMENT_URI_RE.exec(rawUri.trim());
  return match?.[1] ?? null;
};

/**
 * 外部リンク添付（`externalUrl`）として許可される安全な URL（`http:` / `https:` のみ）かを検証する。
 */
export const isSafeExternalUrl = (rawUrl: string): boolean => {
  const trimmed = rawUrl.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
};
