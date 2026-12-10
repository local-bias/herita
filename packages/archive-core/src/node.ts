import { constants as fsConstants } from 'node:fs';
import { type FileHandle, lstat, open, readdir } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import {
  ARCHIVE_ROOT_FILES,
  assertSafeArchivePath,
  isOsMetadataPath,
} from '@herita/archive-format';
import {
  type OpenArchiveOptions,
  type OpenedArchive,
  openArchive,
} from './reader/archive-reader.ts';
import type {
  ArchiveSource,
  ArchiveSourceEntryInfo,
  ArchiveSourceKind,
} from './source/archive-source.ts';
import {
  type BinarySliceSource,
  RandomAccessZipReader,
  type ZipReaderLimits,
} from './zip/zip-reader.ts';

const MAX_DIRECTORY_FILES = 100_000;
const MAX_DIRECTORY_DEPTH = 32;
const DEFAULT_MAX_DIRECTORY_READ_BYTES = 512 * 1024 * 1024; // 512 MiB

const readExactFromHandle = async (
  handle: FileHandle,
  start: number,
  end: number
): Promise<Uint8Array> => {
  const length = Math.max(0, end - start);
  if (length === 0) return new Uint8Array(0);
  const buffer = new Uint8Array(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await handle.read(
      buffer,
      totalRead,
      length - totalRead,
      start + totalRead
    );
    if (bytesRead <= 0) break;
    totalRead += bytesRead;
  }
  return totalRead === length ? buffer : buffer.subarray(0, totalRead);
};

/**
 * Node.js の FileHandle 経由でディスク上の ZIP ファイルをゼロコピー・オンデマンド読込する ArchiveSource。
 * 大容量アーカイブでも ZIP 全体をメモリへ載せずに Central Directory と必要箇所のみを読む。
 */
export class NodeZipFileArchiveSource implements ArchiveSource {
  readonly kind: ArchiveSourceKind = 'zip';
  readonly label: string;
  readonly #handle: FileHandle;
  readonly #reader: RandomAccessZipReader;
  #closed = false;

  private constructor(label: string, handle: FileHandle, reader: RandomAccessZipReader) {
    this.label = label;
    this.#handle = handle;
    this.#reader = reader;
  }

  static async open(filePath: string, limits?: ZipReaderLimits): Promise<NodeZipFileArchiveSource> {
    const absPath = resolve(filePath);
    const handle = await open(absPath, 'r');
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new Error(`Target is not a regular file: ${absPath}`);
      }
      const sliceSource: BinarySliceSource = {
        size: info.size,
        slice: (start, end) => readExactFromHandle(handle, start, end),
      };
      const reader = await RandomAccessZipReader.open(sliceSource, limits);
      return new NodeZipFileArchiveSource(basename(absPath), handle, reader);
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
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
    if (this.#closed) {
      return Promise.reject(new Error('NodeZipFileArchiveSource is already closed.'));
    }
    return this.#reader.readEntry(path);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#handle.close();
  }
}

