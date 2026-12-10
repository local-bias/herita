import { assertSafeArchivePath } from '@herita/archive-format';

const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_CENTRAL_DIR = 0x02014b50;
const SIG_LOCAL_HEADER = 0x04034b50;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const DEFAULT_MAX_ENTRIES = 100_000;
const DEFAULT_MAX_CENTRAL_DIR_BYTES = 64 * 1024 * 1024; // 64 MiB Central Directory cap
const DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES = 16 * 1024 * 1024 * 1024; // 16 GiB metadata cap
const DEFAULT_MAX_SINGLE_READ_BYTES = 512 * 1024 * 1024; // 512 MiB per read
const DEFAULT_MAX_COMPRESSION_RATIO = 100;
const COMPRESSION_RATIO_THRESHOLD_BYTES = 1024 * 1024; // 1 MiB

export class ZipFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipFormatError';
  }
}

export class ZipSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipSecurityError';
  }
}

export type BinarySliceSource = {
  readonly size: number;
  slice: (start: number, end: number) => Promise<Uint8Array>;
};

export const createBlobSliceSource = (blob: Blob): BinarySliceSource => ({
  size: blob.size,
  slice: async (start: number, end: number): Promise<Uint8Array> => {
    const buffer = await blob.slice(start, end).arrayBuffer();
    return new Uint8Array(buffer);
  },
});

export const createBytesSliceSource = (bytes: Uint8Array): BinarySliceSource => ({
  size: bytes.byteLength,
  slice: async (start: number, end: number): Promise<Uint8Array> =>
    bytes.subarray(Math.max(0, start), Math.min(bytes.byteLength, end)),
});

export type ZipEntryMeta = {
  path: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  crc32: number;
  localHeaderOffset: number;
};

export type ZipReaderLimits = {
  maxEntries?: number;
  maxCentralDirBytes?: number;
  maxTotalUncompressedBytes?: number;
  maxSingleReadBytes?: number;
  maxCompressionRatio?: number;
};

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

const readBigUint64Safe = (view: DataView, offset: number): number => {
  const val = view.getBigUint64(offset, true);
  if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ZipFormatError('ZIP64 field exceeds safe JavaScript integer range.');
  }
  return Number(val);
};

const parseZip64Extra = (
  extra: Uint8Array,
  needUncompressed: boolean,
  needCompressed: boolean,
  needOffset: boolean
): { uncompressedSize?: number; compressedSize?: number; localHeaderOffset?: number } => {
  const view = new DataView(extra.buffer, extra.byteOffset, extra.byteLength);
  let pos = 0;
  while (pos + 4 <= extra.byteLength) {
    const headerId = view.getUint16(pos, true);
    const dataSize = view.getUint16(pos + 2, true);
    pos += 4;
    if (pos + dataSize > extra.byteLength) break;

    if (headerId === 0x0001) {
      let cur = pos;
      const result: {
        uncompressedSize?: number;
        compressedSize?: number;
        localHeaderOffset?: number;
      } = {};
      if (needUncompressed && cur + 8 <= pos + dataSize) {
        result.uncompressedSize = readBigUint64Safe(view, cur);
        cur += 8;
      }
      if (needCompressed && cur + 8 <= pos + dataSize) {
        result.compressedSize = readBigUint64Safe(view, cur);
        cur += 8;
      }
      if (needOffset && cur + 8 <= pos + dataSize) {
        result.localHeaderOffset = readBigUint64Safe(view, cur);
      }
      return result;
    }

    pos += dataSize;
  }
  return {};
};

