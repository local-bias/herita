import {
  ARCHIVE_FORMAT_VERSION,
  type ArchiveAttachmentRecordInput,
  type CanonicalRecordInput,
  type NormalizedField,
  RECORDS_SQLITE_BUILD_PRAGMAS,
  RECORDS_SQLITE_DDL,
  RECORDS_SQLITE_FINALIZE_SQL,
} from '@herita/archive-format';
import type { Database, PreparedStatement } from '@sqlite.org/sqlite-wasm';
import { type ExtractedRecordBundle, extractRecordForSqlite } from './field-extractor.ts';
import { loadSqlite3 } from './sqlite-loader.ts';

export type BuildRecordsSqliteParams = {
  archiveCollectionId: string;
  sourceCollectionId: string;
  collectionName: string;
  createdAt: string;
  schemaFields: readonly NormalizedField[];
  records: readonly CanonicalRecordInput[];
  attachments: readonly ArchiveAttachmentRecordInput[];
  overrideWasmBinary?: Uint8Array;
};

export type BuiltRecordsSqlite = {
  bytes: Uint8Array;
  /** 規定の日時形式でないため日時索引に載らなかった値の件数（値そのものは `fields_json` に保持） */
  invalidTemporalValueCount: number;
};

type BindValue = string | number | null;

