import {
  collectZipBytes,
  encodeJson,
  encodeUtf8,
  loadSqlite3,
  sha256Hex,
  type ZipStreamEntry,
} from '@herita/archive-core';
import {
  SQLITE_APPLICATION_ID,
  SQLITE_PAGE_SIZE,
  SQLITE_USER_VERSION,
} from '@herita/archive-format';

const LEGACY_SQLITE_DDL = `
PRAGMA page_size = ${SQLITE_PAGE_SIZE};
PRAGMA journal_mode = DELETE;
PRAGMA synchronous = OFF;
PRAGMA temp_store = MEMORY;

CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE records (
  record_id TEXT PRIMARY KEY,
  revision INTEGER,
  created_at TEXT,
  updated_at TEXT,
  creator_code TEXT,
  creator_name TEXT,
  modifier_code TEXT,
  modifier_name TEXT,
  raw_json TEXT NOT NULL
);

CREATE INDEX idx_records_updated_at ON records(updated_at);
CREATE INDEX idx_records_created_at ON records(created_at);

CREATE TABLE field_values (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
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

CREATE INDEX idx_field_values_code_text ON field_values(field_code, text_value, record_id);
CREATE INDEX idx_field_values_code_num ON field_values(field_code, num_value, record_id);
CREATE INDEX idx_field_values_code_date ON field_values(field_code, date_value, record_id);
CREATE INDEX idx_field_values_record ON field_values(record_id);

CREATE TABLE attachments (
  attachment_id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL,
  field_code TEXT NOT NULL,
  subtable_code TEXT,
  row_id TEXT,
  file_key TEXT,
  original_name TEXT NOT NULL,
  archive_path TEXT,
  mime_type TEXT,
  size_bytes INTEGER,
  sha256 TEXT,
  status TEXT NOT NULL,
  error_message TEXT
);

CREATE INDEX idx_attachments_record ON attachments(record_id);

CREATE VIRTUAL TABLE records_fts USING fts5(
  record_id UNINDEXED,
  search_text,
  tokenize = 'trigram'
);
`;

type LegacySqliteSpec = {
  appId: string;
  sourceAppId: string;
  appName: string;
  records: Array<{
    recordId: string;
    revision: number;
    createdAt: string;
    updatedAt: string;
    creatorCode: string;
    creatorName: string;
    raw: Record<string, { type: string; value: unknown }>;
    fieldValues: Array<{
      fieldCode: string;
      valueType: string;
      textValue: string | null;
      numValue: number | null;
      dateValue: string | null;
    }>;
    searchText: string;
  }>;
  attachments?: Array<{
    attachmentId: string;
    recordId: string;
    fieldCode: string;
    fileKey: string;
    originalName: string;
    archivePath: string | null;
    mimeType: string;
    sizeBytes: number;
    sha256: string | null;
    status: 'saved' | 'failed' | 'skipped';
    errorMessage?: string | null;
  }>;
};

const buildLegacySqliteBytes = async (spec: LegacySqliteSpec): Promise<Uint8Array> => {
  const sqlite3 = await loadSqlite3();
  const db = new sqlite3.oo1.DB(':memory:', 'c');
  try {
    db.exec(LEGACY_SQLITE_DDL);
    db.exec('BEGIN TRANSACTION;');
    const metaPairs: Array<[string, string]> = [
      ['format_version', '1.0.0'],
      ['archive_app_id', spec.appId],
      ['source_app_id', spec.sourceAppId],
      ['app_name', spec.appName],
      ['record_count', String(spec.records.length)],
    ];
    for (const [k, v] of metaPairs) {
      db.exec({ sql: 'INSERT INTO meta (key, value) VALUES (?, ?)', bind: [k, v] });
    }
    for (const rec of spec.records) {
      db.exec({
        sql: `INSERT INTO records (
          record_id, revision, created_at, updated_at,
          creator_code, creator_name, modifier_code, modifier_name, raw_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        bind: [
          rec.recordId,
          rec.revision,
          rec.createdAt,
          rec.updatedAt,
          rec.creatorCode,
          rec.creatorName,
          rec.creatorCode,
          rec.creatorName,
          JSON.stringify(rec.raw),
        ],
      });
      for (const fv of rec.fieldValues) {
        db.exec({
          sql: `INSERT INTO field_values (
            record_id, field_code, subtable_code, row_id,
            value_type, text_value, num_value, date_value, raw_value_json
          ) VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, NULL)`,
          bind: [rec.recordId, fv.fieldCode, fv.valueType, fv.textValue, fv.numValue, fv.dateValue],
        });
      }
      db.exec({
        sql: 'INSERT INTO records_fts (record_id, search_text) VALUES (?, ?)',
        bind: [rec.recordId, rec.searchText],
      });
    }
    for (const att of spec.attachments ?? []) {
      db.exec({
        sql: `INSERT INTO attachments (
          attachment_id, record_id, field_code, subtable_code, row_id,
          file_key, original_name, archive_path, mime_type, size_bytes,
          sha256, status, error_message
        ) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
        bind: [
          att.attachmentId,
          att.recordId,
          att.fieldCode,
          att.fileKey,
          att.originalName,
          att.archivePath,
          att.mimeType,
          att.sizeBytes,
          att.sha256,
          att.status,
          att.errorMessage ?? null,
        ],
      });
    }
    db.exec('COMMIT;');
    db.exec('PRAGMA journal_mode = DELETE; VACUUM;');
    return new Uint8Array(sqlite3.capi.sqlite3_js_db_export(db.pointer!));
  } finally {
    db.close();
  }
};

