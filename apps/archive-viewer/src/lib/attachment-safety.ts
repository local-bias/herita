import {
  type AttachmentPreviewKind,
  classifyAttachmentPreview,
  type OpenedArchive,
  type ReadAttachmentResult,
  type StoredAttachment,
  verifyAttachmentMagicBytes,
} from '@herita/archive-core';

export { type AttachmentPreviewKind, classifyAttachmentPreview, verifyAttachmentMagicBytes };

type CachedAttachmentEntry = {
  promise: Promise<ReadAttachmentResult>;
  bytes: number;
};

const MAX_CACHED_ATTACHMENTS_PER_ARCHIVE = 50;
const MAX_CACHED_BYTES_PER_ARCHIVE = 32 * 1024 * 1024;
const MAX_SINGLE_CACHED_ATTACHMENT_BYTES = 8 * 1024 * 1024;

const attachmentReadCache = new WeakMap<OpenedArchive, Map<string, CachedAttachmentEntry>>();

const evictAttachmentCache = (perArchive: Map<string, CachedAttachmentEntry>): void => {
  let totalBytes = 0;
  for (const entry of perArchive.values()) {
    totalBytes += entry.bytes;
  }
  for (const [key, entry] of perArchive) {
    if (
      perArchive.size <= MAX_CACHED_ATTACHMENTS_PER_ARCHIVE &&
      totalBytes <= MAX_CACHED_BYTES_PER_ARCHIVE
    ) {
      break;
    }
    perArchive.delete(key);
    totalBytes -= entry.bytes;
  }
};

/**
 * 同一アーカイブ・同一添付の読み込みと SHA-256 検証結果を上限付き LRU キャッシュする。
 * レンダーや進捗更新のたびにインライン画像の再読込・SHA 再計算が走るのを防ぎつつ、
 * 大量閲覧時のメモリ無制限増加を防止する。
 */
export const readAttachmentCached = (
  archive: OpenedArchive,
  archiveCollectionId: string,
  attachment: StoredAttachment
): Promise<ReadAttachmentResult> => {
  let perArchive = attachmentReadCache.get(archive);
  if (!perArchive) {
    perArchive = new Map();
    attachmentReadCache.set(archive, perArchive);
  }
  const cacheKey = `${archiveCollectionId}\0${attachment.attachmentId}`;
  const existing = perArchive.get(cacheKey);
  if (existing) {
    // LRU 順序を更新
    perArchive.delete(cacheKey);
    perArchive.set(cacheKey, existing);
    return existing.promise;
  }
  const entry: CachedAttachmentEntry = {
    promise: Promise.resolve() as unknown as Promise<ReadAttachmentResult>,
    bytes: 0,
  };
  const promise = archive
    .readAttachment(archiveCollectionId, attachment)
    .then((result) => {
      if (result.bytes.byteLength > MAX_SINGLE_CACHED_ATTACHMENT_BYTES) {
        perArchive?.delete(cacheKey);
      } else {
        entry.bytes = result.bytes.byteLength;
        evictAttachmentCache(perArchive!);
      }
      return result;
    })
    .catch((error) => {
      perArchive?.delete(cacheKey);
      throw error;
    });
  entry.promise = promise;
  perArchive.set(cacheKey, entry);
  evictAttachmentCache(perArchive);
  return promise;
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