const SQL = {
  meta: 'INSERT INTO meta (key, value) VALUES (?, ?)',
  record: `INSERT INTO records (
      record_id, revision, created_at, updated_at,
      creator_id, creator_name, modifier_id, modifier_name,
      fields_json, body_format, body, source_raw_json,
      creator_json, modifier_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  fieldValue: `INSERT INTO field_values (
      record_id, field_code, subtable_code, row_id,
      value_type, text_value, num_value, date_value, raw_value_json
    ) VALUES (?, ?, ?, ?, ?, ?, CAST(? AS REAL), ?, ?)`,
  fts: 'INSERT INTO records_fts (record_id, search_text) VALUES (?, ?)',
  comment: `INSERT INTO record_comments (
      record_id, comment_id, parent_comment_id, author_id, author_name,
      created_at, updated_at, body_format, body, mentions_json, source_raw_json,
      author_json, visibility, visibility_detail
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  history: `INSERT INTO record_history (
      record_id, event_id, occurred_at, actor_id, actor_name,
      kind, summary, changes_json, source_raw_json, actor_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  attachment: `INSERT INTO attachments (
      attachment_id, record_id, owner_kind, owner_id, field_code, subtable_code, row_id,
      source_file_id, original_name, archive_path, mime_type, size_bytes,
      sha256, status, error_message, external_url
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
} as const;

type Statements = Record<keyof typeof SQL, PreparedStatement>;

const run = (stmt: PreparedStatement, values: BindValue[]): void => {
  stmt.bind(values).step();
  stmt.reset(true);
};

const insertRecordBundle = (stmts: Statements, bundle: ExtractedRecordBundle): void => {
  const { meta } = bundle;
  run(stmts.record, [
    meta.recordId,
    meta.revision,
    meta.createdAt,
    meta.updatedAt,
    meta.creatorId,
    meta.creatorName,
    meta.modifierId,
    meta.modifierName,
    meta.fieldsJson,
    meta.bodyFormat,
    meta.body,
    meta.sourceRawJson,
    meta.creatorJson,
    meta.modifierJson,
  ]);
  for (const fv of bundle.fieldValues) {
    run(stmts.fieldValue, [
      fv.recordId,
      fv.fieldCode,
      fv.subtableCode,
      fv.rowId,
      fv.valueType,
      fv.textValue,
      fv.numValue !== null ? String(fv.numValue) : null,
      fv.dateValue,
      fv.rawValueJson,
    ]);
  }
  for (const c of bundle.comments) {
    run(stmts.comment, [
      c.recordId,
      c.commentId,
      c.parentCommentId,
      c.authorId,
      c.authorName,
      c.createdAt,
      c.updatedAt,
      c.bodyFormat,
      c.body,
      c.mentionsJson,
      c.sourceRawJson,
      c.authorJson,
      c.visibility,
      c.visibilityDetail,
    ]);
  }
  for (const h of bundle.history) {
    run(stmts.history, [
      h.recordId,
      h.eventId,
      h.occurredAt,
      h.actorId,
      h.actorName,
      h.kind,
      h.summary,
      h.changesJson,
      h.sourceRawJson,
      h.actorJson,
    ]);
  }
  run(stmts.fts, [meta.recordId, bundle.searchText]);
};

const insertAttachment = (stmts: Statements, att: ArchiveAttachmentRecordInput): void => {
  run(stmts.attachment, [
    att.attachmentId,
    att.recordId,
    att.ownerKind,
    att.ownerId,
    att.fieldCode,
    att.subtableCode,
    att.rowId,
    att.sourceFileId,
    att.originalName,
    att.archivePath,
    att.mimeType,
    att.sizeBytes,
    att.sha256,
    att.status,
    att.errorMessage,
    att.externalUrl ?? null,
  ]);
};

const prepareStatements = (db: Database): Statements => {
  const prepared: Partial<Statements> = {};
  try {
    for (const key of Object.keys(SQL) as Array<keyof typeof SQL>) {
      prepared[key] = db.prepare(SQL[key]);
    }
    return prepared as Statements;
  } catch (error) {
    for (const stmt of Object.values(prepared)) stmt?.finalize();
    throw error;
  }
};

const insertAll = (db: Database, stmts: Statements, params: BuildRecordsSqliteParams): number => {
  let invalidTemporalValueCount = 0;
  db.exec('BEGIN TRANSACTION;');
  try {
    const metaPairs: Array<[string, string]> = [
      ['format_version', ARCHIVE_FORMAT_VERSION],
      ['archive_collection_id', params.archiveCollectionId],
      ['source_collection_id', params.sourceCollectionId],
      ['collection_name', params.collectionName],
      ['created_at', params.createdAt],
      ['record_count', String(params.records.length)],
      ['attachment_count', String(params.attachments.length)],
    ];
    for (const pair of metaPairs) run(stmts.meta, pair);

    for (const record of params.records) {
      const bundle = extractRecordForSqlite(record, params.schemaFields);
      invalidTemporalValueCount += bundle.invalidTemporalValueCount;
      insertRecordBundle(stmts, bundle);
    }
    for (const att of params.attachments) insertAttachment(stmts, att);

    db.exec('COMMIT;');
    return invalidTemporalValueCount;
  } catch (error) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ロールバック失敗は元のエラーを優先して握りつぶす
    }
    throw error;
  }
};

/**
 * 1 コレクション分の `records.sqlite` 単一バイナリを生成する。
 */
export const buildRecordsSqlite = async (
  params: BuildRecordsSqliteParams
): Promise<BuiltRecordsSqlite> => {
  const sqlite3 = await loadSqlite3(params.overrideWasmBinary);
  const db = new sqlite3.oo1.DB(':memory:', 'c');

  try {
    db.exec(RECORDS_SQLITE_DDL);
    db.exec(RECORDS_SQLITE_BUILD_PRAGMAS);
    const stmts = prepareStatements(db);
    let invalidTemporalValueCount: number;
    try {
      invalidTemporalValueCount = insertAll(db, stmts, params);
    } finally {
      for (const stmt of Object.values(stmts)) stmt.finalize();
    }

    db.exec(RECORDS_SQLITE_FINALIZE_SQL);

    if (!db.pointer) {
      throw new Error('SQLite database pointer is not available for export');
    }
    const exported = sqlite3.capi.sqlite3_js_db_export(db.pointer);
    return { bytes: new Uint8Array(exported), invalidTemporalValueCount };
  } finally {
    db.close();
  }
};