export type BuiltLegacyArchive = {
  zipBytes: Uint8Array;
  entries: Map<string, Uint8Array>;
};

/**
 * 旧プロトタイプ形式（`origin/main` 時点の `apps/` 構造・`manifest.apps`・`records.raw_json`・`attachments.file_key`）
 * を忠実に再現した凍結回帰テスト用アーカイブを生成する。
 */
export const buildLegacyPrototypeArchive = async (): Promise<BuiltLegacyArchive> => {
  const entries = new Map<string, Uint8Array>();
  const checksums: Record<string, { sha256: string; bytes: number }> = {};

  const add = async (path: string, bytes: Uint8Array, recordChecksum = true) => {
    entries.set(path, bytes);
    if (recordChecksum) {
      checksums[path] = { sha256: await sha256Hex(bytes), bytes: bytes.byteLength };
    }
  };

  const invoiceBytes = encodeUtf8('LEGACY-PDF-CONTENT-2025');
  const invoiceSha = await sha256Hex(invoiceBytes);
  const invoicePath = 'apps/a001/attachments/att000001_invoice.pdf';
  await add(invoicePath, invoiceBytes);

  // a001: 案件管理（起点・管理者権限で完全取得）
  const a001SourceSchema = {
    properties: {
      レコード番号: { type: 'RECORD_NUMBER', code: 'レコード番号', label: 'レコード番号' },
      project_code: { type: 'SINGLE_LINE_TEXT', code: 'project_code', label: '案件コード' },
      customer_code: { type: 'SINGLE_LINE_TEXT', code: 'customer_code', label: '顧客コード' },
      customer_name: { type: 'SINGLE_LINE_TEXT', code: 'customer_name', label: '顧客名（コピー）' },
      amount: { type: 'NUMBER', code: 'amount', label: '金額', unit: '円', unitPosition: 'AFTER' },
      contact_mail: { type: 'LINK', code: 'contact_mail', label: '連絡先メール', protocol: 'MAIL' },
      closed_at: { type: 'DATETIME', code: 'closed_at', label: '成約日時' },
      meeting_time: { type: 'TIME', code: 'meeting_time', label: '打合せ時刻' },
      files: { type: 'FILE', code: 'files', label: '添付' },
      grp_basic: { type: 'GROUP', code: 'grp_basic', label: '基本情報' },
    },
  };
  await add('apps/a001/source-schema.json', encodeJson(a001SourceSchema));
  await add(
    'apps/a001/schema.json',
    encodeJson({
      formatVersion: '1.0.0',
      archiveAppId: 'a001',
      sourceSystem: 'kintone',
      sourceAppId: '101',
      guestSpaceId: null,
      name: '案件管理',
      revision: '12',
      fields: [
        { code: 'レコード番号', label: 'レコード番号', type: 'RECORD_NUMBER' },
        { code: 'project_code', label: '案件コード', type: 'SINGLE_LINE_TEXT' },
        {
          code: 'customer_code',
          label: '顧客コード',
          type: 'SINGLE_LINE_TEXT',
          lookup: {
            relatedAppId: '102',
            relatedKeyField: 'code',
            fieldMappings: [{ field: 'customer_name', relatedField: 'company_name' }],
          },
        },
        { code: 'customer_name', label: '顧客名（コピー）', type: 'SINGLE_LINE_TEXT' },
        { code: 'amount', label: '金額', type: 'NUMBER' },
        { code: 'contact_mail', label: '連絡先メール', type: 'LINK' },
        { code: 'closed_at', label: '成約日時', type: 'DATETIME' },
        { code: 'meeting_time', label: '打合せ時刻', type: 'TIME' },
        { code: 'files', label: '添付', type: 'FILE' },
        {
          code: 'related_quotes',
          label: '関連見積',
          type: 'REFERENCE_TABLE',
          referenceTable: {
            relatedAppId: '102',
            conditionField: 'customer_code',
            relatedConditionField: 'code',
          },
        },
      ],
    })
  );
  await add(
    'apps/a001/layout.json',
    encodeJson({
      layout: [
        {
          type: 'GROUP',
          code: 'grp_basic',
          layout: [{ type: 'ROW', fields: [{ code: 'project_code' }, { code: 'customer_code' }] }],
        },
        { type: 'ROW', fields: [{ code: 'amount' }, { code: 'contact_mail' }] },
      ],
    })
  );
  await add(
    'apps/a001/views.json',
    encodeJson({
      views: {
        all: {
          id: '1',
          name: 'すべての案件',
          type: 'LIST',
          fields: ['project_code', 'customer_name', 'amount'],
          filterCond: 'closed_at >= TODAY()',
          sort: 'amount desc',
          index: '0',
        },
      },
    })
  );
  await add(
    'apps/a001/app-settings.json',
    encodeJson({ name: '案件管理', icon: { type: 'PRESET' } })
  );
  await add('apps/a001/actions.json', encodeJson({ actions: { 見積作成: { id: '1' } } }));

  const a001Sqlite = await buildLegacySqliteBytes({
    appId: 'a001',
    sourceAppId: '101',
    appName: '案件管理',
    records: [
      {
        recordId: '1',
        revision: 3,
        createdAt: '2025-11-01T00:00:00Z',
        updatedAt: '2025-11-02T00:00:00Z',
        creatorCode: 'sato',
        creatorName: '佐藤 健',
        raw: {
          $id: { type: '__ID__', value: '1' },
          $revision: { type: '__REVISION__', value: '3' },
          レコード番号: { type: 'RECORD_NUMBER', value: 'PRJ-1' },
          project_code: { type: 'SINGLE_LINE_TEXT', value: 'P-001' },
          customer_code: { type: 'SINGLE_LINE_TEXT', value: 'CUST-A' },
          // マスタ現在値（株式会社アルファ・改称後）と意図的に異なるコピー済み値
          customer_name: { type: 'SINGLE_LINE_TEXT', value: '旧アルファ商事' },
          amount: { type: 'NUMBER', value: '1200000' },
          contact_mail: { type: 'LINK', value: 'sales@alpha.example' },
          closed_at: { type: 'DATETIME', value: '2025-11-01T00:00:00Z' },
          meeting_time: { type: 'TIME', value: '09:30' },
          files: {
            type: 'FILE',
            value: [
              {
                fileKey: 'fk-legacy-1',
                name: 'invoice.pdf',
                contentType: 'application/pdf',
                size: String(invoiceBytes.byteLength),
              },
            ],
          },
        },
        fieldValues: [
          {
            fieldCode: 'project_code',
            valueType: 'SINGLE_LINE_TEXT',
            textValue: 'P-001',
            numValue: null,
            dateValue: null,
          },
          {
            fieldCode: 'customer_code',
            valueType: 'SINGLE_LINE_TEXT',
            textValue: 'CUST-A',
            numValue: null,
            dateValue: null,
          },
          {
            fieldCode: 'customer_name',
            valueType: 'SINGLE_LINE_TEXT',
            textValue: '旧アルファ商事',
            numValue: null,
            dateValue: null,
          },
          {
            fieldCode: 'amount',
            valueType: 'NUMBER',
            textValue: '1200000',
            numValue: 1200000,
            dateValue: null,
          },
          {
            fieldCode: 'closed_at',
            valueType: 'DATETIME',
            textValue: '2025-11-01T00:00:00Z',
            numValue: null,
            dateValue: '2025-11-01T00:00:00Z',
          },
          {
            // 旧 SQLite は TIME の date_value を NULL のまま text_value のみ格納していた
            fieldCode: 'meeting_time',
            valueType: 'TIME',
            textValue: '09:30',
            numValue: null,
            dateValue: null,
          },
        ],
        searchText: '1 P-001 CUST-A 旧アルファ商事 佐藤 健 invoice.pdf',
      },
    ],
    attachments: [
      {
        attachmentId: 'att000001',
        recordId: '1',
        fieldCode: 'files',
        fileKey: 'fk-legacy-1',
        originalName: 'invoice.pdf',
        archivePath: invoicePath,
        mimeType: 'application/pdf',
        sizeBytes: invoiceBytes.byteLength,
        sha256: invoiceSha,
        status: 'saved',
      },
    ],
  });
  await add('apps/a001/records.sqlite', a001Sqlite);

  // a002: 顧客マスタ（一般ユーザー取得 → accessScope: scoped）
  await add(
    'apps/a002/schema.json',
    encodeJson({
      formatVersion: '1.0.0',
      archiveAppId: 'a002',
      sourceSystem: 'kintone',
      sourceAppId: '102',
      guestSpaceId: null,
      name: '顧客マスタ',
      revision: '5',
      fields: [
        { code: 'レコード番号', label: 'レコード番号', type: 'RECORD_NUMBER' },
        { code: 'code', label: '顧客コード', type: 'SINGLE_LINE_TEXT', unique: true },
        { code: 'company_name', label: '会社名', type: 'SINGLE_LINE_TEXT' },
        {
          code: 'status',
          label: '状態',
          type: 'DROP_DOWN',
          options: [
            { label: '取引中', index: 0 },
            { label: '休止', index: 1 },
          ],
        },
      ],
    })
  );
  const a002Sqlite = await buildLegacySqliteBytes({
    appId: 'a002',
    sourceAppId: '102',
    appName: '顧客マスタ',
    records: [
      {
        recordId: '10',
        revision: 2,
        createdAt: '2025-01-01T00:00:00Z',
        updatedAt: '2025-12-01T00:00:00Z',
        creatorCode: 'admin',
        creatorName: '管理者',
        raw: {
          $id: { type: '__ID__', value: '10' },
          $revision: { type: '__REVISION__', value: '2' },
          レコード番号: { type: 'RECORD_NUMBER', value: '10' },
          code: { type: 'SINGLE_LINE_TEXT', value: 'CUST-A' },
          company_name: { type: 'SINGLE_LINE_TEXT', value: '株式会社アルファ（改称後）' },
          status: { type: 'DROP_DOWN', value: '取引中' },
        },
        fieldValues: [
          {
            // 旧 SQLite は RECORD_NUMBER の num_value を NULL のまま text_value のみ格納していた
            fieldCode: 'レコード番号',
            valueType: 'RECORD_NUMBER',
            textValue: '10',
            numValue: null,
            dateValue: null,
          },
          {
            fieldCode: 'code',
            valueType: 'SINGLE_LINE_TEXT',
            textValue: 'CUST-A',
            numValue: null,
            dateValue: null,
          },
          {
            fieldCode: 'company_name',
            valueType: 'SINGLE_LINE_TEXT',
            textValue: '株式会社アルファ（改称後）',
            numValue: null,
            dateValue: null,
          },
          {
            fieldCode: 'status',
            valueType: 'DROP_DOWN',
            textValue: '取引中',
            numValue: null,
            dateValue: null,
          },
        ],
        searchText: '10 CUST-A 株式会社アルファ（改称後） 取引中',
      },
    ],
  });
  await add('apps/a002/records.sqlite', a002Sqlite);

  await add(
    'relations.json',
    encodeJson({
      formatVersion: '1.0.0',
      relations: [
        {
          id: 'r001',
          type: 'lookup',
          source: { appId: 'a001', fieldCode: 'customer_code' },
          target: { sourceSystemId: 'legacy.cybozu.com', sourceAppId: '102', fieldCode: 'code' },
          targetArchiveAppId: 'a002',
          status: 'included',
        },
        {
          id: 'r002',
          type: 'relatedRecords',
          source: { appId: 'a001', fieldCode: 'related_quotes' },
          target: { sourceSystemId: 'legacy.cybozu.com', sourceAppId: '102', fieldCode: 'code' },
          sourceJoinFieldCode: 'customer_code',
          targetArchiveAppId: 'a002',
          status: 'included',
          filter: 'status != "休止"',
          sort: 'code asc',
          displayFields: ['code', 'company_name'],
        },
        {
          id: 'r003',
          type: 'relatedRecords',
          source: { appId: 'a001', fieldCode: 'dynamic_rel' },
          target: { sourceSystemId: 'legacy.cybozu.com', sourceAppId: '102', fieldCode: 'code' },
          sourceJoinFieldCode: 'customer_code',
          targetArchiveAppId: 'a002',
          status: 'included',
          filter: 'updated_at >= TODAY()',
        },
        {
          id: 'r004',
          type: 'appAction',
          source: { appId: 'a001', fieldCode: '見積作成' },
          target: { sourceSystemId: 'legacy.cybozu.com', sourceAppId: '102' },
          targetArchiveAppId: 'a002',
          status: 'included',
        },
      ],
    })
  );

  await add(
    'manifest.json',
    encodeJson({
      formatVersion: '1.0.0',
      archiveId: 'legacy-arc-2025',
      generator: { name: 'herita-kintone-plugin', version: '0.9.0' },
      createdAt: '2025-12-01T09:00:00+09:00',
      startedAt: '2025-12-01T09:00:00+09:00',
      finishedAt: '2025-12-01T09:01:00+09:00',
      timezone: 'Asia/Tokyo',
      source: {
        system: 'kintone',
        sourceSystemId: 'legacy.cybozu.com',
        origin: 'https://legacy.cybozu.com',
        guestSpaceId: null,
        executedBy: { code: 'sato', name: '佐藤 健' },
      },
      rootArchiveAppId: 'a001',
      apps: [
        {
          archiveAppId: 'a001',
          sourceAppId: '101',
          guestSpaceId: null,
          appName: '案件管理',
          isRoot: true,
          isAppAdmin: true,
          queryCondition: 'amount > 0',
          includeAttachments: true,
          startedAt: '2025-12-01T09:00:00+09:00',
          finishedAt: '2025-12-01T09:00:30+09:00',
          expectedRecordCount: 1,
          exportedRecordCount: 1,
          attachmentCount: 1,
          attachmentSavedCount: 1,
          attachmentFailedCount: 0,
          attachmentTotalBytes: invoiceBytes.byteLength,
          schemaRevision: '12',
          includedArtifacts: { layout: true, views: true, appSettings: true, actions: true },
          status: 'complete_for_scope',
          warnings: [],
        },
        {
          archiveAppId: 'a002',
          sourceAppId: '102',
          guestSpaceId: null,
          appName: '顧客マスタ',
          isRoot: false,
          isAppAdmin: false,
          queryCondition: null,
          includeAttachments: false,
          startedAt: '2025-12-01T09:00:30+09:00',
          finishedAt: '2025-12-01T09:01:00+09:00',
          expectedRecordCount: 1,
          exportedRecordCount: 1,
          attachmentCount: 0,
          attachmentSavedCount: 0,
          attachmentFailedCount: 0,
          attachmentTotalBytes: 0,
          schemaRevision: '5',
          includedArtifacts: { layout: false, views: false, appSettings: false, actions: false },
          status: 'partial',
          warnings: ['一般ユーザー権限で取得されました。'],
        },
      ],
      excludedApps: [
        {
          sourceAppId: '209',
          guestSpaceId: null,
          appName: '経理マスタ',
          reason: 'not_selected',
          referencedBy: [{ sourceAppId: '101', relationType: 'appAction', fieldCode: '経理連携' }],
        },
      ],
      status: 'partial',
      warnings: [
        '[顧客マスタ (ID:102)] 一般ユーザー権限で取得されました。',
        '旧形式アーカイブのグローバル注記',
      ],
      knownLimitations: ['権限は継承されません。'],
      errors: [
        {
          scope: 'app',
          sourceAppId: '209',
          message: 'スキップされました',
        },
      ],
    })
  );

  await add('README.md', encodeUtf8('# Legacy Archive\n'));
  await add(
    'checksums.json',
    encodeJson({
      formatVersion: '1.0.0',
      algorithm: 'SHA-256',
      entries: checksums,
    }),
    false
  );

  const zipEntries: ZipStreamEntry[] = [...entries.entries()].map(([name, input]) => ({
    name,
    input,
    size: input.byteLength,
    lastModified: new Date('2025-12-01T00:00:00Z'),
  }));
  const zipBytes = await collectZipBytes(zipEntries);

  return { zipBytes, entries };
};