const normalizeRootMap = <T>(rawMap: Map<string, T>): Map<string, T> => {
  if (rawMap.has(ARCHIVE_ROOT_FILES.manifest)) {
    return rawMap;
  }

  let commonRoot: string | null = null;
  for (const key of rawMap.keys()) {
    const slashIdx = key.indexOf('/');
    if (slashIdx <= 0) return rawMap;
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
  for (const [key, val] of rawMap.entries()) {
    const stripped = key.slice(prefix.length);
    if (stripped.length > 0) {
      normalized.set(assertSafeArchivePath(stripped), val);
    }
  }
  return normalized;
};

type LocalFileEntry = {
  absPath: string;
  size: number;
};

const walkLocalDirectory = async (
  dirPath: string,
  prefix: string,
  depth: number,
  out: Map<string, LocalFileEntry>
): Promise<void> => {
  if (depth > MAX_DIRECTORY_DEPTH) {
    throw new Error(
      `Archive directory exceeds maximum nesting depth (${MAX_DIRECTORY_DEPTH}): ${prefix}`
    );
  }

  const names = await readdir(dirPath);
  for (const name of names) {
    const rel = prefix ? `${prefix}/${name}` : name;
    if (isOsMetadataPath(rel)) continue;
    const full = join(dirPath, name);
    // XFS/NFS 等の DT_UNKNOWN でも漏れなく判定するため lstat() で直接確認する
    const info = await lstat(full);

    if (info.isSymbolicLink()) {
      throw new Error(`Symbolic links are not permitted inside archive directory: ${rel}`);
    }

    if (info.isDirectory()) {
      await walkLocalDirectory(full, rel, depth + 1, out);
    } else if (info.isFile()) {
      if (out.size >= MAX_DIRECTORY_FILES) {
        throw new Error(`Archive directory exceeds safety limit (${MAX_DIRECTORY_FILES} files).`);
      }
      const safePath = assertSafeArchivePath(rel.normalize('NFC'));
      if (out.has(safePath)) {
        throw new Error(`Duplicate directory entry path after NFC normalization: ${safePath}`);
      }
      out.set(safePath, { absPath: full, size: info.size });
    }
  }
};

export type NodeDirectoryArchiveOptions = {
  maxSingleReadBytes?: number;
};

/**
 * ローカルの展開済みアーカイブディレクトリをオンデマンド読込する ArchiveSource。
 * - `lstat` と `O_NOFOLLOW` によりシンボリックリンクおよび TOCTOU 差し替えを防御する
 * - 深度・ファイル数・単一ファイルサイズ上限を強制する
 */
export class NodeDirectoryArchiveSource implements ArchiveSource {
  readonly kind: ArchiveSourceKind = 'directory';
  readonly label: string;
  readonly #files: Map<string, LocalFileEntry>;
  readonly #maxSingleReadBytes: number;

  private constructor(
    label: string,
    files: Map<string, LocalFileEntry>,
    maxSingleReadBytes: number
  ) {
    this.label = label;
    this.#files = files;
    this.#maxSingleReadBytes = maxSingleReadBytes;
  }

  static async open(
    dirPath: string,
    options: NodeDirectoryArchiveOptions = {}
  ): Promise<NodeDirectoryArchiveSource> {
    const absDir = resolve(dirPath);
    const rootInfo = await lstat(absDir);
    if (!rootInfo.isDirectory()) {
      throw new Error(`Archive directory path is not a directory: ${absDir}`);
    }

    const raw = new Map<string, LocalFileEntry>();
    await walkLocalDirectory(absDir, '', 0, raw);
    const normalized = normalizeRootMap(raw);
    return new NodeDirectoryArchiveSource(
      basename(absDir) || 'archive',
      normalized,
      options.maxSingleReadBytes ?? DEFAULT_MAX_DIRECTORY_READ_BYTES
    );
  }

  listPaths(): string[] {
    return [...this.#files.keys()];
  }

  hasEntry(path: string): boolean {
    return this.#files.has(path);
  }

  getEntryInfo(path: string): ArchiveSourceEntryInfo | null {
    const entry = this.#files.get(path);
    return entry ? { path, size: entry.size } : null;
  }

  async readBytes(path: string): Promise<Uint8Array> {
    const entry = this.#files.get(path);
    if (!entry) {
      throw new Error(`Archive directory entry not found: ${path}`);
    }

    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    const handle = await open(entry.absPath, flags);
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new Error(`Archive entry is not a regular file: ${path}`);
      }
      if (info.size > this.#maxSingleReadBytes) {
        throw new Error(
          `Archive entry "${path}" (${info.size} bytes) exceeds max single read limit (${this.#maxSingleReadBytes} bytes).`
        );
      }
      return await readExactFromHandle(handle, 0, info.size);
    } finally {
      await handle.close();
    }
  }
}

/**
 * ローカルパス（ZIP ファイルまたは展開済みディレクトリ）を `ArchiveSource` として開く。
 */
export const openArchiveSourceFromPath = async (
  targetPath: string,
  options?: { zipLimits?: ZipReaderLimits; directoryOptions?: NodeDirectoryArchiveOptions }
): Promise<ArchiveSource> => {
  const absPath = resolve(targetPath);
  const info = await lstat(absPath);
  if (info.isSymbolicLink()) {
    // トップレベルパスのシンボリックリンクは解決後が通常ファイル/ディレクトリであれば許可しない方が安全か？
    // 利用者が symlink 経由でアーカイブを指定するケースもあるため、通常ファイル/ディレクトリのみ受け入れる
    const resolvedInfo = await open(absPath, fsConstants.O_RDONLY).then(async (h) => {
      try {
        return await h.stat();
      } finally {
        await h.close();
      }
    });
    if (resolvedInfo.isDirectory()) {
      return NodeDirectoryArchiveSource.open(absPath, options?.directoryOptions);
    }
    if (resolvedInfo.isFile()) {
      return NodeZipFileArchiveSource.open(absPath, options?.zipLimits);
    }
    throw new Error(`Unsupported archive target type (expected file or directory): ${absPath}`);
  }

  if (info.isDirectory()) {
    return NodeDirectoryArchiveSource.open(absPath, options?.directoryOptions);
  }
  if (info.isFile()) {
    return NodeZipFileArchiveSource.open(absPath, options?.zipLimits);
  }
  throw new Error(`Unsupported archive target type (expected file or directory): ${absPath}`);
};

/**
 * ローカルパス（ZIP ファイルまたは展開済みディレクトリ）から Herita アーカイブを開く。
 */
export const openArchiveFromPath = async (
  targetPath: string,
  options?: OpenArchiveOptions & {
    zipLimits?: ZipReaderLimits;
    directoryOptions?: NodeDirectoryArchiveOptions;
  }
): Promise<OpenedArchive> => {
  const source = await openArchiveSourceFromPath(targetPath, {
    zipLimits: options?.zipLimits,
    directoryOptions: options?.directoryOptions,
  });

  try {
    return await openArchive(source, options);
  } catch (error) {
    await source.close?.();
    throw error;
  }
};
