import type { NormalizedField } from '@herita/archive-format';
import {
  convertKintoneCommentsToCanonical as _convertKintoneCommentsToCanonical,
  convertKintoneFormFieldsToNormalized as _convertKintoneFormFieldsToNormalized,
  convertKintoneLayoutToNormalized as _convertKintoneLayoutToNormalized,
  convertKintoneRecordToCanonical as _convertKintoneRecordToCanonical,
  convertKintoneViewsToNormalized as _convertKintoneViewsToNormalized,
  extractKintoneGroupLabels as _extractKintoneGroupLabels,
  KINTONE_RECORD_ID_FIELD as _KINTONE_RECORD_ID_FIELD,
  type KintoneFieldTypeOptions as _KintoneFieldTypeOptions,
  type KintoneNormalizedSchemaFields as _KintoneNormalizedSchemaFields,
  type KintoneRawFieldValue as _KintoneRawFieldValue,
  type KintoneRawRecord as _KintoneRawRecord,
  mapKintoneFieldType as _mapKintoneFieldType,
  parseKintoneFilterToRelationFilter as _parseKintoneFilterToRelationFilter,
  parseKintoneSortToRelationSort as _parseKintoneSortToRelationSort,
} from './adapters/kintone.ts';

// ---------------------------------------------------------------------------
// 汎用コア公開 API（明示的な名前付き export のみ公開し、内部ヘルパーを隠蔽）
// ---------------------------------------------------------------------------

export { decodeUtf8, encodeJson, encodeUtf8, sha256Hex } from './crypto/checksum.ts';
export {
  type CsvExportOptions,
  exportRecordsToCsv,
  exportRecordsToJson,
  type JsonExportOptions,
} from './exporter/re-exporter.ts';
export {
  type ArchiveFormatVariant,
  ArchiveIntegrityError,
  ArchiveLoadError,
  type ArchiveVerificationReport,
  type ArchiveVerificationStatus,
  type ChecksumMismatch,
  type LoadedArchiveCollection,
  type OpenArchiveOptions,
  OpenedArchive,
  openArchive,
  type ReadArtifactResult,
  type ReadAttachmentResult,
  verifyArchiveSource,
} from './reader/archive-reader.ts';
export {
  type AttachmentPreviewKind,
  classifyAttachmentPreview,
  extractNormalizedAttachmentExtension,
  isSafePlainTextAttachment,
  verifyAttachmentMagicBytes,
} from './security/attachment-safety.ts';
export {
  type ArchiveSource,
  type ArchiveSourceEntryInfo,
  type ArchiveSourceKind,
  DirectoryHandleArchiveSource,
  FileListArchiveSource,
  MemoryArchiveSource,
  ZipArchiveSource,
} from './source/archive-source.ts';
export type { DiscoveredAttachmentRef } from './sqlite/attachment-refs.ts';
export {
  type BuildRecordsSqliteParams,
  type BuiltRecordsSqlite,
  buildRecordsSqlite,
} from './sqlite/sqlite-builder.ts';
export { loadSqlite3 } from './sqlite/sqlite-loader.ts';
export {
  CollectionSqliteReader,
  MalformedSqliteError,
  type RecordFieldFilter,
  type RecordFilterOperator,
  type RecordQueryParams,
  type RecordQueryResult,
  type RecordSortSpec,
  type StoredAttachment,
  type StoredComment,
  type StoredHistoryEntry,
  type StoredRecord,
} from './sqlite/sqlite-reader.ts';
export {
  type ArchiveCollectionArtifactInput,
  type ArchiveCollectionBuildInput,
  ArchiveWriteError,
  type BuildArchiveParams,
  type BuiltArchiveBundle,
  buildArchiveBundle,
  DEFAULT_ATTACHMENT_CONCURRENCY,
  DEFAULT_KNOWN_LIMITATIONS,
  MAX_ARCHIVE_ENTRY_BYTES,
} from './writer/archive-builder.ts';
export {
  type MigrateArchiveOptions,
  type MigrateArchiveResult,
  migrateArchive,
} from './writer/archive-migrator.ts';
export { generateArchiveReadme } from './writer/readme-generator.ts';
export {
  type BinarySliceSource,
  createBlobSliceSource,
  createBytesSliceSource,
  RandomAccessZipReader,
  type ZipEntryMeta,
  ZipFormatError,
  type ZipReaderLimits,
  ZipSecurityError,
} from './zip/zip-reader.ts';
export {
  collectZipBytes,
  createUncompressedZipStream,
  type ZipStreamEntry,
} from './zip/zip-writer.ts';