const INTERMEDIATE_COLLECTIONS_SQLITE_DDL = `
PRAGMA application_id = ${SQLITE_APPLICATION_ID};
PRAGMA user_version = ${SQLITE_USER_VERSION};
PRAGMA page_size = ${SQLITE_PAGE_SIZE};
PRAGMA journal_mode = DELETE;
PRAGMA synchronous = OFF;
PRAGMA temp_store = MEMORY;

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
  source_raw_json TEXT
);

CREATE INDEX idx_records_updated_at ON records(updated_at);
CREATE INDEX idx_records_created_at ON records(created_at);

CREATE TABLE field_values (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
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

CREATE INDEX idx_field_values_code_text ON field_values(field_code, text_value, record_id);
CREATE INDEX idx_field_values_code_num ON field_values(field_code, num_value, record_id);
CREATE INDEX idx_field_values_code_date ON field_values(field_code, date_value, record_id);
CREATE INDEX idx_field_values_record ON field_values(record_id);

CREATE TABLE attachments (
  attachment_id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL,
  field_code TEXT NOT NULL,
  subtable_code TEXT,
  row_id TEXT,
  source_file_id TEXT,
  original_name TEXT NOT NULL,
  archive_path TEXT,
  mime_type TEXT,
  size_bytes INTEGER,
  sha256 TEXT,
  status TEXT NOT NULL,
  error_message TEXT
);

CREATE INDEX idx_attachments_record ON attachments(record_id);

CREATE VIRTUAL TABLE records_fts USING fts5(
  record_id UNINDEXED,
  search_text,
  tokenize = 'trigram'
);
`;

