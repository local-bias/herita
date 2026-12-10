import {
  ARCHIVE_ROOT_FILES,
  assertSafeArchivePath,
  isOsMetadataPath,
  isReservedSignaturePath,
  MAX_SIGNATURE_FILES,
} from '@herita/archive-format';
import {
  type BinarySliceSource,
  createBlobSliceSource,
  createBytesSliceSource,
  RandomAccessZipReader,
  type ZipReaderLimits,
} from '../zip/zip-reader.ts';

export type ArchiveSourceKind = 'zip' | 'directory' | 'memory';

export type ArchiveSourceEntryInfo = {
  path: string;
  size: number;
};

export interface ArchiveSource {
  readonly kind: ArchiveSourceKind;
  readonly label: string;
  listPaths(): string[];
  hasEntry(path: string): boolean;
  getEntryInfo(path: string): ArchiveSourceEntryInfo | null;
  readBytes(path: string): Promise<Uint8Array>;
  close?: () => void | Promise<void>;
}

/**
 * ZIP アーカイブをオンデマンド（`File.slice()`）で読み取る ArchiveSource。
 */
export class ZipArchiveSource implements ArchiveSource {
  readonly kind: ArchiveSourceKind = 'zip';
  readonly label: string;
  readonly #reader: RandomAccessZipReader;

  private constructor(label: string, reader: RandomAccessZipReader) {
    this.label = label;
    this.#reader = reader;
  }

  static async fromBlob(
    blob: Blob,
    label?: string,
    limits?: ZipReaderLimits
  ): Promise<ZipArchiveSource> {
    const fileName =
      label ?? ('name' in blob && typeof blob.name === 'string' ? blob.name : 'archive.zip');
    const reader = await RandomAccessZipReader.open(createBlobSliceSource(blob), limits);
    return new ZipArchiveSource(fileName, reader);
  }

  static async fromBytes(
    bytes: Uint8Array,
    label = 'archive.zip',
    limits?: ZipReaderLimits
  ): Promise<ZipArchiveSource> {
    const reader = await RandomAccessZipReader.open(createBytesSliceSource(bytes), limits);
    return new ZipArchiveSource(label, reader);
  }

  static async fromSliceSource(
    source: BinarySliceSource,
    label = 'archive.zip',
    limits?: ZipReaderLimits
  ): Promise<ZipArchiveSource> {
    const reader = await RandomAccessZipReader.open(source, limits);
    return new ZipArchiveSource(label, reader);
  }

  listPaths(): string[] {
    return this.#reader.listEntries().map((e) => e.path);
  }

  hasEntry(path: string): boolean {
    return this.#reader.getEntry(path) !== undefined;
  }

  getEntryInfo(path: string): ArchiveSourceEntryInfo | null {
    const entry = this.#reader.getEntry(path);
    return entry ? { path: entry.path, size: entry.uncompressedSize } : null;
  }

  readBytes(path: string): Promise<Uint8Array> {
    return this.#reader.readEntry(path);
  }
}

/**
 * 展開ディレクトリが単一の親フォルダで包まれている場合（例: `my-archive/manifest.json`）に
 * 共通プレフィックスを自動で取り除いて正規化する。
 */
const normalizeDirectoryPaths = <T>(rawMap: Map<string, T>): Map<string, T> => {
  if (rawMap.has(ARCHIVE_ROOT_FILES.manifest)) {
    return rawMap;
  }

  // 単一トップレベルフォルダ直下に manifest.json があるか確認
  let commonRoot: string | null = null;
  for (const key of rawMap.keys()) {
    const slashIdx = key.indexOf('/');
    if (slashIdx <= 0) {
      return rawMap;
    }
    const root = key.slice(0, slashIdx);
    if (commonRoot === null) {
      commonRoot = root;
    } else if (commonRoot !== root) {
      return rawMap;
    }
  }

  if (!commonRoot || !rawMap.has(`${commonRoot}/${ARCHIVE_ROOT_FILES.manifest}`)) {
    return rawMap;
  }

  const prefix = `${commonRoot}/`;
  const normalized = new Map<string, T>();
  for (const [key, value] of rawMap.entries()) {
    const stripped = key.slice(prefix.length);
    if (stripped.length > 0) {
      normalized.set(assertSafeArchivePath(stripped), value);
    }
  }
  return normalized;
};

type MinimalFileHandle = {
  kind: 'file';
  name: string;
  getFile: () => Promise<File>;
};

type MinimalDirectoryHandle = {
  kind: 'directory';
  name: string;
  values: () => AsyncIterable<MinimalFileHandle | MinimalDirectoryHandle>;
};

const walkDirectoryHandle = async (
  handle: MinimalDirectoryHandle,
  prefix: string,
  out: Map<string, MinimalFileHandle>
): Promise<void> => {
  for await (const entry of handle.values()) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (isOsMetadataPath(rel)) continue;
    if (entry.kind === 'directory') {
      await walkDirectoryHandle(entry, rel, out);
    } else if (entry.kind === 'file') {
      const safePath = assertSafeArchivePath(rel.normalize('NFC'));
      if (out.has(safePath)) {
        throw new Error(`Duplicate directory entry path after NFC normalization: ${safePath}`);
      }
      out.set(safePath, entry);
    }
  }
};

/**
 * File System Access API (`showDirectoryPicker`) で選択した展開済みフォルダを読む ArchiveSource。
 */