// ---------------------------------------------------------------------------
// kintone アダプター 1.x 後方互換 re-export（非推奨）
// 新規利用者は `@herita/archive-core/adapters/kintone` から import してください。
// ---------------------------------------------------------------------------

/** @deprecated `@herita/archive-core/adapters/kintone` から import してください。v2.0.0 でルート公開を終了予定です。 */
export type KintoneFieldTypeOptions = _KintoneFieldTypeOptions;
/** @deprecated `@herita/archive-core/adapters/kintone` から import してください。v2.0.0 でルート公開を終了予定です。 */
export type KintoneNormalizedSchemaFields = _KintoneNormalizedSchemaFields;
/** @deprecated `@herita/archive-core/adapters/kintone` から import してください。v2.0.0 でルート公開を終了予定です。 */
export type KintoneRawFieldValue = _KintoneRawFieldValue;
/** @deprecated `@herita/archive-core/adapters/kintone` から import してください。v2.0.0 でルート公開を終了予定です。 */
export type KintoneRawRecord = _KintoneRawRecord;
/** @deprecated `@herita/archive-core/adapters/kintone` から import してください。v2.0.0 でルート公開を終了予定です。 */
export const KINTONE_RECORD_ID_FIELD: NormalizedField = _KINTONE_RECORD_ID_FIELD;
/** @deprecated `@herita/archive-core/adapters/kintone` から import してください。v2.0.0 でルート公開を終了予定です。 */
export const mapKintoneFieldType = _mapKintoneFieldType;
/** @deprecated `@herita/archive-core/adapters/kintone` から import してください。v2.0.0 でルート公開を終了予定です。 */
export const convertKintoneFormFieldsToNormalized = _convertKintoneFormFieldsToNormalized;
/** @deprecated `@herita/archive-core/adapters/kintone` から import してください。v2.0.0 でルート公開を終了予定です。 */
export const convertKintoneRecordToCanonical = _convertKintoneRecordToCanonical;
/** @deprecated `@herita/archive-core/adapters/kintone` から import してください。v2.0.0 でルート公開を終了予定です。 */
export const convertKintoneCommentsToCanonical = _convertKintoneCommentsToCanonical;
/** @deprecated `@herita/archive-core/adapters/kintone` から import してください。v2.0.0 でルート公開を終了予定です。 */
export const extractKintoneGroupLabels = _extractKintoneGroupLabels;
/** @deprecated `@herita/archive-core/adapters/kintone` から import してください。v2.0.0 でルート公開を終了予定です。 */
export const convertKintoneLayoutToNormalized = _convertKintoneLayoutToNormalized;
/** @deprecated `@herita/archive-core/adapters/kintone` から import してください。v2.0.0 でルート公開を終了予定です。 */
export const convertKintoneViewsToNormalized = _convertKintoneViewsToNormalized;
/** @deprecated `@herita/archive-core/adapters/kintone` から import してください。v2.0.0 でルート公開を終了予定です。 */
export const parseKintoneFilterToRelationFilter = _parseKintoneFilterToRelationFilter;
/** @deprecated `@herita/archive-core/adapters/kintone` から import してください。v2.0.0 でルート公開を終了予定です。 */
export const parseKintoneSortToRelationSort = _parseKintoneSortToRelationSort;