type IntermediateSqliteSpec = {
  collectionId: string;
  sourceCollectionId: string;
  collectionName: string;
  records: Array<{
    recordId: string;
    revision: string;
    createdAt: string;
    updatedAt: string;
    creatorId: string;
    creatorName: string;
    fields: Record<string, unknown>;
    sourceRaw: Record<string, unknown>;
    fieldValues: Array<{
      fieldCode: string;
      valueType: string;
      textValue: string | null;
      numValue: number | null;
      dateValue: string | null;
    }>;
    searchText: string;
  }>;
  attachments?: Array<{
    attachmentId: string;
    recordId: string;
    fieldCode: string;
    sourceFileId: string;
    originalName: string;
    archivePath: string | null;
    mimeType: string;
    sizeBytes: number;
    sha256: string | null;
    status: 'saved' | 'failed' | 'skipped';
  }>;
};

const buildIntermediateSqliteBytes = async (spec: IntermediateSqliteSpec): Promise<Uint8Array> => {
  const sqlite3 = await loadSqlite3();
  const db = new sqlite3.oo1.DB(':memory:', 'c');
  try {
    db.exec(INTERMEDIATE_COLLECTIONS_SQLITE_DDL);
    db.exec('BEGIN TRANSACTION;');
    for (const [k, v] of [
      ['format_version', '1.0.0'],
      ['archive_collection_id', spec.collectionId],
      ['source_collection_id', spec.sourceCollectionId],
      ['collection_name', spec.collectionName],
      ['record_count', String(spec.records.length)],
    ] as const) {
      db.exec({ sql: 'INSERT INTO meta (key, value) VALUES (?, ?)', bind: [k, v] });
    }
    for (const rec of spec.records) {
      db.exec({
        sql: `INSERT INTO records (
          record_id, revision, created_at, updated_at,
          creator_id, creator_name, modifier_id, modifier_name,
          fields_json, source_raw_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        bind: [
          rec.recordId,
          rec.revision,
          rec.createdAt,
          rec.updatedAt,
          rec.creatorId,
          rec.creatorName,
          rec.creatorId,
          rec.creatorName,
          JSON.stringify(rec.fields),
          JSON.stringify(rec.sourceRaw),
        ],
      });
      for (const fv of rec.fieldValues) {
        db.exec({
          sql: `INSERT INTO field_values (
            record_id, field_code, subtable_code, row_id,
            value_type, text_value, num_value, date_value, raw_value_json
          ) VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, NULL)`,
          bind: [rec.recordId, fv.fieldCode, fv.valueType, fv.textValue, fv.numValue, fv.dateValue],
        });
      }
      db.exec({
        sql: 'INSERT INTO records_fts (record_id, search_text) VALUES (?, ?)',
        bind: [rec.recordId, rec.searchText],
      });
    }
    for (const att of spec.attachments ?? []) {
      db.exec({
        sql: `INSERT INTO attachments (
          attachment_id, record_id, field_code, subtable_code, row_id,
          source_file_id, original_name, archive_path, mime_type, size_bytes,
          sha256, status, error_message
        ) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        bind: [
          att.attachmentId,
          att.recordId,
          att.fieldCode,
          att.sourceFileId,
          att.originalName,
          att.archivePath,
          att.mimeType,
          att.sizeBytes,
          att.sha256,
          att.status,
        ],
      });
    }
    db.exec('COMMIT;');
    db.exec('PRAGMA journal_mode = DELETE; VACUUM;');
    return new Uint8Array(sqlite3.capi.sqlite3_js_db_export(db.pointer!));
  } finally {
    db.close();
  }
};

