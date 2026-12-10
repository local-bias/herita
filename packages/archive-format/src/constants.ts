export const ARCHIVE_FORMAT_ID = 'herita-archive' as const;
export const ARCHIVE_FORMAT_VERSION = '1.1.0' as const;
export const ARCHIVE_FORMAT_MAJOR = 1 as const;
export const ARCHIVE_MEDIA_TYPE = 'application/vnd.herita.archive+zip' as const;
export const ARCHIVE_RECOMMENDED_EXTENSION = '.herita.zip' as const;
export const SQLITE_PAGE_SIZE = 4096 as const;
/** SQLite PRAGMA application_id: ASCII 'HRT1' (herita Archive Format v1) */
export const SQLITE_APPLICATION_ID = 0x48525431 as const;
/** SQLite PRAGMA user_version: records.sqlite schema revision within format v1 */
export const SQLITE_USER_VERSION = 1 as const;

export const ARCHIVE_ROOT_FILES = {
  manifest: 'manifest.json',
  relations: 'relations.json',
  checksums: 'checksums.json',
  readme: 'README.md',
} as const;

export const getArchiveCollectionDir = (archiveCollectionId: string): string =>
  `collections/${archiveCollectionId}`;

export const getArchiveCollectionFilePaths = (archiveCollectionId: string) => {
  const dir = getArchiveCollectionDir(archiveCollectionId);
  return {
    schema: `${dir}/schema.json`,
    sourceSchema: `${dir}/source-schema.json`,
    layout: `${dir}/layout.json`,
    views: `${dir}/views.json`,
    recordsSqlite: `${dir}/records.sqlite`,
    artifactsDir: `${dir}/artifacts`,
    attachmentsDir: `${dir}/attachments`,
  } as const;
};

/**
 * 数値インデックスから安定したパッケージ内部コレクションID（例: c001, c002, ...）を生成する。
 */
export const formatArchiveCollectionId = (index: number): string =>
  `c${String(index + 1).padStart(3, '0')}`;

/**
 * 数値インデックスから安定したリレーションID（例: r001, r002, ...）を生成する。
 */
export const formatRelationId = (index: number): string => `r${String(index + 1).padStart(3, '0')}`;

/**
 * 数値インデックスから安定した添付ファイル内部ID（例: att000001, ...）を生成する。
 */
export const formatAttachmentId = (index: number): string =>
  `att${String(index + 1).padStart(6, '0')}`;

export type ParsedFormatVersion = {
  major: number;
  minor: number;
  patch: number;
};

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export const parseFormatVersion = (version: string): ParsedFormatVersion | null => {
  const match = SEMVER_RE.exec(version.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  return { major, minor, patch };
};

export class UnsupportedFormatVersionError extends Error {
  readonly version: string;
  readonly supportedMajor: number;

  constructor(version: string, supportedMajor: number = ARCHIVE_FORMAT_MAJOR) {
    super(
      `Unsupported archive format version "${version}". This reader supports major version ${supportedMajor}.x.x.`
    );
    this.name = 'UnsupportedFormatVersionError';
    this.version = version;
    this.supportedMajor = supportedMajor;
  }
}

/**
 * フォーマットバージョンが本実装で対応するメジャーバージョン（v1.x.x）であることを検証する。
 */
export const assertCompatibleFormatVersion = (version: string): ParsedFormatVersion => {
  const parsed = parseFormatVersion(version);
  if (!parsed || parsed.major !== ARCHIVE_FORMAT_MAJOR) {
    throw new UnsupportedFormatVersionError(version, ARCHIVE_FORMAT_MAJOR);
  }
  return parsed;
};