const inflateRawBounded = async (compressed: Uint8Array, maxBytes: number): Promise<Uint8Array> => {
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new ZipSecurityError(
          `Decompressed entry exceeded safety limit (${maxBytes} bytes). Possible ZIP bomb.`
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

/**
 * ゼロコピー／オンデマンド読み取り対応の ZIP リーダー。
 * - Central Directory のみを先に解析し、無圧縮 (STORE) エントリは `File.slice()` で直接取得する
 * - ZIP Slip・重複パス・ZIP爆弾（展開サイズ・圧縮比・エントリ数）を防御する
 */
export class RandomAccessZipReader {
  readonly #source: BinarySliceSource;
  readonly #entries = new Map<string, ZipEntryMeta>();
  readonly #limits: Required<ZipReaderLimits>;

  private constructor(
    source: BinarySliceSource,
    entries: Map<string, ZipEntryMeta>,
    limits: Required<ZipReaderLimits>
  ) {
    this.#source = source;
    this.#entries = entries;
    this.#limits = limits;
  }

  static async open(
    source: BinarySliceSource,
    limits: ZipReaderLimits = {}
  ): Promise<RandomAccessZipReader> {
    const resolvedLimits: Required<ZipReaderLimits> = {
      maxEntries: limits.maxEntries ?? DEFAULT_MAX_ENTRIES,
      maxCentralDirBytes: limits.maxCentralDirBytes ?? DEFAULT_MAX_CENTRAL_DIR_BYTES,
      maxTotalUncompressedBytes:
        limits.maxTotalUncompressedBytes ?? DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES,
      maxSingleReadBytes: limits.maxSingleReadBytes ?? DEFAULT_MAX_SINGLE_READ_BYTES,
      maxCompressionRatio: limits.maxCompressionRatio ?? DEFAULT_MAX_COMPRESSION_RATIO,
    };

    if (source.size < 22) {
      throw new ZipFormatError('File is too small to be a valid ZIP archive.');
    }

    const tailSize = Math.min(source.size, 22 + 65535);
    const tailStart = source.size - tailSize;
    const tail = await source.slice(tailStart, source.size);
    const tailView = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);

    let eocdRelOffset = -1;
    for (let i = tail.byteLength - 22; i >= 0; i--) {
      if (tailView.getUint32(i, true) === SIG_EOCD) {
        const commentLen = tailView.getUint16(i + 20, true);
        if (i + 22 + commentLen === tail.byteLength) {
          eocdRelOffset = i;
          break;
        }
      }
    }

    if (eocdRelOffset < 0) {
      throw new ZipFormatError('End of Central Directory (EOCD) signature not found.');
    }

    let entryCount = tailView.getUint16(eocdRelOffset + 10, true);
    let cdSize = tailView.getUint32(eocdRelOffset + 12, true);
    let cdOffset = tailView.getUint32(eocdRelOffset + 16, true);

    const eocdAbsOffset = tailStart + eocdRelOffset;

    // ZIP64 EOCD 対応
    if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      if (eocdAbsOffset < 20) {
        throw new ZipFormatError('Truncated ZIP64 EOCD Locator.');
      }
      const locBytes = await source.slice(eocdAbsOffset - 20, eocdAbsOffset);
      const locView = new DataView(locBytes.buffer, locBytes.byteOffset, locBytes.byteLength);
      if (locView.getUint32(0, true) !== SIG_ZIP64_LOCATOR) {
        throw new ZipFormatError('ZIP64 EOCD Locator signature not found.');
      }
      const zip64EocdOffset = readBigUint64Safe(locView, 8);
      const z64Bytes = await source.slice(zip64EocdOffset, zip64EocdOffset + 56);
      if (z64Bytes.byteLength < 56) {
        throw new ZipFormatError('Truncated ZIP64 EOCD record.');
      }
      const z64View = new DataView(z64Bytes.buffer, z64Bytes.byteOffset, z64Bytes.byteLength);
      if (z64View.getUint32(0, true) !== SIG_ZIP64_EOCD) {
        throw new ZipFormatError('ZIP64 EOCD signature not found.');
      }
      entryCount = readBigUint64Safe(z64View, 32);
      cdSize = readBigUint64Safe(z64View, 40);
      cdOffset = readBigUint64Safe(z64View, 48);
    }

    if (entryCount > resolvedLimits.maxEntries) {
      throw new ZipSecurityError(
        `ZIP archive contains ${entryCount} entries, exceeding safety limit (${resolvedLimits.maxEntries}).`
      );
    }

    if (cdSize > resolvedLimits.maxCentralDirBytes) {
      throw new ZipSecurityError(
        `ZIP Central Directory (${cdSize} bytes) exceeds safety limit (${resolvedLimits.maxCentralDirBytes} bytes).`
      );
    }

    if (cdOffset + cdSize > source.size) {
      throw new ZipFormatError('Central Directory extends beyond end of ZIP file.');
    }

    const cdBytes = await source.slice(cdOffset, cdOffset + cdSize);
    if (cdBytes.byteLength !== cdSize) {
      throw new ZipFormatError('Truncated Central Directory payload.');
    }
    const cdView = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength);

    const entries = new Map<string, ZipEntryMeta>();
    const seenLowerPaths = new Set<string>();
    let pos = 0;
    let totalUncompressed = 0;

    for (let i = 0; i < entryCount; i++) {
      if (pos + 46 > cdBytes.byteLength) {
        throw new ZipFormatError('Unexpected end of Central Directory.');
      }
      if (cdView.getUint32(pos, true) !== SIG_CENTRAL_DIR) {
        throw new ZipFormatError('Invalid Central Directory entry signature.');
      }

      const flags = cdView.getUint16(pos + 8, true);
      if ((flags & 0x01) !== 0) {
        throw new ZipSecurityError('Encrypted ZIP entries are not supported.');
      }

      const compressionMethod = cdView.getUint16(pos + 10, true);
      const crc32 = cdView.getUint32(pos + 16, true);
      let compressedSize = cdView.getUint32(pos + 20, true);
      let uncompressedSize = cdView.getUint32(pos + 24, true);
      const nameLen = cdView.getUint16(pos + 28, true);
      const extraLen = cdView.getUint16(pos + 30, true);
      const commentLen = cdView.getUint16(pos + 32, true);
      let localHeaderOffset = cdView.getUint32(pos + 42, true);

      const headerEnd = pos + 46 + nameLen + extraLen + commentLen;
      if (headerEnd > cdBytes.byteLength) {
        throw new ZipFormatError('Central Directory entry exceeds directory bounds.');
      }

      let rawName: string;
      try {
        rawName = utf8Decoder.decode(cdBytes.subarray(pos + 46, pos + 46 + nameLen));
      } catch {
        throw new ZipFormatError('ZIP entry path is not valid UTF-8.');
      }
      const extra = cdBytes.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);

      const needZ64Uncompressed = uncompressedSize === 0xffffffff;
      const needZ64Compressed = compressedSize === 0xffffffff;
      const needZ64Offset = localHeaderOffset === 0xffffffff;
      if (needZ64Uncompressed || needZ64Compressed || needZ64Offset) {
        const z64 = parseZip64Extra(extra, needZ64Uncompressed, needZ64Compressed, needZ64Offset);
        if (
          (needZ64Uncompressed && z64.uncompressedSize === undefined) ||
          (needZ64Compressed && z64.compressedSize === undefined) ||
          (needZ64Offset && z64.localHeaderOffset === undefined)
        ) {
          throw new ZipFormatError(`Missing required ZIP64 extra field for "${rawName}".`);
        }
        if (z64.uncompressedSize !== undefined) uncompressedSize = z64.uncompressedSize;
        if (z64.compressedSize !== undefined) compressedSize = z64.compressedSize;
        if (z64.localHeaderOffset !== undefined) localHeaderOffset = z64.localHeaderOffset;
      }

      pos = headerEnd;

      // ディレクトリエントリ（末尾 `/`）はスキップ
      if (rawName.endsWith('/')) {
        continue;
      }

      const safePath = assertSafeArchivePath(rawName);
      const lowerPath = safePath.normalize('NFC').toLowerCase();
      if (entries.has(safePath) || seenLowerPaths.has(lowerPath)) {
        throw new ZipSecurityError(`Duplicate ZIP entry path detected: ${safePath}`);
      }
      seenLowerPaths.add(lowerPath);

      if (compressionMethod === METHOD_STORE && compressedSize !== uncompressedSize) {
        throw new ZipFormatError(
          `STORE entry "${safePath}" has mismatched compressed (${compressedSize}) and uncompressed (${uncompressedSize}) sizes.`
        );
      }

      totalUncompressed += uncompressedSize;
      if (totalUncompressed > resolvedLimits.maxTotalUncompressedBytes) {
        throw new ZipSecurityError(
          `ZIP total uncompressed size exceeds safety limit (${resolvedLimits.maxTotalUncompressedBytes} bytes).`
        );
      }

      if (
        compressionMethod === METHOD_DEFLATE &&
        uncompressedSize >= COMPRESSION_RATIO_THRESHOLD_BYTES &&
        (compressedSize === 0 ||
          uncompressedSize / compressedSize > resolvedLimits.maxCompressionRatio)
      ) {
        throw new ZipSecurityError(
          `Suspicious compression ratio detected for "${safePath}". Possible ZIP bomb.`
        );
      }

      entries.set(safePath, {
        path: safePath,
        compressionMethod,
        compressedSize,
        uncompressedSize,
        crc32,
        localHeaderOffset,
      });
    }

    return new RandomAccessZipReader(source, entries, resolvedLimits);
  }

  listEntries(): ZipEntryMeta[] {
    return [...this.#entries.values()];
  }

  getEntry(path: string): ZipEntryMeta | undefined {
    return this.#entries.get(path);
  }

  async readEntry(path: string): Promise<Uint8Array> {
    const entry = this.#entries.get(path);
    if (!entry) {
      throw new ZipFormatError(`ZIP entry not found: ${path}`);
    }

    if (
      entry.uncompressedSize > this.#limits.maxSingleReadBytes ||
      entry.compressedSize > this.#limits.maxSingleReadBytes
    ) {
      throw new ZipSecurityError(
        `Entry "${path}" (${Math.max(entry.uncompressedSize, entry.compressedSize)} bytes) exceeds max single read limit (${this.#limits.maxSingleReadBytes} bytes).`
      );
    }

    if (entry.localHeaderOffset + 30 > this.#source.size) {
      throw new ZipFormatError(`Local file header out of bounds for "${path}".`);
    }

    const localHeader = await this.#source.slice(
      entry.localHeaderOffset,
      entry.localHeaderOffset + 30
    );
    if (localHeader.byteLength < 30) {
      throw new ZipFormatError(`Truncated local file header for "${path}".`);
    }
    const view = new DataView(localHeader.buffer, localHeader.byteOffset, localHeader.byteLength);
    if (view.getUint32(0, true) !== SIG_LOCAL_HEADER) {
      throw new ZipFormatError(`Invalid local file header signature for "${path}".`);
    }

    const nameLen = view.getUint16(26, true);
    const extraLen = view.getUint16(28, true);
    const dataStart = entry.localHeaderOffset + 30 + nameLen + extraLen;
    const dataEnd = dataStart + entry.compressedSize;

    if (dataEnd > this.#source.size) {
      throw new ZipFormatError(`Entry payload extends past end of ZIP for "${path}".`);
    }

    const rawPayload = await this.#source.slice(dataStart, dataEnd);
    if (rawPayload.byteLength !== entry.compressedSize) {
      throw new ZipFormatError(
        `Truncated payload for "${path}": expected ${entry.compressedSize}, got ${rawPayload.byteLength}.`
      );
    }

    if (entry.compressionMethod === METHOD_STORE) {
      return rawPayload;
    }

    if (entry.compressionMethod === METHOD_DEFLATE) {
      const bound = Math.min(
        this.#limits.maxSingleReadBytes,
        Math.max(entry.uncompressedSize, 1024)
      );
      const inflated = await inflateRawBounded(rawPayload, bound);
      if (inflated.byteLength !== entry.uncompressedSize) {
        throw new ZipFormatError(
          `Decompressed size mismatch for "${path}": expected ${entry.uncompressedSize}, got ${inflated.byteLength}.`
        );
      }
      return inflated;
    }

    throw new ZipFormatError(
      `Unsupported ZIP compression method (${entry.compressionMethod}) for "${path}".`
    );
  }
}
