import { createRequire } from 'node:module';
import {
  ARCHIVE_FORMAT_VERSION,
  SQLITE_APPLICATION_ID,
  SQLITE_USER_VERSION,
  UnsafeArchivePathError,
  UnsupportedFormatVersionError,
} from '@herita/archive-format';
import { describe, expect, it } from 'vitest';
import archiveCorePkg from '../package.json' with { type: 'json' };
import * as kintoneAdapter from './adapters/kintone.ts';
import {
  convertKintoneRecordToCanonical,
  type KintoneFieldTypeOptions,
  type KintoneNormalizedSchemaFields,
  type KintoneRawFieldValue,
  type KintoneRawRecord,
  parseKintoneFilterToRelationFilter,
} from './adapters/kintone.ts';
import { sha256HexFallback } from './crypto/checksum.ts';
import * as coreRoot from './index.ts';
import {
  ArchiveIntegrityError,
  buildArchiveBundle,
  createBytesSliceSource,
  type KintoneFieldTypeOptions as DeprecatedKintoneFieldTypeOptions,
  type KintoneNormalizedSchemaFields as DeprecatedKintoneNormalizedSchemaFields,
  type KintoneRawFieldValue as DeprecatedKintoneRawFieldValue,
  type KintoneRawRecord as DeprecatedKintoneRawRecord,
  type DiscoveredAttachmentRef,
  encodeUtf8,
  exportRecordsToCsv,
  exportRecordsToJson,
  FileListArchiveSource,
  MalformedSqliteError,
  MemoryArchiveSource,
  openArchive,
  RandomAccessZipReader,
  sha256Hex,
  ZipArchiveSource,
  ZipFormatError,
  ZipSecurityError,
} from './index.ts';
import { SQLITE_WASM_VERSION } from './sqlite/generated/sqlite3-wasm-gzip.ts';

/**
 * テスト用に任意の生エントリ名（ZIP Slipや重複名を含む）を埋め込んだ最小の無圧縮ZIPを生成する。
 */
const buildRawStoreZip = (entries: Array<{ name: string; data: Uint8Array }>): Uint8Array => {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const local = new Uint8Array(30 + nameBytes.byteLength + entry.data.byteLength);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 0, true); // STORE
    lv.setUint32(18, entry.data.byteLength, true);
    lv.setUint32(22, entry.data.byteLength, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    local.set(nameBytes, 30);
    local.set(entry.data, 30 + nameBytes.byteLength);
    localParts.push(local);

    const cd = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 0, true); // STORE
    cv.setUint32(20, entry.data.byteLength, true);
    cv.setUint32(24, entry.data.byteLength, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += local.byteLength;
  }

  const cdStart = offset;
  const cdSize = cdParts.reduce((s, p) => s + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdStart, true);

  const total = cdStart + cdSize + eocd.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  for (const p of cdParts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  out.set(eocd, pos);
  return out;
};

describe('crypto/checksum', () => {
  it('matches NIST SHA-256 test vectors for both WebCrypto and JS fallback', async () => {
    const vectors: Array<[string, string]> = [
      ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
      ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
      [
        'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
        '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
      ],
      ['日本語アーカイブ検証データ', await sha256Hex(encodeUtf8('日本語アーカイブ検証データ'))],
    ];

    for (const [input, expected] of vectors) {
      const bytes = encodeUtf8(input);
      expect(await sha256Hex(bytes)).toBe(expected);
      expect(sha256HexFallback(bytes)).toBe(expected);
    }
  });
});