export class DirectoryHandleArchiveSource implements ArchiveSource {
  readonly kind: ArchiveSourceKind = 'directory';
  readonly label: string;
  readonly #files: Map<string, MinimalFileHandle>;
  readonly #sizes = new Map<string, number>();

  private constructor(
    label: string,
    files: Map<string, MinimalFileHandle>,
    initialSizes?: Map<string, number>
  ) {
    this.label = label;
    this.#files = files;
    if (initialSizes) {
      for (const [k, v] of initialSizes.entries()) {
        this.#sizes.set(k, v);
      }
    }
  }

  static async open(handle: MinimalDirectoryHandle): Promise<DirectoryHandleArchiveSource> {
    const raw = new Map<string, MinimalFileHandle>();
    await walkDirectoryHandle(handle, '', raw);
    const normalized = normalizeDirectoryPaths(raw);
    const sizes = new Map<string, number>();
    let signatureCandidates = 0;
    for (const [path, fileHandle] of normalized.entries()) {
      if (isReservedSignaturePath(path) && signatureCandidates < MAX_SIGNATURE_FILES) {
        const file = await fileHandle.getFile();
        sizes.set(path, file.size);
        signatureCandidates++;
      }
    }
    return new DirectoryHandleArchiveSource(handle.name || 'archive', normalized, sizes);
  }

  listPaths(): string[] {
    return [...this.#files.keys()];
  }

  hasEntry(path: string): boolean {
    return this.#files.has(path);
  }

  getEntryInfo(path: string): ArchiveSourceEntryInfo | null {
    if (!this.#files.has(path)) return null;
    const cached = this.#sizes.get(path);
    if (cached !== undefined) {
      return { path, size: cached };
    }
    // 未計測の署名候補は上限判定をバイパスさせないよう fail-closed とする
    if (isReservedSignaturePath(path)) {
      return { path, size: Number.MAX_SAFE_INTEGER };
    }
    return { path, size: 0 };
  }

  async readBytes(path: string): Promise<Uint8Array> {
    const handle = this.#files.get(path);
    if (!handle) {
      throw new Error(`Directory entry not found: ${path}`);
    }
    const file = await handle.getFile();
    this.#sizes.set(path, file.size);
    return new Uint8Array(await file.arrayBuffer());
  }
}

/**
 * `<input type="file" webkitdirectory>` で取得した FileList を読む ArchiveSource（file:// フォールバック対応）。
 */
export class FileListArchiveSource implements ArchiveSource {
  readonly kind: ArchiveSourceKind = 'directory';
  readonly label: string;
  readonly #files: Map<string, File>;

  private constructor(label: string, files: Map<string, File>) {
    this.label = label;
    this.#files = files;
  }

  static fromFiles(files: Iterable<File>, label?: string): FileListArchiveSource {
    const raw = new Map<string, File>();
    let inferredLabel = label ?? 'archive';

    for (const file of files) {
      const relRaw =
        'webkitRelativePath' in file &&
        typeof file.webkitRelativePath === 'string' &&
        file.webkitRelativePath.length > 0
          ? file.webkitRelativePath
          : file.name;
      const cleaned = relRaw.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!cleaned || isOsMetadataPath(cleaned)) continue;
      if (!label && cleaned.includes('/')) {
        inferredLabel = cleaned.slice(0, cleaned.indexOf('/'));
      }
      const safePath = assertSafeArchivePath(cleaned.normalize('NFC'));
      if (raw.has(safePath)) {
        throw new Error(`Duplicate directory entry path: ${safePath}`);
      }
      raw.set(safePath, file);
    }

    const normalized = normalizeDirectoryPaths(raw);
    return new FileListArchiveSource(inferredLabel, normalized);
  }

  listPaths(): string[] {
    return [...this.#files.keys()];
  }

  hasEntry(path: string): boolean {
    return this.#files.has(path);
  }

  getEntryInfo(path: string): ArchiveSourceEntryInfo | null {
    const file = this.#files.get(path);
    return file ? { path, size: file.size } : null;
  }

  async readBytes(path: string): Promise<Uint8Array> {
    const file = this.#files.get(path);
    if (!file) {
      throw new Error(`FileList entry not found: ${path}`);
    }
    return new Uint8Array(await file.arrayBuffer());
  }
}

/**
 * メモリ上のファイルマップから読む ArchiveSource（テスト用）。
 */
export class MemoryArchiveSource implements ArchiveSource {
  readonly kind: ArchiveSourceKind = 'memory';
  readonly label: string;
  readonly #entries: Map<string, Uint8Array>;

  constructor(entries: Record<string, Uint8Array>, label = 'memory-archive') {
    this.label = label;
    this.#entries = new Map<string, Uint8Array>();
    for (const [path, bytes] of Object.entries(entries)) {
      const safePath = assertSafeArchivePath(path);
      this.#entries.set(safePath, bytes);
    }
  }

  listPaths(): string[] {
    return [...this.#entries.keys()];
  }

  hasEntry(path: string): boolean {
    return this.#entries.has(path);
  }

  getEntryInfo(path: string): ArchiveSourceEntryInfo | null {
    const bytes = this.#entries.get(path);
    return bytes ? { path, size: bytes.byteLength } : null;
  }

  async readBytes(path: string): Promise<Uint8Array> {
    const bytes = this.#entries.get(path);
    if (!bytes) {
      throw new Error(`Memory entry not found: ${path}`);
    }
    return bytes;
  }
}