/**
 * 中間版 v1.0.0 形式（`data-archive@2.0.0` でリリースされた `collections/` 構造・
 * `manifest.collections[*].queryCondition`・単一 `target` リレーション・
 * `body`/`owner_kind`/`record_comments`/`record_history` なし SQLite）を忠実に再現する回帰テスト用アーカイブ。
 */
export const buildLegacyCollectionsArchive = async (): Promise<BuiltLegacyArchive> => {
  const entries = new Map<string, Uint8Array>();
  const checksums: Record<string, { sha256: string; bytes: number }> = {};

  const add = async (path: string, bytes: Uint8Array, recordChecksum = true) => {
    entries.set(path, bytes);
    if (recordChecksum) {
      checksums[path] = { sha256: await sha256Hex(bytes), bytes: bytes.byteLength };
    }
  };

  const docBytes = encodeUtf8('INTERMEDIATE-V200-PDF-CONTENT');
  const docSha = await sha256Hex(docBytes);
  const docPath = 'collections/c001/attachments/att000001_contract.pdf';
  await add(docPath, docBytes);

  await add(
    'collections/c001/schema.json',
    encodeJson({
      formatVersion: '1.0.0',
      archiveCollectionId: 'c001',
      sourceSystem: 'kintone',
      sourceCollectionId: '101',
      namespace: null,
      name: '案件管理',
      revision: '10',
      fields: [
        // data-archive@2.0.0 では RECORD_NUMBER が record_id 型にマップされていた
        {
          code: 'レコード番号',
          label: 'レコード番号',
          type: 'record_id',
          sourceType: 'RECORD_NUMBER',
        },
        {
          code: 'customer_code',
          label: '顧客コード',
          type: 'text',
          sourceType: 'SINGLE_LINE_TEXT',
        },
        {
          code: 'customer_name',
          label: '顧客名',
          type: 'text',
          sourceType: 'SINGLE_LINE_TEXT',
        },
        { code: 'closed_at', label: '成約日時', type: 'datetime', sourceType: 'DATETIME' },
        { code: 'meeting_time', label: '打合せ時刻', type: 'time', sourceType: 'TIME' },
        { code: 'files', label: '添付', type: 'file', sourceType: 'FILE' },
        {
          code: 'related_customers',
          label: '関連顧客',
          type: 'related_list',
          sourceType: 'REFERENCE_TABLE',
        },
      ],
    })
  );
  await add(
    'collections/c001/views.json',
    encodeJson({
      formatVersion: '1.0.0',
      archiveCollectionId: 'c001',
      views: [
        {
          id: '1',
          name: '標準一覧',
          kind: 'list',
          isDefault: true,
          fields: ['レコード番号', 'customer_code'],
          // data-archive@2.0.0 では $id が _id へ変換されていた
          sort: [{ fieldCode: '_id', direction: 'desc' }],
        },
      ],
    })
  );
  await add(
    'collections/c001/artifacts/app-settings.json',
    encodeJson({ name: '案件管理', theme: 'WHITE' })
  );

  const c001Sqlite = await buildIntermediateSqliteBytes({
    collectionId: 'c001',
    sourceCollectionId: '101',
    collectionName: '案件管理',
    records: [
      {
        recordId: '1',
        revision: '4',
        createdAt: '2026-01-10T09:00:00Z',
        updatedAt: '2026-01-11T09:00:00Z',
        creatorId: 'sato',
        creatorName: '佐藤 健',
        fields: {
          // アプリコード付きレコード番号（主キー "1" とは異なる文字列）
          レコード番号: 'PRJ-1',
          customer_code: 'CUST-A',
          customer_name: '旧商事株式会社',
          closed_at: '2026-01-10T09:00:00Z',
          meeting_time: '09:30',
          files: [
            {
              sourceFileId: 'fk-v200-1',
              name: 'contract.pdf',
              mimeType: 'application/pdf',
              sizeBytes: docBytes.byteLength,
            },
          ],
        },
        sourceRaw: { $id: { type: '__ID__', value: '1' } },
        fieldValues: [
          {
            fieldCode: 'レコード番号',
            valueType: 'record_id',
            textValue: 'PRJ-1',
            numValue: null,
            dateValue: null,
          },
          {
            fieldCode: 'customer_code',
            valueType: 'text',
            textValue: 'CUST-A',
            numValue: null,
            dateValue: null,
          },
          {
            fieldCode: 'closed_at',
            valueType: 'datetime',
            textValue: '2026-01-10T09:00:00Z',
            numValue: null,
            // 未正規化（ミリ秒なし）
            dateValue: '2026-01-10T09:00:00Z',
          },
          {
            fieldCode: 'meeting_time',
            valueType: 'time',
            textValue: '09:30',
            numValue: null,
            // 未正規化（秒なし）
            dateValue: '09:30',
          },
        ],
        searchText: '1 PRJ-1 CUST-A 旧商事株式会社 contract.pdf',
      },
    ],
    attachments: [
      {
        attachmentId: 'att000001',
        recordId: '1',
        fieldCode: 'files',
        sourceFileId: 'fk-v200-1',
        originalName: 'contract.pdf',
        archivePath: docPath,
        mimeType: 'application/pdf',
        sizeBytes: docBytes.byteLength,
        sha256: docSha,
        status: 'saved',
      },
    ],
  });
  await add('collections/c001/records.sqlite', c001Sqlite);

  await add(
    'collections/c002/schema.json',
    encodeJson({
      formatVersion: '1.0.0',
      archiveCollectionId: 'c002',
      sourceSystem: 'kintone',
      sourceCollectionId: '102',
      namespace: null,
      name: '顧客マスタ',
      revision: '3',
      fields: [
        { code: 'code', label: '顧客コード', type: 'text', sourceType: 'SINGLE_LINE_TEXT' },
        { code: 'company_name', label: '会社名', type: 'text', sourceType: 'SINGLE_LINE_TEXT' },
        { code: 'status', label: '状態', type: 'single_select', sourceType: 'DROP_DOWN' },
      ],
    })
  );
  const c002Sqlite = await buildIntermediateSqliteBytes({
    collectionId: 'c002',
    sourceCollectionId: '102',
    collectionName: '顧客マスタ',
    records: [
      {
        recordId: '10',
        revision: '2',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-05T00:00:00Z',
        creatorId: 'admin',
        creatorName: '管理者',
        fields: {
          code: 'CUST-A',
          company_name: '新商事株式会社',
          status: '取引中',
        },
        sourceRaw: { $id: { type: '__ID__', value: '10' } },
        fieldValues: [
          {
            fieldCode: 'code',
            valueType: 'text',
            textValue: 'CUST-A',
            numValue: null,
            dateValue: null,
          },
          {
            fieldCode: 'company_name',
            valueType: 'text',
            textValue: '新商事株式会社',
            numValue: null,
            dateValue: null,
          },
          {
            fieldCode: 'status',
            valueType: 'single_select',
            textValue: '取引中',
            numValue: null,
            dateValue: null,
          },
        ],
        searchText: '10 CUST-A 新商事株式会社 取引中',
      },
    ],
  });
  await add('collections/c002/records.sqlite', c002Sqlite);

  await add(
    'relations.json',
    encodeJson({
      formatVersion: '1.0.0',
      relations: [
        {
          id: 'r001',
          type: 'lookup',
          cardinality: 'one',
          source: { collectionId: 'c001', fieldCode: 'customer_code' },
          target: {
            sourceSystemId: 'v200.cybozu.com',
            sourceCollectionId: '102',
            namespace: null,
            fieldCode: 'code',
          },
          targetArchiveCollectionId: 'c002',
          status: 'included',
          fieldMappings: [{ sourceFieldCode: 'customer_name', targetFieldCode: 'company_name' }],
        },
        {
          id: 'r002',
          type: 'relatedRecords',
          source: { collectionId: 'c001', fieldCode: 'related_customers' },
          target: {
            sourceSystemId: 'v200.cybozu.com',
            sourceCollectionId: '102',
            namespace: null,
            fieldCode: 'code',
          },
          sourceJoinFieldCode: 'customer_code',
          targetArchiveCollectionId: 'c002',
          status: 'included',
          filter: { op: 'neq', fieldCode: 'status', value: '休止' },
          sort: [{ fieldCode: '_id', direction: 'asc' }],
        },
        {
          id: 'r003',
          type: 'action',
          source: { collectionId: 'c001', fieldCode: '請求作成' },
          target: {
            sourceSystemId: 'v200.cybozu.com',
            sourceCollectionId: '102',
            namespace: null,
          },
          targetArchiveCollectionId: 'c002',
          status: 'included',
        },
      ],
    })
  );

  await add(
    'manifest.json',
    encodeJson({
      formatVersion: '1.0.0',
      archiveId: 'legacy-v200-arc',
      generator: { name: 'herita-kintone-exporter', version: '2.0.0' },
      createdAt: '2026-02-01T09:00:00+09:00',
      startedAt: '2026-02-01T09:00:00+09:00',
      finishedAt: '2026-02-01T09:01:00+09:00',
      timezone: 'Asia/Tokyo',
      source: {
        system: 'kintone',
        sourceSystemId: 'v200.cybozu.com',
        origin: 'https://v200.cybozu.com',
        namespace: null,
        executedBy: { id: 'sato', code: 'sato', name: '佐藤 健' },
      },
      rootArchiveCollectionId: 'c001',
      collections: [
        {
          archiveCollectionId: 'c001',
          sourceCollectionId: '101',
          namespace: null,
          name: '案件管理',
          isRoot: true,
          accessScope: 'full',
          queryCondition: 'customer_code != ""',
          includeAttachments: true,
          startedAt: '2026-02-01T09:00:00+09:00',
          finishedAt: '2026-02-01T09:00:30+09:00',
          expectedRecordCount: 1,
          exportedRecordCount: 1,
          attachmentCount: 1,
          attachmentSavedCount: 1,
          attachmentFailedCount: 0,
          attachmentTotalBytes: docBytes.byteLength,
          schemaRevision: '10',
          artifacts: {
            views: 'collections/c001/views.json',
            appSettings: 'collections/c001/artifacts/app-settings.json',
          },
          status: 'complete_for_scope',
          warnings: [],
        },
        {
          archiveCollectionId: 'c002',
          sourceCollectionId: '102',
          namespace: null,
          name: '顧客マスタ',
          isRoot: false,
          accessScope: 'full',
          queryCondition: null,
          includeAttachments: false,
          startedAt: '2026-02-01T09:00:30+09:00',
          finishedAt: '2026-02-01T09:01:00+09:00',
          expectedRecordCount: 1,
          exportedRecordCount: 1,
          attachmentCount: 0,
          attachmentSavedCount: 0,
          attachmentFailedCount: 0,
          attachmentTotalBytes: 0,
          schemaRevision: '3',
          artifacts: {},
          status: 'complete_for_scope',
          warnings: [],
        },
      ],
      excludedCollections: [],
      status: 'complete_for_scope',
      warnings: [],
      knownLimitations: ['権限は継承されません。'],
      errors: [],
    })
  );

  await add('README.md', encodeUtf8('# Intermediate v1.0.0 Archive\n'));
  await add(
    'checksums.json',
    encodeJson({
      formatVersion: '1.0.0',
      algorithm: 'SHA-256',
      entries: checksums,
    }),
    false
  );

  const zipEntries: ZipStreamEntry[] = [...entries.entries()].map(([name, input]) => ({
    name,
    input,
    size: input.byteLength,
    lastModified: new Date('2026-02-01T00:00:00Z'),
  }));
  const zipBytes = await collectZipBytes(zipEntries);

  return { zipBytes, entries };
};
