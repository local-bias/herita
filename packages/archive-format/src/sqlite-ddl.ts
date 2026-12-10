import { SQLITE_APPLICATION_ID, SQLITE_PAGE_SIZE, SQLITE_USER_VERSION } from './constants.ts';

/**
 * ビルダーがインメモリ構築時に高速化のために適用するセッション限定 PRAGMA（フォーマット構造自体には影響しない）。
 */
export const RECORDS_SQLITE_BUILD_PRAGMAS = `
PRAGMA synchronous = OFF;
PRAGMA temp_store = MEMORY;
`;

/**
 * `records.sqlite` の正本 DDL（v1）。
 * - 単一ファイル完結・HTTP Range 読み取りを前提に、ページサイズ・application_id・user_version・DELETE ジャーナルモードを指定する。
 * - herita 正規化フィールド値マップを `records.fields_json` に、元システムの無加工原データを `records.source_raw_json` に分離保持する。
 * - 検索・結合・ソート用の型付き値を `field_values` へ派生させる。
 * - フィールドに属さないレコード付随データ（本文・コメント・変更履歴）を専用列・専用テーブルに保持する。
 * - 添付は所有者種別（field / record / comment）付きで `attachments` に記録する。
 * - 日本語部分一致をオフラインで高速に行うため FTS5 の `trigram` トークナイザを用いる（読み取り側は未作成でも LIKE 走査にフォールバック可能）。
 */
export const RECORDS_SQLITE_DDL = `
PRAGMA application_id = ${SQLITE_APPLICATION_ID};
PRAGMA user_version = ${SQLITE_USER_VERSION};
PRAGMA page_size = ${SQLITE_PAGE_SIZE};
PRAGMA journal_mode = DELETE;

CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE records (
  record_id TEXT PRIMARY KEY,
  revision TEXT,
  created_at TEXT,
  updated_at TEXT,
  creator_id TEXT,
  creator_name TEXT,
  modifier_id TEXT,
  modifier_name TEXT,
  fields_json TEXT NOT NULL,
  body_format TEXT,
  body TEXT,
  source_raw_json TEXT,
  creator_json TEXT,
  modifier_json TEXT
);

CREATE INDEX idx_records_updated_at ON records(updated_at);
CREATE INDEX idx_records_created_at ON records(created_at);

CREATE TABLE field_values (
  id INTEGER PRIMARY KEY,
  record_id TEXT NOT NULL,
  field_code TEXT NOT NULL,
  subtable_code TEXT,
  row_id TEXT,
  value_type TEXT NOT NULL,
  text_value TEXT,
  num_value REAL,
  date_value TEXT,
  raw_value_json TEXT
);

CREATE INDEX idx_field_values_code_text ON field_values(field_code, subtable_code, text_value, record_id);
CREATE INDEX idx_field_values_code_num ON field_values(field_code, subtable_code, num_value, record_id);
CREATE INDEX idx_field_values_code_date ON field_values(field_code, subtable_code, date_value, record_id);
CREATE INDEX idx_field_values_record_field ON field_values(record_id, field_code, subtable_code);

CREATE TABLE attachments (
  attachment_id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL,
  owner_kind TEXT NOT NULL,
  owner_id TEXT,
  field_code TEXT,
  subtable_code TEXT,
  row_id TEXT,
  source_file_id TEXT,
  original_name TEXT NOT NULL,
  archive_path TEXT,
  mime_type TEXT,
  size_bytes INTEGER,
  sha256 TEXT,
  status TEXT NOT NULL,
  error_message TEXT,
  external_url TEXT
);

CREATE INDEX idx_attachments_record ON attachments(record_id);

CREATE TABLE record_comments (
  record_id TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  parent_comment_id TEXT,
  author_id TEXT,
  author_name TEXT,
  created_at TEXT,
  updated_at TEXT,
  body_format TEXT NOT NULL,
  body TEXT NOT NULL,
  mentions_json TEXT,
  source_raw_json TEXT,
  author_json TEXT,
  visibility TEXT,
  visibility_detail TEXT,
  PRIMARY KEY (record_id, comment_id)
);

CREATE INDEX idx_record_comments_created ON record_comments(record_id, created_at);

CREATE TABLE record_history (
  record_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  occurred_at TEXT,
  actor_id TEXT,
  actor_name TEXT,
  kind TEXT NOT NULL,
  summary TEXT,
  changes_json TEXT,
  source_raw_json TEXT,
  actor_json TEXT,
  PRIMARY KEY (record_id, event_id)
);

CREATE INDEX idx_record_history_occurred ON record_history(record_id, occurred_at);

CREATE VIRTUAL TABLE records_fts USING fts5(
  record_id UNINDEXED,
  search_text,
  tokenize = 'trigram'
);
`;

/**
 * 読み取り専用・HTTP Range 読み取り向けのファイナライズ SQL。
 * `ANALYZE` で統計情報（`sqlite_stat1`）を生成してから `VACUUM` で単一ファイルへ連続配置する。
 */
export const RECORDS_SQLITE_FINALIZE_SQL = `
ANALYZE;
PRAGMA journal_mode = DELETE;
VACUUM;
`;