describe('archive-core round-trip, search, verification, and export', () => {
  const buildSample = async () => {
    const attachmentPayloads = new Map<string, Uint8Array>([
      ['file-1', encodeUtf8('invoice-body-1')],
      ['file-2', encodeUtf8('duplicate-name-body-2')],
    ]);

    return buildArchiveBundle({
      archiveId: 'arc-test-001',
      createdAt: '2026-12-08T01:00:00.000Z',
      timezone: 'Asia/Tokyo',
      generator: { name: 'herita-test', version: '1.0.0' },
      source: {
        system: 'salesforce',
        sourceSystemId: 'acme.my.salesforce.com',
        origin: 'https://acme.my.salesforce.com',
        namespace: 'sales',
        executedBy: { id: '005xx00001', name: '管理者', code: 'admin' },
      },
      rootArchiveCollectionId: 'c001',
      relations: [],
      collections: [
        {
          archiveCollectionId: 'c001',
          sourceCollectionId: 'Opportunity',
          name: '案件管理',
          isRoot: true,
          accessScope: 'full',
          includeAttachments: true,
          normalizedSchema: {
            formatVersion: ARCHIVE_FORMAT_VERSION,
            archiveCollectionId: 'c001',
            sourceSystem: 'salesforce',
            sourceCollectionId: 'Opportunity',
            namespace: 'sales',
            name: '案件管理',
            revision: 'v62',
            fields: [
              { code: 'title', label: '案件名', type: 'text' },
              { code: 'owner', label: '担当者', type: 'text' },
              { code: 'amount', label: '金額', type: 'number' },
              { code: 'is_active', label: '有効', type: 'boolean' },
              {
                code: 'stage',
                label: 'フェーズ',
                type: 'single_select',
                options: [
                  { value: 'won', label: '受注確定', index: 0 },
                  { value: 'open', label: '商談中', index: 1 },
                ],
              },
              { code: 'due_date', label: '納期', type: 'date' },
              { code: 'files', label: '添付', type: 'file' },
              {
                code: 'items',
                label: '明細',
                type: 'subtable',
                subtableFields: [{ code: 'item_name', label: '品目', type: 'text' }],
              },
            ],
          },
          sourceSchema: { name: 'Opportunity', fields: [] },
          artifacts: {
            customSettings: { data: { currency: 'JPY' } },
          },
          records: [
            {
              recordId: '1',
              revision: 'etag-1a',
              fields: {
                title: 'クラウド移行プロジェクト',
                owner: '佐藤',
                amount: '12345678901234567890.12345',
                is_active: true,
                stage: 'won',
                due_date: '2026-04-01',
                files: [
                  {
                    sourceFileId: 'file-1',
                    name: '見積書.txt',
                    mimeType: 'text/plain',
                    sizeBytes: 14,
                  },
                ],
                items: [{ rowId: '101', fields: { item_name: '保守' } }],
              },
              sourceRaw: { Id: '1', Amount: '12345678901234567890.12345' },
            },
            {
              recordId: '2',
              revision: 'etag-2b',
              fields: {
                title: '東京支社ネットワーク刷新',
                owner: '鈴木',
                amount: '500000',
                is_active: false,
                stage: 'open',
                due_date: '2026-06-15',
                files: [
                  {
                    sourceFileId: 'file-2',
                    name: '見積書.txt',
                    mimeType: 'text/plain',
                    sizeBytes: 21,
                  },
                ],
                items: [],
              },
            },
            {
              recordId: '10',
              revision: 'etag-10c',
              fields: {
                title: 'A社データアーカイブ',
                owner: '田中',
                amount: '1200000',
                is_active: true,
                stage: 'won',
                due_date: '2026-05-10',
                files: [],
                items: [],
              },
            },
          ],
          downloadAttachment: async (ref) => {
            const bytes = ref.sourceFileId ? attachmentPayloads.get(ref.sourceFileId) : undefined;
            if (!bytes) throw new Error('missing test attachment');
            return bytes;
          },
        },
      ],
    });
  };

  it('writes, opens via ZIP, verifies checksums & SQLite pragmas, searches boolean/select/Japanese, sorts naturally, and re-exports CSV/JSON', async () => {
    const built = await buildSample();
    const source = await ZipArchiveSource.fromBytes(built.zipBytes, 'sample.zip');
    const archive = await openArchive(source);

    try {
      expect(archive.startupVerification.status).toBe('valid');
      expect(archive.startupVerification.mismatches).toHaveLength(0);

      const fullReport = await archive.verifyAllEntries();
      expect(fullReport.status).toBe('valid');
      expect(fullReport.verifiedCount).toBe(fullReport.totalTrackedCount);

      const col = archive.getRootCollection()!;
      expect(col.reader.getRecordCount()).toBe(3);
      expect(col.reader.getPragmaInfo()).toEqual({
        applicationId: SQLITE_APPLICATION_ID,
        userVersion: SQLITE_USER_VERSION,
      });

      // 自然順ソート（"1", "2", "10"）
      const asc = col.reader.queryRecords({
        sort: { fieldCode: 'record_id', direction: 'asc', fieldType: 'record_id' },
      });
      expect(asc.records.map((r) => r.recordId)).toEqual(['1', '2', '10']);

      // FTS5 trigram（3文字以上） & option label 検索
      const ftsRes = col.reader.queryRecords({ search: 'クラウド移行' });
      expect(ftsRes.total).toBe(1);
      expect(ftsRes.records[0]?.recordId).toBe('1');

      const labelSearch = col.reader.queryRecords({ search: '受注確定' });
      expect(labelSearch.total).toBe(2);

      // 1〜2文字日本語（LIKEフォールバック）
      const short2 = col.reader.queryRecords({ search: '佐藤' });
      expect(short2.total).toBe(1);
      expect(short2.records[0]?.recordId).toBe('1');

      const short1 = col.reader.queryRecords({ search: 'A' });
      expect(short1.total).toBe(1);
      expect(short1.records[0]?.recordId).toBe('10');

      // 数値範囲フィルター & boolean フィルター
      const filtered = col.reader.queryRecords({
        filters: [{ fieldCode: 'amount', fieldType: 'number', operator: 'gte', value: '1000000' }],
      });
      expect(filtered.total).toBe(2);

      const boolFiltered = col.reader.queryRecords({
        filters: [{ fieldCode: 'is_active', fieldType: 'boolean', operator: 'eq', value: 'false' }],
      });
      expect(boolFiltered.total).toBe(1);
      expect(boolFiltered.records[0]?.recordId).toBe('2');

      // 高精度数値の原文字列保持 & 文字列リビジョン & sourceRaw 分離保持
      const rec1 = col.reader.getRecordById('1')!;
      expect(rec1.revision).toBe('etag-1a');
      expect(rec1.fields.amount).toBe('12345678901234567890.12345');
      expect(rec1.sourceRaw).toEqual({ Id: '1', Amount: '12345678901234567890.12345' });

      // 同名添付ファイルが衝突せず独立保存・SHA-256検証される
      const att1 = col.reader.getAttachmentsForRecord('1')[0]!;
      const att2 = col.reader.getAttachmentsForRecord('2')[0]!;
      expect(att1.archivePath).not.toBe(att2.archivePath);

      const loadedAtt1 = await archive.readAttachment('c001', att1);
      expect(loadedAtt1.verified).toBe(true);
      expect(new TextDecoder().decode(loadedAtt1.bytes)).toBe('invoice-body-1');

      // システム固有成果物（artifacts/）の検証付き読み出し
      const art = await archive.readArtifact('c001', 'customSettings');
      expect(art.verified).toBe(true);
      expect(JSON.parse(new TextDecoder().decode(art.bytes))).toEqual({ currency: 'JPY' });

      // CSV（UTF-8 BOM付き・選択肢ラベル・サブテーブルJSON格納・原数値保持） & JSON再出力
      const csv = exportRecordsToCsv(asc.records, col.schema.fields);
      expect(csv.startsWith('\uFEFF')).toBe(true);
      expect(csv).toContain('12345678901234567890.12345');
      expect(csv).toContain('受注確定');
      expect(csv).toContain('保守');

      const canonicalJson = exportRecordsToJson(asc.records);
      const parsedCanonical = JSON.parse(canonicalJson) as Array<{
        recordId: string;
        fields: Record<string, unknown>;
      }>;
      expect(parsedCanonical).toHaveLength(3);
      expect(parsedCanonical[0]?.fields.amount).toBe('12345678901234567890.12345');

      const rawJson = exportRecordsToJson(asc.records, { mode: 'source_raw' });
      const parsedRaw = JSON.parse(rawJson) as Array<Record<string, unknown>>;
      expect(parsedRaw[0]).toEqual({ Id: '1', Amount: '12345678901234567890.12345' });
    } finally {
      archive.close();
    }
  });

  it('converts kintone records & filterCond via kintone adapter cleanly', () => {
    const canonical = convertKintoneRecordToCanonical({
      $id: { type: '__ID__', value: '42' },
      $revision: { type: '__REVISION__', value: '7' },
      title: { type: 'SINGLE_LINE_TEXT', value: 'テスト案件' },
      owner: { type: 'USER_SELECT', value: [{ code: 'sato', name: '佐藤 花子' }] },
      作成日時: { type: 'CREATED_TIME', value: '2025-04-01T01:00:00Z' },
    });
    expect(canonical.recordId).toBe('42');
    expect(canonical.revision).toBe('7');
    expect(canonical.fields.title).toBe('テスト案件');
    expect(canonical.fields.owner).toEqual([{ id: 'sato', code: 'sato', name: '佐藤 花子' }]);
    expect(canonical.sourceRaw).toBeDefined();

    const staticFilter = parseKintoneFilterToRelationFilter('status != "却下" and amount >= 100');
    expect(staticFilter.sourceFilter?.evaluable).toBe(true);
    expect(staticFilter.filter).toEqual({
      op: 'and',
      conditions: [
        { op: 'neq', fieldCode: 'status', value: '却下' },
        { op: 'gte', fieldCode: 'amount', value: 100 },
      ],
    });

    const dynamicFilter = parseKintoneFilterToRelationFilter('quote_date >= TODAY()');
    expect(dynamicFilter.filter).toBeUndefined();
    expect(dynamicFilter.sourceFilter?.evaluable).toBe(false);
    expect(dynamicFilter.sourceFilter?.dialect).toBe('kintone');

    // 全角スペースを識別子に取り込まないこと
    const zenkakuSpace = parseKintoneFilterToRelationFilter('ステータス　= "受注"');
    expect(zenkakuSpace.sourceFilter?.evaluable).toBe(true);
    expect(zenkakuSpace.filter).toEqual({ op: 'eq', fieldCode: 'ステータス', value: '受注' });
  });

  it('opens an extracted directory wrapped in a single top-level folder', async () => {
    const built = await buildSample();
    const fakeFiles: File[] = [];
    for (const [path, bytes] of built.entries.entries()) {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const f = new File([copy], path.split('/').pop() ?? 'file');
      Object.defineProperty(f, 'webkitRelativePath', { value: `my-archive/${path}` });
      fakeFiles.push(f);
    }

    const dirSource = FileListArchiveSource.fromFiles(fakeFiles);
    const archive = await openArchive(dirSource);
    try {
      expect(archive.manifest.archiveId).toBe('arc-test-001');
      expect(archive.startupVerification.status).toBe('valid');
    } finally {
      archive.close();
    }
  });

  it('detects tampered files on startup and on attachment read', async () => {
    const built = await buildSample();
    const tamperedEntries: Record<string, Uint8Array> = {};
    for (const [k, v] of built.entries.entries()) {
      tamperedEntries[k] = new Uint8Array(v);
    }

    tamperedEntries['README.md'] = encodeUtf8('tampered content');
    const attPath = [...built.entries.keys()].find((k) => k.includes('/attachments/att000001_'))!;
    tamperedEntries[attPath] = encodeUtf8('tampered-attachment');

    const memSource = new MemoryArchiveSource(tamperedEntries);
    await expect(openArchive(memSource, { throwOnChecksumMismatch: true })).rejects.toThrow(
      ArchiveIntegrityError
    );

    const archive = await openArchive(memSource);
    try {
      expect(archive.startupVerification.status).toBe('tampered');
      expect(archive.startupVerification.mismatches.some((m) => m.path === 'README.md')).toBe(true);

      const att = archive.getRootCollection()!.reader.getAttachmentsForRecord('1')[0]!;
      const readRes = await archive.readAttachment('c001', att);
      expect(readRes.verified).toBe(false);
      expect(readRes.mismatchReason).toBeTruthy();

      const full = await archive.verifyAllEntries();
      expect(full.status).toBe('tampered');
      expect(full.mismatches.length).toBeGreaterThanOrEqual(2);
    } finally {
      archive.close();
    }
  });

  it('rejects unknown major version (v2.0.0) and malformed SQLite files', async () => {
    const built = await buildSample();
    const v2Entries: Record<string, Uint8Array> = {};
    for (const [k, v] of built.entries.entries()) {
      v2Entries[k] = v;
    }
    const manifestObj = JSON.parse(new TextDecoder().decode(v2Entries['manifest.json']!));
    manifestObj.formatVersion = '2.0.0';
    v2Entries['manifest.json'] = encodeUtf8(JSON.stringify(manifestObj));

    await expect(openArchive(new MemoryArchiveSource(v2Entries))).rejects.toThrow(
      UnsupportedFormatVersionError
    );

    const badSqliteEntries: Record<string, Uint8Array> = {};
    for (const [k, v] of built.entries.entries()) {
      badSqliteEntries[k] = v;
    }
    badSqliteEntries['collections/c001/records.sqlite'] = encodeUtf8('not a sqlite database');

    await expect(openArchive(new MemoryArchiveSource(badSqliteEntries))).rejects.toThrow(
      MalformedSqliteError
    );
  });

  it('rejects malicious ZIP files (ZIP Slip, case-insensitive duplicate paths, corrupted ZIP)', async () => {
    const zipSlip = buildRawStoreZip([{ name: '../evil.txt', data: encodeUtf8('x') }]);
    await expect(RandomAccessZipReader.open(createBytesSliceSource(zipSlip))).rejects.toThrow(
      UnsafeArchivePathError
    );

    const dupZip = buildRawStoreZip([
      { name: 'manifest.json', data: encodeUtf8('{}') },
      { name: 'Manifest.json', data: encodeUtf8('{}') },
    ]);
    await expect(RandomAccessZipReader.open(createBytesSliceSource(dupZip))).rejects.toThrow(
      ZipSecurityError
    );

    await expect(
      RandomAccessZipReader.open(createBytesSliceSource(encodeUtf8('not-a-zip')))
    ).rejects.toThrow(ZipFormatError);
  });

  it('catches corrupted optional JSON & source-schema tampering at startup and rejects cross-collection attachment reads', async () => {
    const built = await buildSample();
    const entries: Record<string, Uint8Array> = {};
    for (const [k, v] of built.entries.entries()) {
      entries[k] = new Uint8Array(v);
    }

    entries['collections/c001/source-schema.json'] = encodeUtf8('{"tampered":true}');
    const checksumsObj = JSON.parse(new TextDecoder().decode(entries['checksums.json']!));
    checksumsObj.entries['collections/c001/layout.json'] = {
      sha256: '0'.repeat(64),
      bytes: 12,
    };
    entries['collections/c001/layout.json'] = encodeUtf8('{invalid-json');
    entries['checksums.json'] = encodeUtf8(JSON.stringify(checksumsObj));

    const archive = await openArchive(new MemoryArchiveSource(entries));
    try {
      expect(archive.startupVerification.status).toBe('tampered');
      expect(
        archive.startupVerification.mismatches.some(
          (m) => m.path === 'collections/c001/source-schema.json'
        )
      ).toBe(true);
      expect(
        archive.startupVerification.mismatches.some(
          (m) => m.path === 'collections/c001/layout.json'
        )
      ).toBe(true);

      await expect(
        archive.readAttachment('c001', {
          attachmentId: 'att-evil',
          recordId: '1',
          ownerKind: 'field',
          ownerId: null,
          fieldCode: 'files',
          subtableCode: null,
          rowId: null,
          sourceFileId: 'x',
          originalName: 'manifest.json',
          archivePath: 'manifest.json',
          mimeType: 'application/json',
          sizeBytes: 10,
          sha256: null,
          status: 'saved',
          errorMessage: null,
        })
      ).rejects.toThrow();

      const allMatching = archive.getRootCollection()!.reader.queryAllMatchingRecords();
      expect(allMatching).toHaveLength(3);
    } finally {
      archive.close();
    }
  });

  it('detects deleted README.md/layout.json/views.json at startup and isolates top-level vs subtable filters', async () => {
    const built = await buildSample();
    const entries: Record<string, Uint8Array> = {};
    for (const [k, v] of built.entries.entries()) {
      entries[k] = new Uint8Array(v);
    }
    delete entries['README.md'];

    const archive = await openArchive(new MemoryArchiveSource(entries));
    try {
      expect(archive.startupVerification.status).toBe('tampered');
      expect(
        archive.startupVerification.mismatches.some(
          (m) => m.path === 'README.md' && m.reason === 'missing_file'
        )
      ).toBe(true);
    } finally {
      archive.close();
    }

    // トップレベルとサブテーブルで同名フィールド (amount) が衝突しないこと
    const sameCodeBuilt = await buildArchiveBundle({
      archiveId: 'arc-subtable-scope',
      createdAt: '2026-12-08T01:00:00.000Z',
      timezone: 'Asia/Tokyo',
      generator: { name: 'herita-test', version: '1.0.0' },
      source: {
        system: 'generic',
        sourceSystemId: 's1',
        origin: 'https://example.com',
        namespace: null,
        executedBy: { id: 'u1', name: 'User' },
      },
      relations: [],
      collections: [
        {
          archiveCollectionId: 'c001',
          sourceCollectionId: '1',
          name: '注文',
          accessScope: 'full',
          includeAttachments: false,
          normalizedSchema: {
            formatVersion: ARCHIVE_FORMAT_VERSION,
            archiveCollectionId: 'c001',
            sourceSystem: 'generic',
            sourceCollectionId: '1',
            namespace: null,
            name: '注文',
            revision: null,
            fields: [
              { code: 'amount', label: '合計', type: 'number' },
              {
                code: 'lines',
                label: '明細',
                type: 'subtable',
                subtableFields: [{ code: 'amount', label: '行金額', type: 'number' }],
              },
            ],
          },
          records: [
            {
              recordId: 'r-uuid-b',
              fields: {
                amount: '100',
                lines: [{ rowId: '1', fields: { amount: '9999' } }],
              },
            },
            {
              recordId: 'r-uuid-a',
              fields: {
                amount: '100',
                lines: [{ rowId: '1', fields: { amount: '50' } }],
              },
            },
          ],
        },
      ],
    });

    const opened = await openArchive(await ZipArchiveSource.fromBytes(sameCodeBuilt.zipBytes));
    try {
      const col = opened.getCollection('c001')!;
      // トップレベル amount=9999 は 0 件（サブテーブル内の 9999 に誤一致しない）
      const topOnly = col.reader.queryRecords({
        filters: [{ fieldCode: 'amount', fieldType: 'number', operator: 'eq', value: '9999' }],
      });
      expect(topOnly.total).toBe(0);

      // サブテーブル指定時は一致する
      const subOnly = col.reader.queryRecords({
        filters: [
          {
            fieldCode: 'amount',
            fieldType: 'number',
            subtableCode: 'lines',
            operator: 'eq',
            value: '9999',
          },
        ],
      });
      expect(subOnly.total).toBe(1);

      // 非数値 record_id でも同値ソート結果が安定（r-uuid-a → r-uuid-b）
      const sorted = col.reader.queryRecords({
        sort: { fieldCode: 'amount', fieldType: 'number', direction: 'asc' },
      });
      expect(sorted.records.map((r) => r.recordId)).toEqual(['r-uuid-a', 'r-uuid-b']);
    } finally {
      opened.close();
    }
  });

  it('pins @sqlite.org/sqlite-wasm exactly to the embedded WASM binary version', () => {
    const require = createRequire(import.meta.url);
    const installed = require('@sqlite.org/sqlite-wasm/package.json') as { version: string };
    expect(installed.version).toBe(SQLITE_WASM_VERSION);
    expect(archiveCorePkg.dependencies['@sqlite.org/sqlite-wasm']).toBe(SQLITE_WASM_VERSION);
  });

  it('exposes kintone adapter via subpath export, keeps 1.x root aliases in sync, and hides internal helpers', () => {
    // package.json に ./adapters/kintone サブパス公開が定義されていること
    expect(archiveCorePkg.exports['./adapters/kintone']).toEqual({
      types: './dist/adapters/kintone.d.ts',
      default: './dist/adapters/kintone.js',
    });

    // kintone アダプターの全ランタイム export が 1.x 非推奨ルートエイリアスと同一参照であること
    const expectedAdapterExports = [
      'KINTONE_RECORD_ID_FIELD',
      'mapKintoneFieldType',
      'convertKintoneFormFieldsToNormalized',
      'convertKintoneRecordToCanonical',
      'convertKintoneCommentsToCanonical',
      'extractKintoneGroupLabels',
      'convertKintoneLayoutToNormalized',
      'convertKintoneViewsToNormalized',
      'parseKintoneFilterToRelationFilter',
      'parseKintoneSortToRelationSort',
    ] as const;
    const adapterEntries = new Map<string, unknown>(Object.entries(kintoneAdapter));
    const rootEntries = new Map<string, unknown>(Object.entries(coreRoot));
    expect([...adapterEntries.keys()].sort()).toEqual([...expectedAdapterExports].sort());
    for (const key of expectedAdapterExports) {
      expect(rootEntries.get(key)).toBe(adapterEntries.get(key));
    }

    // 内部ヘルパーが汎用コアのルート公開 API に漏れていないこと
    for (const internalHelper of [
      'sha256HexFallback',
      'decodeBase64ToBytes',
      'gunzipBytes',
      'extractRecordForSqlite',
      'collectAttachmentRefsFromRecords',
    ]) {
      expect(rootEntries.has(internalHelper)).toBe(false);
    }

    // 公開型（サブパス・1.x 非推奨エイリアス・ArchiveCollectionBuildInput の参照型）の型整合性確認
    const typeCheck: {
      opt: KintoneFieldTypeOptions;
      optCompat: DeprecatedKintoneFieldTypeOptions;
      schema: KintoneNormalizedSchemaFields;
      schemaCompat: DeprecatedKintoneNormalizedSchemaFields;
      val: KintoneRawFieldValue;
      valCompat: DeprecatedKintoneRawFieldValue;
      rec: KintoneRawRecord;
      recCompat: DeprecatedKintoneRawRecord;
      attRef: DiscoveredAttachmentRef | null;
    } = {
      opt: { format: 'DATE', protocol: 'WEB' },
      optCompat: { format: 'DATE', protocol: 'WEB' },
      schema: { fields: [], displayKeyFieldCode: null },
      schemaCompat: { fields: [], displayKeyFieldCode: null },
      val: { type: 'SINGLE_LINE_TEXT', value: 'x' },
      valCompat: { type: 'SINGLE_LINE_TEXT', value: 'x' },
      rec: { title: { type: 'SINGLE_LINE_TEXT', value: 'x' } },
      recCompat: { title: { type: 'SINGLE_LINE_TEXT', value: 'x' } },
      attRef: null,
    };
    expect(typeCheck.rec.title?.value).toBe('x');
  });
});
