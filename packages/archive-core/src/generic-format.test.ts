import {
  ARCHIVE_FORMAT_ID,
  ARCHIVE_FORMAT_VERSION,
  type ArchiveRelation,
  ATTACHMENT_SHARD_THRESHOLD,
  type CanonicalFileRef,
  type NormalizedField,
  NormalizedViewsFileSchema,
} from '@herita/archive-format';
import { describe, expect, it } from 'vitest';
import {
  convertKintoneCommentsToCanonical,
  convertKintoneFormFieldsToNormalized,
  convertKintoneRecordToCanonical,
  convertKintoneViewsToNormalized,
  mapKintoneFieldType,
  parseKintoneFilterToRelationFilter,
} from './adapters/kintone.ts';
import {
  type ArchiveCollectionBuildInput,
  ArchiveLoadError,
  type ArchiveSource,
  ArchiveWriteError,
  buildArchiveBundle,
  buildRecordsSqlite,
  CollectionSqliteReader,
  DirectoryHandleArchiveSource,
  encodeJson,
  encodeUtf8,
  exportRecordsToCsv,
  exportRecordsToJson,
  loadSqlite3,
  MalformedSqliteError,
  MemoryArchiveSource,
  migrateArchive,
  openArchive,
  type StoredRecord,
  sha256Hex,
  verifyArchiveSource,
  ZipArchiveSource,
} from './index.ts';

const FIELDS: NormalizedField[] = [
  { code: '$id', label: 'ID', type: 'record_id' },
  { code: 'doc_no', label: '文書番号', type: 'autonumber' },
  { code: 'title', label: '件名', type: 'text' },
  // 主キーではなく、たまたま `_id` という名前の業務フィールド
  { code: '_id', label: '外部ID', type: 'text' },
  { code: 'price', label: '価格', type: 'currency', currencyCode: 'JPY' },
  { code: 'rate', label: '達成率', type: 'percent' },
  { code: 'mail', label: 'メール', type: 'email' },
  { code: 'happened_at', label: '発生日時', type: 'datetime' },
];

const PAYLOADS = new Map<string, Uint8Array>([
  ['f-field', encodeUtf8('field-attachment')],
  ['f-record', encodeUtf8('record-attachment')],
  ['f-comment', encodeUtf8('comment-attachment')],
]);

const baseCollection = (
  overrides: Partial<ArchiveCollectionBuildInput> = {}
): ArchiveCollectionBuildInput => ({
  archiveCollectionId: 'c001',
  sourceCollectionId: 'docs',
  name: '文書',
  isRoot: true,
  accessScope: 'full',
  includeAttachments: true,
  sourceQuery: { dialect: 'notion.filter', expression: '{"property":"Status","equals":"Done"}' },
  normalizedSchema: {
    formatVersion: ARCHIVE_FORMAT_VERSION,
    archiveCollectionId: 'c001',
    sourceSystem: 'generic',
    sourceCollectionId: 'docs',
    namespace: null,
    name: '文書',
    revision: '1',
    titleFieldCode: 'title',
    displayKeyFieldCode: 'doc_no',
    fields: [...FIELDS, { code: 'files', label: '添付', type: 'file' }],
  },
  records: [
    {
      recordId: '1',
      fields: {
        $id: '1',
        doc_no: 'DOC-0001',
        title: '議事録',
        _id: 'zzz',
        price: '10000',
        rate: 50,
        mail: 'a@example.com',
        happened_at: '2026-01-01T09:00:00+09:00',
        files: [{ sourceFileId: 'f-field', name: 'field.txt', mimeType: 'text/plain' }],
      },
      body: { format: 'markdown', content: '# 本文見出し\n\nプロジェクト振り返り本文' },
      attachments: [{ sourceFileId: 'f-record', name: 'record.txt', mimeType: 'text/plain' }],
      comments: [
        {
          commentId: 'cm1',
          author: { id: 'u1', name: '佐藤' },
          createdAt: '2026-01-02T00:00:00Z',
          body: { format: 'text', content: 'コメント固有キーワード' },
          attachments: [{ sourceFileId: 'f-comment', name: 'comment.txt', mimeType: 'text/plain' }],
        },
        {
          commentId: 'cm2',
          parentCommentId: 'cm1',
          author: { id: 'u2', name: '鈴木' },
          createdAt: '2026-01-03T00:00:00Z',
          body: { format: 'text', content: '返信です' },
        },
      ],
      history: [
        {
          eventId: 'h1',
          occurredAt: '2026-01-01T00:00:00Z',
          kind: 'updated',
          changes: [{ fieldCode: 'price', before: '9000', after: '10000' }],
        },
        // 未知の履歴種別もそのまま保持する
        { eventId: 'h2', occurredAt: '2026-01-04T00:00:00Z', kind: 'archived_by_bot' },
      ],
    },
    {
      recordId: '2',
      fields: {
        $id: '2',
        doc_no: 'DOC-0002',
        title: '仕様書',
        _id: 'aaa',
        price: '900',
        rate: 120,
        // UTC では record 1 より後（record 1 は 2026-01-01T00:00Z）
        happened_at: '2026-01-01T00:30:00Z',
      },
    },
    {
      recordId: '10',
      fields: {
        $id: '10',
        doc_no: 'DOC-0010',
        title: '日時不正',
        _id: 'mmm',
        price: '50.5',
        rate: 0,
        happened_at: '2026/01/01 10:00',
      },
    },
  ],
  downloadAttachment: async (ref) => {
    const bytes = ref.sourceFileId ? PAYLOADS.get(ref.sourceFileId) : undefined;
    if (!bytes) throw new Error(`missing payload ${ref.sourceFileId}`);
    return bytes;
  },
  ...overrides,
});

const build = (collection: ArchiveCollectionBuildInput, relations: unknown[] = []) =>
  buildArchiveBundle({
    archiveId: 'arc-generic-001',
    createdAt: '2026-12-08T01:00:00.000Z',
    timezone: 'Asia/Tokyo',
    generator: { name: 'herita-test', version: '1.0.0' },
    source: {
      system: 'generic',
      sourceSystemId: 'generic.example',
      origin: 'https://generic.example',
      namespace: null,
      executedBy: { id: 'tester', name: 'テスト', code: 'tester' },
    },
    rootArchiveCollectionId: 'c001',
    // 書き込み検証のため、型上は許されない値も意図的に渡す
    relations: relations as unknown as ArchiveRelation[],
    collections: [collection],
  });

describe('generic archive format (body / comments / history / owners / new types)', () => {
  it('round-trips body, comments, history, attachment owners, sourceQuery and new types', async () => {
    const built = await build(baseCollection());
    const archive = await openArchive(await ZipArchiveSource.fromBytes(built.zipBytes, 'g.zip'));
    try {
      expect(archive.startupVerification.status).toBe('valid');
      expect(archive.manifest.format).toBe(ARCHIVE_FORMAT_ID);
      const col = archive.getCollection('c001')!;
      expect(col.schema.sourceSystemId).toBe('generic.example');

      // fields_json 内の FileRef に attachmentId が自動紐付けされる
      const fieldFiles = col.reader.getRecordById('1')!.fields.files as CanonicalFileRef[];
      expect(fieldFiles[0]?.attachmentId).toBe('att000001');

      // 取得条件は方言付きでマニフェストに残る
      expect(col.manifest.sourceQuery).toEqual({
        dialect: 'notion.filter',
        expression: '{"property":"Status","equals":"Done"}',
      });
      // 不正な日時は件数付きで警告される
      expect(col.manifest.warnings.some((w) => w.includes('日時値 1 件'))).toBe(true);

      const rec1 = col.reader.getRecordById('1')!;
      expect(rec1.body).toEqual({
        format: 'markdown',
        content: '# 本文見出し\n\nプロジェクト振り返り本文',
      });
      expect(col.reader.getRecordById('2')!.body).toBeNull();

      const comments = col.reader.getCommentsForRecord('1');
      expect(comments.map((c) => [c.commentId, c.parentCommentId, c.authorName])).toEqual([
        ['cm1', null, '佐藤'],
        ['cm2', 'cm1', '鈴木'],
      ]);
      const history = col.reader.getHistoryForRecord('1');
      expect(history.map((h) => h.kind)).toEqual(['updated', 'archived_by_bot']);
      expect(history[0]?.changes).toEqual([{ fieldCode: 'price', before: '9000', after: '10000' }]);

      const owners = col.reader
        .getAttachmentsForRecord('1')
        .map((a) => [a.originalName, a.ownerKind, a.ownerId, a.fieldCode, a.status])
        .sort();
      expect(owners).toEqual([
        ['comment.txt', 'comment', 'cm1', null, 'saved'],
        ['field.txt', 'field', null, 'files', 'saved'],
        ['record.txt', 'record', null, null, 'saved'],
      ]);
      const recordAtt = col.reader
        .getAttachmentsForRecord('1')
        .find((a) => a.ownerKind === 'record')!;
      const read = await archive.readAttachment('c001', recordAtt);
      expect(new TextDecoder().decode(read.bytes)).toBe('record-attachment');

      // 本文・コメントも全文検索の対象
      expect(
        col.reader.queryRecords({ search: '振り返り本文' }).records.map((r) => r.recordId)
      ).toEqual(['1']);
      expect(
        col.reader.queryRecords({ search: '固有キーワード' }).records.map((r) => r.recordId)
      ).toEqual(['1']);

      // currency / percent は数値としてソート・比較される
      const byPrice = col.reader.queryRecords({
        sort: { fieldCode: 'price', direction: 'asc', fieldType: 'currency' },
      });
      expect(byPrice.records.map((r) => r.recordId)).toEqual(['10', '2', '1']);
      const highRate = col.reader.queryRecords({
        filters: [{ fieldCode: 'rate', fieldType: 'percent', operator: 'gte', value: '50' }],
      });
      expect(highRate.records.map((r) => r.recordId).sort()).toEqual(['1', '2']);

      // 日時はオフセットを UTC に正規化して比較され、不正値はソート末尾に回る
      const byTime = col.reader.queryRecords({
        sort: { fieldCode: 'happened_at', direction: 'asc', fieldType: 'datetime' },
      });
      expect(byTime.records.map((r) => r.recordId)).toEqual(['1', '2', '10']);
      // 等値比較も UTC 正規化後の値で行う（record 1 の原文は 09:00+09:00）
      const atUtc = col.reader.queryRecords({
        filters: [
          {
            fieldCode: 'happened_at',
            fieldType: 'datetime',
            operator: 'eq',
            value: '2026-01-01T00:00:00Z',
          },
        ],
      });
      expect(atUtc.records.map((r) => r.recordId)).toEqual(['1']);
      const notAtUtc = col.reader.queryRecords({
        filters: [
          {
            fieldCode: 'happened_at',
            fieldType: 'datetime',
            operator: 'neq',
            value: '2026-01-01T09:00:00+09:00',
          },
        ],
      });
      expect(notAtUtc.records.map((r) => r.recordId).sort()).toEqual(['10', '2']);
      // 数値として解釈できない採番値は文字列順で並ぶ
      const byDocNo = col.reader.queryRecords({
        sort: { fieldCode: 'doc_no', direction: 'desc', fieldType: 'autonumber' },
      });
      expect(byDocNo.records.map((r) => r.recordId)).toEqual(['10', '2', '1']);
      // 値そのものは原文のまま保持
      expect(col.reader.getRecordById('10')!.fields.happened_at).toBe('2026/01/01 10:00');

      // `_id` という名前のテキストフィールドは主キー扱いされない
      const byUnderscoreId = col.reader.queryRecords({
        sort: { fieldCode: '_id', direction: 'asc', fieldType: 'text' },
      });
      expect(byUnderscoreId.records.map((r) => r.recordId)).toEqual(['2', '10', '1']);
      expect(col.reader.findRecordIdsByFieldValue('_id', 'zzz')).toEqual(['1']);
      expect(col.reader.findRecordIdsByRecordId('10')).toEqual(['10']);
      expect(col.schema.titleFieldCode).toBe('title');
      expect(col.schema.displayKeyFieldCode).toBe('doc_no');
    } finally {
      archive.close();
    }
  });

  it('rejects unknown field types and unknown relation kinds on write (writer obligation)', async () => {
    const unknownType = baseCollection();
    await expect(
      build({
        ...unknownType,
        normalizedSchema: {
          ...unknownType.normalizedSchema,
          fields: [...FIELDS, { code: 'x', label: 'X', type: 'hologram' }],
        },
      })
    ).rejects.toThrow(/hologram/);

    // record_id 型フィールドの値は主キーと一致しなければならない
    const mismatched = baseCollection();
    await expect(
      build({
        ...mismatched,
        records: [
          { ...mismatched.records[0]!, fields: { ...mismatched.records[0]!.fields, $id: '999' } },
        ],
      })
    ).rejects.toThrow(/differs from the primary key/);

    await expect(
      build(baseCollection(), [
        {
          id: 'r1',
          type: 'teleport',
          cardinality: 'one',
          source: { archiveCollectionId: 'c001', fieldCode: 'title' },
          targets: [
            {
              sourceSystemId: 'generic.example',
              sourceCollectionId: 'docs',
              archiveCollectionId: 'c001',
              status: 'included',
              key: { kind: 'record_id' },
            },
          ],
        },
      ])
    ).rejects.toThrow(/teleport/);

    // 既知種別と構造が異なる未知種別も、読み取り用スキーマで黙って除外されず拒否される
    await expect(
      build(baseCollection(), [{ id: 'r2', type: 'rollup', aggregate: { fn: 'sum' } }])
    ).rejects.toThrow(/rollup/);

    // アーカイブに含まれないコレクションを指すリレーションは拒否される
    await expect(
      build(baseCollection(), [
        {
          id: 'r3',
          type: 'reference',
          source: { archiveCollectionId: 'c001', fieldCode: 'title' },
          targets: [
            {
              sourceSystemId: 'generic.example',
              sourceCollectionId: 'other',
              archiveCollectionId: 'c404',
              status: 'included',
              key: { kind: 'record_id' },
            },
          ],
        },
      ])
    ).rejects.toThrow(/c404/);

    // views.json に未知フィルター演算子や未知 view kind を渡した場合はパース後に拒否される
    await expect(
      build({
        ...baseCollection(),
        views: {
          formatVersion: ARCHIVE_FORMAT_VERSION,
          archiveCollectionId: 'c001',
          views: [
            {
              id: 'v1',
              name: '不正フィルター',
              kind: 'list',
              fields: ['title'],
              filter: { op: 'regex', fieldCode: 'title', value: '.*' } as never,
            },
          ],
        },
      })
    ).rejects.toThrow(/regex/);

    await expect(
      build({
        ...baseCollection(),
        views: {
          formatVersion: ARCHIVE_FORMAT_VERSION,
          archiveCollectionId: 'c001',
          views: [{ id: 'v2', name: '未知ビュー', kind: 'kanban', fields: ['title'] }],
        },
      })
    ).rejects.toThrow(/kanban/);
  });

  it('compares non-numeric primary keys as strings and limits numeric ranges to all-digit keys', async () => {
    const base = baseCollection();
    const built = await build({
      ...base,
      includeAttachments: false,
      records: ['12', '3', '1f3a9c00-uuid'].map((recordId) => ({
        recordId,
        fields: { $id: recordId, title: `t-${recordId}` },
      })),
    });
    const archive = await openArchive(await ZipArchiveSource.fromBytes(built.zipBytes, 'pk.zip'));
    try {
      const col = archive.getCollection('c001')!;
      const ranged = col.reader.queryRecords({
        filters: [{ fieldCode: '$id', fieldType: 'record_id', operator: 'gt', value: '2' }],
      });
      // UUID の先頭数字（1）を CAST で読んで一致させない
      expect(ranged.records.map((r) => r.recordId).sort()).toEqual(['12', '3']);
      const sorted = col.reader.queryRecords({
        sort: { fieldCode: '$id', direction: 'asc', fieldType: 'record_id' },
      });
      expect(sorted.records.map((r) => r.recordId)).toEqual(['3', '12', '1f3a9c00-uuid']);
    } finally {
      archive.close();
    }
  });

  it('supports multi-currency objects, normalized comment/history timestamps, and entity email search', async () => {
    const base = baseCollection();
    const built = await build({
      ...base,
      includeAttachments: false,
      normalizedSchema: {
        ...base.normalizedSchema,
        fields: [...base.normalizedSchema.fields, { code: 'owner', label: '担当', type: 'user' }],
      },
      records: [
        {
          recordId: '1',
          fields: {
            $id: '1',
            title: '海外案件',
            price: { amount: '250.50', currency: 'USD' },
            owner: { id: 'u1', name: 'Alice', email: 'alice@global.example', kind: 'user' },
          },
          comments: [
            {
              commentId: 'c-late',
              createdAt: '2026-01-01T10:30:00+09:00', // 01:30Z
              body: { format: 'text', content: '後' },
            },
            {
              commentId: 'c-early',
              createdAt: '2026-01-01T01:00:00Z', // 01:00Z
              body: { format: 'text', content: '先' },
            },
          ],
          history: [
            { eventId: 'h-late', occurredAt: '2026-01-01T12:00:00+09:00', kind: 'updated' },
            { eventId: 'h-early', occurredAt: '2026-01-01T02:00:00Z', kind: 'created' },
          ],
        },
        {
          recordId: '2',
          fields: {
            $id: '2',
            title: '国内案件',
            price: { amount: '100', currency: 'JPY' },
          },
        },
      ],
    });
    const archive = await openArchive(await ZipArchiveSource.fromBytes(built.zipBytes, 'mc.zip'));
    try {
      const col = archive.getCollection('c001')!;
      const byPrice = col.reader.queryRecords({
        sort: { fieldCode: 'price', direction: 'asc', fieldType: 'currency' },
      });
      expect(byPrice.records.map((r) => r.recordId)).toEqual(['2', '1']);
      expect(
        col.reader.queryRecords({ search: 'alice@global.example' }).records.map((r) => r.recordId)
      ).toEqual(['1']);
      // UTC 正規化されているため +09:00 と Z の混在でも時系列順に並ぶ
      expect(col.reader.getCommentsForRecord('1').map((c) => c.commentId)).toEqual([
        'c-early',
        'c-late',
      ]);
      expect(col.reader.getHistoryForRecord('1').map((h) => h.eventId)).toEqual([
        'h-early',
        'h-late',
      ]);
      const csv = exportRecordsToCsv(byPrice.records, col.schema.fields, { includeBom: false });
      expect(csv).toContain('250.50 USD');
      expect(csv).toContain('100 JPY');
    } finally {
      archive.close();
    }
  });

  it('preserves markdown rich_text angle brackets and handles mixed autonumber eq/neq filters', async () => {
    const base = baseCollection();
    const built = await build({
      ...base,
      includeAttachments: false,
      normalizedSchema: {
        ...base.normalizedSchema,
        fields: [
          { code: '$id', label: 'ID', type: 'record_id' },
          { code: 'doc_no', label: '番号', type: 'autonumber' },
          { code: 'notes', label: 'メモ', type: 'rich_text', format: 'markdown' },
        ],
      },
      records: [
        {
          recordId: '1',
          fields: {
            $id: '1',
            doc_no: '9007199254740993',
            notes: '型は Array<string> で連絡先は <user@example.com>',
          },
        },
        {
          recordId: '2',
          fields: { $id: '2', doc_no: '10', notes: '通常メモ' },
        },
        {
          recordId: '3',
          fields: { $id: '3', doc_no: 'DOC-2', notes: '英数字番号' },
        },
      ],
    });
    const archive = await openArchive(await ZipArchiveSource.fromBytes(built.zipBytes, 'md.zip'));
    try {
      const col = archive.getCollection('c001')!;
      // markdown の <...> が HTML タグとして削られず検索可能
      expect(
        col.reader.queryRecords({ search: 'Array<string>' }).records.map((r) => r.recordId)
      ).toEqual(['1']);
      expect(
        col.reader.queryRecords({ search: '<user@example.com>' }).records.map((r) => r.recordId)
      ).toEqual(['1']);
      // autonumber の数値・文字列ハイブリッド eq / neq
      expect(
        col.reader
          .queryRecords({
            filters: [
              { fieldCode: 'doc_no', fieldType: 'autonumber', operator: 'eq', value: '10' },
            ],
          })
          .records.map((r) => r.recordId)
      ).toEqual(['2']);
      expect(
        col.reader
          .queryRecords({
            filters: [
              { fieldCode: 'doc_no', fieldType: 'autonumber', operator: 'eq', value: 'DOC-2' },
            ],
          })
          .records.map((r) => r.recordId)
      ).toEqual(['3']);
    } finally {
      archive.close();
    }
  });

  it('resolves currencyFieldCode in FTS search and CSV export (Salesforce / HubSpot style)', async () => {
    const base = baseCollection();
    const built = await build({
      ...base,
      includeAttachments: false,
      normalizedSchema: {
        ...base.normalizedSchema,
        fields: [
          { code: '$id', label: 'ID', type: 'record_id' },
          { code: 'title', label: '商談名', type: 'text' },
          { code: 'CurrencyIsoCode', label: '通貨', type: 'single_select' },
          {
            code: 'Amount',
            label: '金額',
            type: 'currency',
            currencyCode: 'JPY',
            currencyFieldCode: 'CurrencyIsoCode',
          },
          {
            code: 'MultiAmount',
            label: 'マルチ金額',
            type: 'currency',
            currencyCode: 'JPY',
          },
        ],
      },
      records: [
        {
          recordId: '1',
          fields: { $id: '1', title: '米国案件', CurrencyIsoCode: ' USD ', Amount: '12500.50' },
        },
        {
          recordId: '2',
          fields: {
            $id: '2',
            title: '欧州案件',
            CurrencyIsoCode: 'EUR',
            Amount: 8000,
            MultiAmount: { amount: '', currency: 'USD' },
          },
        },
        {
          recordId: '3',
          fields: { $id: '3', title: '国内案件', CurrencyIsoCode: '   ', Amount: '5000' },
        },
      ],
    });
    const archive = await openArchive(await ZipArchiveSource.fromBytes(built.zipBytes, 'cfc.zip'));
    try {
      const col = archive.getCollection('c001')!;
      expect(
        col.reader.queryRecords({ search: '12500.50 USD' }).records.map((r) => r.recordId)
      ).toEqual(['1']);
      expect(
        col.reader.queryRecords({ search: '8000 EUR' }).records.map((r) => r.recordId)
      ).toEqual(['2']);
      const csv = exportRecordsToCsv(col.reader.listAllRecords(), col.schema.fields, {
        includeBom: false,
      });
      expect(csv).toContain('12500.50 USD');
      expect(csv).toContain('8000 EUR');
      // 参照先通貨が空白のみの場合は currencyCode へフォールバックする
      expect(csv).toContain('5000 JPY');
      // amount が空の CurrencyValue は通貨コード単体（"USD"）を出力しない
      const row2 = csv.split('\r\n').find((line) => line.startsWith('2,')) ?? '';
      expect(row2.endsWith(',')).toBe(true);
    } finally {
      archive.close();
    }
  });

  it('extracts human-readable text from JSON body/comments (ADF/Blocks) without FTS key pollution', async () => {
    const base = baseCollection();
    const adfDoc = JSON.stringify({
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'panel',
          attrs: {
            panelType: 'info',
            localId: 'adf-node-001',
            created_time: '2026-01-01T00:00:00Z',
          },
          content: [
            {
              type: 'paragraph',
              attrs: { align: 'left' },
              content: [{ type: 'text', text: '本番リリース手順の確認' }],
            },
          ],
        },
      ],
    });
    const adfComment = JSON.stringify({
      type: 'doc',
      version: 1,
      content: [{ type: 'bulletList', content: [{ type: 'text', text: '承認済みコメント' }] }],
    });
    const built = await build({
      ...base,
      includeAttachments: false,
      normalizedSchema: {
        ...base.normalizedSchema,
        fields: [
          { code: '$id', label: 'ID', type: 'record_id' },
          { code: 'title', label: '件名', type: 'text' },
        ],
      },
      records: [
        {
          recordId: '1',
          fields: { $id: '1', title: 'イシュー1' },
          body: { format: 'json', content: adfDoc },
          comments: [
            {
              commentId: 'c1',
              body: { format: 'json', content: adfComment },
            },
          ],
        },
      ],
    });
    const archive = await openArchive(await ZipArchiveSource.fromBytes(built.zipBytes, 'adf.zip'));
    try {
      const col = archive.getCollection('c001')!;
      expect(
        col.reader.queryRecords({ search: 'リリース手順' }).records.map((r) => r.recordId)
      ).toEqual(['1']);
      expect(
        col.reader.queryRecords({ search: '承認済み' }).records.map((r) => r.recordId)
      ).toEqual(['1']);
      // JSON キー名や AST 構造タグ・メタデータ識別子は全文検索にヒットしない
      expect(col.reader.queryRecords({ search: 'paragraph' }).records).toHaveLength(0);
      expect(col.reader.queryRecords({ search: 'bulletList' }).records).toHaveLength(0);
      expect(col.reader.queryRecords({ search: 'attrs' }).records).toHaveLength(0);
      expect(col.reader.queryRecords({ search: 'adf-node-001' }).records).toHaveLength(0);
      expect(col.reader.queryRecords({ search: 'info' }).records).toHaveLength(0);
    } finally {
      archive.close();
    }
  });

  it('sorts and filters >19-digit numeric record_ids without 64-bit integer saturation', async () => {
    const base = baseCollection();
    const ids = [
      '100000000000000000002',
      '99999999999999999999',
      '100000000000000000001',
      '000000000000000000009',
      'uuid-abc',
    ];
    const built = await build({
      ...base,
      includeAttachments: false,
      normalizedSchema: {
        ...base.normalizedSchema,
        fields: [
          { code: '$id', label: 'ID', type: 'record_id' },
          { code: 'title', label: '件名', type: 'text' },
        ],
      },
      records: ids.map((recordId) => ({ recordId, fields: { $id: recordId, title: recordId } })),
    });
    const archive = await openArchive(
      await ZipArchiveSource.fromBytes(built.zipBytes, 'bigid.zip')
    );
    try {
      const col = archive.getCollection('c001')!;
      expect(col.reader.listAllRecords().map((r) => r.recordId)).toEqual([
        '000000000000000000009',
        '99999999999999999999',
        '100000000000000000001',
        '100000000000000000002',
        'uuid-abc',
      ]);
      const gtBig = col.reader.queryRecords({
        filters: [
          {
            fieldCode: '$id',
            fieldType: 'record_id',
            operator: 'gt',
            value: '100000000000000000001',
          },
        ],
      });
      expect(gtBig.records.map((r) => r.recordId)).toEqual(['100000000000000000002']);

      // 20桁超の小数・符号付き十進数リテラルも 53bit 丸めなしで厳密比較される
      const gtBigDecimal = col.reader.queryRecords({
        filters: [
          {
            fieldCode: '$id',
            fieldType: 'record_id',
            operator: 'gt',
            value: '+100000000000000000001.5',
          },
        ],
      });
      expect(gtBigDecimal.records.map((r) => r.recordId)).toEqual(['100000000000000000002']);

      // 16進表記（0x10）は十進数値として誤分類されず文字列比較へフォールバックする
      const gtHex = col.reader.queryRecords({
        filters: [{ fieldCode: '$id', fieldType: 'record_id', operator: 'gt', value: '0x10' }],
      });
      expect(gtHex.records.map((r) => r.recordId)).toContain('uuid-abc');

      const ltDecimal = col.reader.queryRecords({
        filters: [{ fieldCode: '$id', fieldType: 'record_id', operator: 'lt', value: '9.5' }],
      });
      expect(ltDecimal.records.map((r) => r.recordId)).toEqual(['000000000000000000009']);

      const gtNegative = col.reader.queryRecords({
        filters: [{ fieldCode: '$id', fieldType: 'record_id', operator: 'gt', value: '-1' }],
      });
      expect(gtNegative.records).toHaveLength(4);
    } finally {
      archive.close();
    }
  });

  it('auto-shards attachments into bucket subdirectories at threshold and round-trips cleanly', async () => {
    const base = baseCollection();
    const count = ATTACHMENT_SHARD_THRESHOLD;
    const files: CanonicalFileRef[] = Array.from({ length: count }, (_, idx) => ({
      sourceFileId: `f-${idx}`,
      name: `doc-${idx}.txt`,
      mimeType: 'text/plain',
    }));
    const payload = encodeUtf8('x');
    const built = await build({
      ...base,
      includeAttachments: true,
      normalizedSchema: {
        ...base.normalizedSchema,
        fields: [
          { code: '$id', label: 'ID', type: 'record_id' },
          { code: 'files', label: '添付', type: 'file' },
        ],
      },
      records: [{ recordId: '1', fields: { $id: '1', files } }],
      downloadAttachment: async () => payload,
    });
    expect(built.entries.has('collections/c001/attachments/000/att000001_doc-0.txt')).toBe(true);
    const archive = await openArchive(
      await ZipArchiveSource.fromBytes(built.zipBytes, 'sharded.zip')
    );
    try {
      expect(archive.startupVerification.status).toBe('valid');
      const col = archive.getCollection('c001')!;
      const atts = col.reader.getAttachmentsForRecord('1');
      expect(atts).toHaveLength(count);
      const firstRead = await archive.readAttachment('c001', atts[0]!);
      expect(firstRead.verified).toBe(true);
      expect(new TextDecoder().decode(firstRead.bytes)).toBe('x');
    } finally {
      archive.close();
    }
  });
});

describe('kintone adapter mapping to the generic format', () => {
  it('maps LINK protocols, RECORD_NUMBER, CALC formats and computed flags', () => {
    expect(mapKintoneFieldType('LINK', { protocol: 'MAIL' })).toBe('email');
    expect(mapKintoneFieldType('LINK', { protocol: 'CALL' })).toBe('phone');
    expect(mapKintoneFieldType('LINK', { protocol: 'WEB' })).toBe('link');
    expect(mapKintoneFieldType('CALC', { format: 'DATETIME' })).toBe('datetime');
    expect(mapKintoneFieldType('CALC', { format: 'HOUR_MINUTE' })).toBe('text');
    expect(mapKintoneFieldType('CALC', {})).toBe('number');

    const { fields, displayKeyFieldCode } = convertKintoneFormFieldsToNormalized({
      properties: {
        レコード番号: { type: 'RECORD_NUMBER', code: 'レコード番号', label: 'レコード番号' },
        total: { type: 'CALC', code: 'total', label: '合計', format: 'NUMBER' },
        mail: { type: 'LINK', code: 'mail', label: 'メール', protocol: 'MAIL' },
        grp: { type: 'GROUP', code: 'grp', label: 'グループ' },
      },
    });
    expect(displayKeyFieldCode).toBe('レコード番号');
    expect(fields[0]).toMatchObject({ code: '$id', type: 'record_id' });
    const byCode = new Map(fields.map((f) => [f.code, f]));
    expect(byCode.get('レコード番号')?.type).toBe('autonumber');
    expect(byCode.get('total')).toMatchObject({ type: 'number', computed: true });
    expect(byCode.get('mail')?.type).toBe('email');
    expect(byCode.has('grp')).toBe(false);
  });

  it('keeps $id as a record_id field value and converts comments', () => {
    const rec = convertKintoneRecordToCanonical({
      $id: { type: '__ID__', value: '42' },
      title: { type: 'SINGLE_LINE_TEXT', value: 'x' },
    });
    expect(rec.recordId).toBe('42');
    expect(rec.fields.$id).toBe('42');

    const comments = convertKintoneCommentsToCanonical({
      comments: [
        {
          id: '3',
          text: 'よろしく',
          createdAt: '2026-01-01T00:00:00Z',
          creator: { code: 'sato', name: '佐藤' },
          mentions: [{ code: 'suzuki', type: 'USER' }],
        },
        { text: 'ID なしは捨てる' },
      ],
    });
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({
      commentId: '3',
      body: { format: 'text', content: 'よろしく' },
      mentions: [{ id: 'suzuki', code: 'suzuki', kind: 'user' }],
    });

    const views = convertKintoneViewsToNormalized(
      'c001',
      {
        views: {
          myTasks: {
            id: '10',
            name: '自分の担当',
            type: 'LIST',
            fields: ['title'],
            filterCond: 'assignee in (LOGINUSER())',
            index: '0',
          },
          schedule: {
            id: '11',
            name: '期日カレンダー',
            type: 'CALENDAR',
            date: 'due_date',
            title: 'title',
            filterCond: 'status = "進行中"',
            sort: 'due_date asc',
            index: '1',
          },
          sameFieldCal: {
            id: '12',
            name: '日付のみカレンダー',
            type: 'CALENDAR',
            date: 'due_date',
            title: 'due_date',
            index: '2',
          },
          noTitleCal: {
            id: '14',
            name: 'タイトル不正フォールバック',
            type: 'CALENDAR',
            date: 'due_date',
            title: 'nonexistent_title',
            index: '3',
          },
          brokenCal: {
            id: '13',
            name: '存在しない日付フィールド',
            type: 'CALENDAR',
            date: 'missing_date',
            title: 'title',
            index: '4',
          },
        },
      },
      [
        { code: 'title', label: '件名', type: 'text' },
        { code: 'due_date', label: '期日', type: 'date' },
        { code: 'status', label: '状態', type: 'single_select' },
      ]
    );
    expect(NormalizedViewsFileSchema.parse(views)).toEqual(views);
    expect(views.views).toHaveLength(4);
    expect(views.views[0]?.isDefault).toBe(true);
    expect(views.views[0]?.filter).toBeUndefined();
    expect(views.views[0]?.sourceFilter).toMatchObject({
      dialect: 'kintone',
      expression: 'assignee in (LOGINUSER())',
      evaluable: false,
    });
    expect(views.views[1]).toEqual({
      id: '11',
      name: '期日カレンダー',
      kind: 'calendar',
      dateFieldCode: 'due_date',
      fields: ['title', 'due_date'],
      filter: { op: 'eq', fieldCode: 'status', value: '進行中' },
      sourceFilter: {
        dialect: 'kintone',
        expression: 'status = "進行中"',
        evaluable: true,
      },
      sort: [{ fieldCode: 'due_date', direction: 'asc' }],
    });
    expect(views.views[2]).toEqual({
      id: '12',
      name: '日付のみカレンダー',
      kind: 'calendar',
      dateFieldCode: 'due_date',
      fields: ['due_date'],
    });
    expect(views.views[3]).toEqual({
      id: '14',
      name: 'タイトル不正フォールバック',
      kind: 'calendar',
      dateFieldCode: 'due_date',
      fields: ['due_date'],
    });

    const calFirstViews = convertKintoneViewsToNormalized(
      'c001',
      {
        views: {
          cal: { id: 'c1', name: '既定カレンダー', type: 'CALENDAR', date: 'due_date', index: '0' },
          list: { id: 'l1', name: '一覧', type: 'LIST', fields: ['title'], index: '1' },
        },
      },
      [
        { code: 'title', label: '件名', type: 'text' },
        { code: 'due_date', label: '期日', type: 'date' },
      ]
    );
    expect(NormalizedViewsFileSchema.parse(calFirstViews)).toEqual(calFirstViews);
    expect(calFirstViews.views[0]).toMatchObject({
      id: 'c1',
      kind: 'calendar',
      dateFieldCode: 'due_date',
      fields: ['due_date'],
      isDefault: true,
    });
  });
});

describe('v1.1.0 format extensions (ranges, edge meta, body attachments, external links, dedup, signatures, entity json)', () => {
  it('round-trips v1.1.0 features across SQLite, FTS, CSV/JSON export, migration, and signature verification', async () => {
    const sharedBytes = encodeUtf8('shared-binary-content-for-dedup-test');
    const inlineImgBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);

    const built = await buildArchiveBundle({
      archiveId: 'arc-v11-001',
      createdAt: '2026-12-10T01:00:00.000Z',
      timezone: 'Asia/Tokyo',
      locale: 'ja-JP',
      generator: { name: 'herita-v11-test', version: '1.1.0' },
      source: {
        system: 'multi-saas',
        sourceSystemId: 'workspace.example',
        origin: 'https://workspace.example',
        namespace: 'org-1',
        executedBy: {
          id: 'u-admin',
          name: '管理者',
          code: 'admin',
          email: 'admin@example.com',
          kind: 'user',
        },
      },
      rootArchiveCollectionId: 'c001',
      relations: [],
      collections: [
        {
          archiveCollectionId: 'c001',
          sourceSystem: 'jira',
          sourceCollectionId: 'PROJ',
          namespace: 'workspace',
          name: '課題・ドキュメント',
          isRoot: true,
          accessScope: 'full',
          includeAttachments: true,
          deduplicateAttachments: true,
          normalizedSchema: {
            formatVersion: ARCHIVE_FORMAT_VERSION,
            archiveCollectionId: 'c001',
            sourceSystem: 'jira',
            sourceCollectionId: 'PROJ',
            namespace: 'workspace',
            name: '課題・ドキュメント',
            revision: '1',
            fields: [
              { code: 'title', label: '件名', type: 'text' },
              { code: 'sprint_dates', label: 'スプリント期間', type: 'date_range' },
              { code: 'meeting_slot', label: '会議枠', type: 'datetime_range' },
              { code: 'linked_issues', label: '関連課題', type: 'reference' },
              { code: 'files', label: '添付', type: 'file' },
            ],
          },
          views: {
            formatVersion: ARCHIVE_FORMAT_VERSION,
            archiveCollectionId: 'c001',
            views: [
              {
                id: 'v-board',
                name: 'ボード',
                kind: 'board',
                fields: ['title', 'sprint_dates'],
                groupByFieldCode: 'title',
              },
            ],
          },
          records: [
            {
              recordId: 'ISSUE-1',
              creator: {
                id: 'u-alice',
                name: 'アリス',
                code: 'alice',
                email: 'alice@example.com',
                kind: 'user',
              },
              modifier: {
                id: 'u-bot',
                name: 'Automation Bot',
                email: 'bot@example.com',
                kind: 'bot',
              },
              fields: {
                title: 'v1.1.0 仕様検証タスク',
                sprint_dates: { start: '2026-04-01', end: '2026-04-14' },
                meeting_slot: {
                  start: '2026-04-02T09:00:00+09:00',
                  end: '2026-04-02T10:30:00+09:00',
                  timeZone: 'Asia/Tokyo',
                },
                linked_issues: [
                  {
                    key: 'ISSUE-2',
                    label: '先行タスク',
                    relationLabels: ['blocks', 'primary'],
                    direction: 'outward',
                    edgeMeta: { category: 'HUBSPOT_DEFINED', typeId: 279 },
                  },
                ],
                files: [
                  {
                    sourceFileId: 'f-dup-1',
                    name: 'spec-a.txt',
                    mimeType: 'text/plain',
                    sizeBytes: sharedBytes.byteLength,
                  },
                  {
                    name: 'External Design Doc',
                    mimeType: 'application/vnd.google-apps.document',
                    sizeBytes: null,
                    externalUrl: 'https://docs.google.com/document/d/abc123',
                  },
                ],
              },
              body: {
                format: 'markdown',
                content: '# 仕様概要\n\n![図解](herita-attachment://img_arch_01)',
                attachments: [
                  {
                    attachmentId: 'img_arch_01',
                    sourceFileId: 'f-inline-1',
                    name: 'arch.png',
                    mimeType: 'image/png',
                    sizeBytes: inlineImgBytes.byteLength,
                  },
                ],
              },
              comments: [
                {
                  commentId: 'c-internal-1',
                  author: {
                    id: 'u-bob',
                    name: 'ボブ',
                    code: 'bob',
                    email: 'bob@example.com',
                    kind: 'user',
                  },
                  createdAt: '2026-04-02T02:00:00Z',
                  body: { format: 'markdown', content: '社内確認メモです' },
                  visibility: 'internal',
                  visibilityDetail: 'Support Agents',
                },
              ],
              history: [
                {
                  eventId: 'h-1',
                  occurredAt: '2026-04-02T03:00:00Z',
                  actor: {
                    id: 'u-carol',
                    name: 'キャロル',
                    email: 'carol@example.com',
                    kind: 'user',
                  },
                  kind: 'status_changed',
                  summary: '進行中へ変更',
                },
              ],
            },
            {
              recordId: 'ISSUE-2',
              fields: {
                title: '先行タスク',
                sprint_dates: { start: '2026-03-15', end: '2026-03-31' },
                meeting_slot: '2026-04-02',
                linked_issues: [],
                files: [
                  {
                    sourceFileId: 'f-dup-2',
                    name: 'spec-b.txt',
                    mimeType: 'text/plain',
                    sizeBytes: sharedBytes.byteLength,
                  },
                ],
              },
            },
          ],
          downloadAttachment: async (ref) => {
            if (ref.sourceFileId === 'f-inline-1') return inlineImgBytes;
            if (ref.sourceFileId === 'f-dup-1' || ref.sourceFileId === 'f-dup-2') {
              return sharedBytes;
            }
            throw new Error(`unexpected download call for ${ref.sourceFileId}`);
          },
        },
      ],
    });

    // 外部リンクのみの添付を含んでも complete_for_scope を維持する
    expect(built.manifest.collections[0]?.status).toBe('complete_for_scope');
    expect(built.manifest.collections[0]?.sourceSystem).toBe('jira');
    expect(built.manifest.collections[0]?.attachmentCount).toBe(4);
    expect(built.manifest.collections[0]?.attachmentSavedCount).toBe(3);

    // 同一 SHA-256 の添付は物理エントリが 1 本に重複排除される
    const savedSpecEntries = [...built.entries.keys()].filter(
      (k) => k.startsWith('collections/c001/attachments/') && k.endsWith('.txt')
    );
    expect(savedSpecEntries).toHaveLength(1);

    // 外部署名ファイル（signatures/checksums.json.jws）を追加しても valid のままで、
    // 規約外の signatures/evil.txt やサブディレクトリは unlistedPaths に計上される
    const entriesWithSig: Record<string, Uint8Array> = {};
    for (const [k, v] of built.entries.entries()) entriesWithSig[k] = v;
    entriesWithSig['signatures/checksums.json.jws'] = encodeUtf8('eyJhbGciOiJFUzI1NiJ9.mock.sig');

    const opened = await openArchive(new MemoryArchiveSource(entriesWithSig));
    try {
      expect(opened.startupVerification.status).toBe('valid');
      expect(opened.startupVerification.unlistedPaths).toEqual([]);
      expect(opened.startupVerification.signaturePaths).toEqual(['signatures/checksums.json.jws']);

      const col = opened.getCollection('c001')!;
      const rec1 = col.reader.getRecordById('ISSUE-1')!;
      expect(rec1.creator?.email).toBe('alice@example.com');
      expect(rec1.modifier?.kind).toBe('bot');
      expect(rec1.body?.format).toBe('markdown');
      expect(rec1.body?.content).toContain('herita-attachment://img_arch_01');

      // 作成者 email・エッジラベルでの FTS 全文検索
      expect(col.reader.queryRecords({ search: 'alice@example.com' }).total).toBe(1);
      expect(col.reader.queryRecords({ search: 'blocks' }).total).toBe(1);
      expect(col.reader.queryRecords({ search: 'bob@example.com' }).total).toBe(1);

      // date_range / datetime_range のフィルタ検索（暦日と RFC 3339 の混在境界を含む）
      const aprilMeetings = col.reader.queryRecords({
        filters: [
          {
            fieldCode: 'meeting_slot',
            fieldType: 'datetime_range',
            operator: 'lte',
            value: '2026-04-02',
          },
        ],
      });
      expect(aprilMeetings.total).toBe(2);
      const aprilSprints = col.reader.queryRecords({
        filters: [
          {
            fieldCode: 'sprint_dates',
            fieldType: 'date_range',
            operator: 'gte',
            value: '2026-04-01',
          },
        ],
      });
      expect(aprilSprints.records.map((r) => r.recordId)).toEqual(['ISSUE-1']);

      // body 添付の事前指定 ID・external 添付・dedup 添付の確認
      const rec1Atts = col.reader.getAttachmentsForRecord('ISSUE-1');
      const inlineAtt = rec1Atts.find((a) => a.attachmentId === 'img_arch_01');
      expect(inlineAtt?.ownerKind).toBe('body');
      expect(inlineAtt?.status).toBe('saved');

      const extAtt = rec1Atts.find((a) => a.originalName === 'External Design Doc');
      expect(extAtt?.status).toBe('external');
      expect(extAtt?.externalUrl).toBe('https://docs.google.com/document/d/abc123');
      expect(extAtt?.archivePath).toBeNull();

      const dupAtt1 = rec1Atts.find((a) => a.sourceFileId === 'f-dup-1')!;
      const dupAtt2 = col.reader
        .getAttachmentsForRecord('ISSUE-2')
        .find((a) => a.sourceFileId === 'f-dup-2')!;
      expect(dupAtt1.archivePath).toBe(dupAtt2.archivePath);

      // コメント visibility / author / 履歴 actor の復元
      const comments = col.reader.getCommentsForRecord('ISSUE-1');
      expect(comments[0]?.visibility).toBe('internal');
      expect(comments[0]?.visibilityDetail).toBe('Support Agents');
      expect(comments[0]?.author?.email).toBe('bob@example.com');

      const history = col.reader.getHistoryForRecord('ISSUE-1');
      expect(history[0]?.actor?.email).toBe('carol@example.com');

      // CSV / JSON 再エクスポートにレンジ・エッジラベル・作成者エンティティが反映される
      const allRecs = col.reader.listAllRecords();
      const csv = exportRecordsToCsv(allRecs, col.schema.fields);
      expect(csv).toContain('2026-04-01 ~ 2026-04-14');
      expect(csv).toContain('先行タスク (ISSUE-2) [→ blocks, primary]');

      const jsonText = exportRecordsToJson(allRecs);
      expect(jsonText).toContain('"email": "alice@example.com"');

      // 移行しても事前指定 attachmentId / externalUrl / visibility / sourceSystem / 重複排除が保持される
      const migrated = await migrateArchive(opened.source, {
        migratedAt: '2026-12-10T02:00:00.000Z',
      });
      const migratedSavedSpecs = [...migrated.bundle.entries.keys()].filter(
        (k) => k.startsWith('collections/c001/attachments/') && k.endsWith('.txt')
      );
      expect(migratedSavedSpecs).toHaveLength(1);
      const migratedOpened = await openArchive(
        await ZipArchiveSource.fromBytes(migrated.bundle.zipBytes, 'migrated-v11.zip')
      );
      try {
        const mCol = migratedOpened.getCollection('c001')!;
        expect(mCol.manifest.sourceSystem).toBe('jira');
        const mRec1 = mCol.reader.getRecordById('ISSUE-1')!;
        expect(mRec1.creator?.email).toBe('alice@example.com');
        expect(mCol.reader.getCommentsForRecord('ISSUE-1')[0]?.visibility).toBe('internal');
        const mAtts = mCol.reader.getAttachmentsForRecord('ISSUE-1');
        expect(mAtts.find((a) => a.attachmentId === 'img_arch_01')?.ownerKind).toBe('body');
        expect(mAtts.find((a) => a.originalName === 'External Design Doc')?.externalUrl).toBe(
          'https://docs.google.com/document/d/abc123'
        );
      } finally {
        await migratedOpened.closeAsync();
      }
    } finally {
      await opened.closeAsync();
    }

    // 規約外の signatures/ ファイルは未登録ファイルとして検知される
    const entriesWithEvilSig = {
      ...entriesWithSig,
      'signatures/evil.txt': encodeUtf8('malicious'),
      'signatures/sub/checksums.json.jws': encodeUtf8('nested'),
    };
    const evilReport = await verifyArchiveSource(new MemoryArchiveSource(entriesWithEvilSig));
    expect(evilReport.status).toBe('incomplete');
    expect(evilReport.unlistedPaths).toEqual([
      'signatures/evil.txt',
      'signatures/sub/checksums.json.jws',
    ]);
    expect(evilReport.signaturePaths).toEqual(['signatures/checksums.json.jws']);
  });

  it('rejects duplicate (including case-insensitive) or invalid preassigned attachmentId and avoids auto-ID collision', async () => {
    await expect(
      build(
        baseCollection({
          records: [
            {
              recordId: '1',
              fields: { $id: '1', title: 'dup' },
              attachments: [
                { attachmentId: 'Att_Dup', sourceFileId: 'f1', name: 'a.txt' },
                { attachmentId: 'att_dup', sourceFileId: 'f2', name: 'b.txt' },
              ],
            },
          ],
        })
      )
    ).rejects.toThrow(/Duplicate preassigned attachmentId/);

    await expect(
      build(
        baseCollection({
          records: [
            {
              recordId: '1',
              fields: { $id: '1', title: 'bad' },
              attachments: [{ attachmentId: '../bad', sourceFileId: 'f1', name: 'a.txt' }],
            },
          ],
        })
      )
    ).rejects.toThrow();

    // 大文字事前指定 ATT000001 と自動採番が衝突せず att000002 へ退避すること
    const builtCase = await build(
      baseCollection({
        records: [
          {
            recordId: '1',
            fields: { $id: '1', title: 'case-safe' },
            attachments: [
              { attachmentId: 'ATT000001', sourceFileId: 'f-record', name: 'same.txt' },
              { sourceFileId: 'f-comment', name: 'same.txt' },
            ],
          },
        ],
      })
    );
    const openedCase = await openArchive(
      await ZipArchiveSource.fromBytes(builtCase.zipBytes, 'case-safe.zip')
    );
    try {
      const atts = openedCase.getCollection('c001')!.reader.getAttachmentsForRecord('1');
      expect(atts.map((a) => a.attachmentId).sort()).toEqual(['ATT000001', 'att000002']);
    } finally {
      await openedCase.closeAsync();
    }
  });

  it('enforces 1 MiB signature limit on DirectoryHandleArchiveSource and treats empty date_range as is_empty', async () => {
    const built = await build(
      baseCollection({
        normalizedSchema: {
          formatVersion: ARCHIVE_FORMAT_VERSION,
          archiveCollectionId: 'c001',
          sourceSystem: 'generic',
          sourceCollectionId: 'col-1',
          namespace: null,
          name: '汎用',
          revision: '1',
          fields: [
            { code: '$id', label: 'ID', type: 'record_id' },
            { code: 'period', label: '期間', type: 'date_range' },
          ],
        },
        records: [
          { recordId: '1', fields: { $id: '1', period: { start: null, end: null } } },
          { recordId: '2', fields: { $id: '2', period: { start: '2026-04-01', end: null } } },
        ],
      })
    );

    // DirectoryHandleArchiveSource で 1 MiB 超の署名ファイルがバイパスされず unlistedPaths に計上される
    const oversizedSig = new Uint8Array(1024 * 1024 + 10);
    const makeFileHandle = (name: string, bytes: Uint8Array) => ({
      kind: 'file' as const,
      name,
      getFile: async () => new File([bytes.slice()], name),
    });

    type MockDir = {
      kind: 'directory';
      name: string;
      children: Map<string, ReturnType<typeof makeFileHandle> | MockDir>;
      values: () => AsyncIterable<ReturnType<typeof makeFileHandle> | MockDir>;
    };
    const makeDir = (name: string): MockDir => {
      const children = new Map<string, ReturnType<typeof makeFileHandle> | MockDir>();
      return {
        kind: 'directory',
        name,
        children,
        async *values() {
          for (const child of children.values()) yield child;
        },
      };
    };
    const rootDir = makeDir('archive');
    const insertPath = (relPath: string, bytes: Uint8Array) => {
      const parts = relPath.split('/');
      let cur = rootDir;
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i]!;
        let next = cur.children.get(seg);
        if (next?.kind !== 'directory') {
          next = makeDir(seg);
          cur.children.set(seg, next);
        }
        cur = next;
      }
      const fileName = parts[parts.length - 1]!;
      cur.children.set(fileName, makeFileHandle(fileName, bytes));
    };
    for (const [p, b] of built.entries.entries()) insertPath(p, b);
    insertPath('signatures/checksums.json.jws', oversizedSig);

    const dirSource = await DirectoryHandleArchiveSource.open(rootDir);
    const report = await verifyArchiveSource(dirSource);
    expect(report.status).toBe('incomplete');
    expect(report.signaturePaths).toEqual([]);
    expect(report.unlistedPaths).toEqual(['signatures/checksums.json.jws']);

    // 空の date_range `{ start: null, end: null }` は SQLite の is_empty 検索に一致する
    const opened = await openArchive(await ZipArchiveSource.fromBytes(built.zipBytes, 'empty.zip'));
    try {
      const emptyRes = opened
        .getCollection('c001')!
        .reader.queryRecords({ filters: [{ fieldCode: 'period', operator: 'is_empty' }] });
      expect(emptyRes.records.map((r) => r.recordId)).toEqual(['1']);
    } finally {
      await opened.closeAsync();
    }
  });

  it('matches attachments by attachmentId during migration even when same sourceFileId order differs from attachmentId order', async () => {
    const payloadSecond = encodeUtf8('SECOND-FILE-PAYLOAD-ATT000002');
    const payloadFirst = encodeUtf8('FIRST-FILE-PAYLOAD-ATT000001');
    const shaSecond = await sha256Hex(payloadSecond);
    const shaFirst = await sha256Hex(payloadFirst);

    const built = await buildArchiveBundle({
      archiveId: 'herita-att-order-test',
      generator: { name: 'test', version: '1.1.0' },
      createdAt: '2026-06-01T10:00:00.000Z',
      startedAt: '2026-06-01T09:50:00.000Z',
      finishedAt: '2026-06-01T09:59:30.000Z',
      source: {
        system: 'generic',
        sourceSystemId: 'example',
        origin: 'https://example.invalid',
        namespace: null,
        executedBy: { id: 'u1', name: 'Tester' },
      },
      rootArchiveCollectionId: 'c001',
      collections: [
        {
          archiveCollectionId: 'c001',
          sourceCollectionId: 'col-1',
          name: 'Files',
          isRoot: true,
          accessScope: 'full',
          includeAttachments: true,
          startedAt: '2026-06-01T09:51:00.000Z',
          finishedAt: '2026-06-01T09:58:00.000Z',
          normalizedSchema: {
            formatVersion: ARCHIVE_FORMAT_VERSION,
            archiveCollectionId: 'c001',
            sourceSystem: 'generic',
            sourceSystemId: 'example',
            sourceCollectionId: 'col-1',
            namespace: null,
            name: 'Files',
            revision: '1',
            fields: [
              { code: 'title', label: 'Title', type: 'text' },
              { code: 'files', label: 'Files', type: 'file' },
            ],
          },
          records: [
            {
              recordId: '1',
              fields: {
                title: 'duplicate sourceFileId reversed attachmentId',
                files: [
                  {
                    attachmentId: 'att000002',
                    sourceFileId: 'dup-file-id',
                    name: 'first-in-field.txt',
                    mimeType: 'text/plain',
                    sizeBytes: payloadSecond.byteLength,
                  },
                  {
                    attachmentId: 'att000001',
                    sourceFileId: 'dup-file-id',
                    name: 'second-in-field.txt',
                    mimeType: 'text/plain',
                    sizeBytes: payloadFirst.byteLength,
                  },
                ] as CanonicalFileRef[],
              },
            },
          ],
          downloadAttachment: async (ref) => {
            if (ref.preassignedAttachmentId === 'att000002') return payloadSecond;
            if (ref.preassignedAttachmentId === 'att000001') return payloadFirst;
            throw new Error(`Unexpected attachment ref: ${ref.preassignedAttachmentId}`);
          },
        },
      ],
      relations: [],
    });

    const sourceZip = await ZipArchiveSource.fromBytes(built.zipBytes, 'orig.herita.zip');
    const beforeOpened = await openArchive(sourceZip);
    const beforeShaById = new Map<string, string>();
    try {
      for (const att of beforeOpened.getCollection('c001')!.reader.listAttachments()) {
        const readRes = await beforeOpened.readAttachment('c001', att);
        expect(readRes.verified).toBe(true);
        beforeShaById.set(att.attachmentId, readRes.actualSha256);
      }
    } finally {
      await beforeOpened.closeAsync({ keepSourceOpen: true });
    }
    expect(beforeShaById.get('att000002')).toBe(shaSecond);
    expect(beforeShaById.get('att000001')).toBe(shaFirst);

    const migratedAt = '2026-12-11T15:00:00.000Z';
    const migrated = await migrateArchive(sourceZip, { migratedAt });

    const migratedSource = await ZipArchiveSource.fromBytes(
      migrated.bundle.zipBytes,
      'migrated.herita.zip'
    );
    expect((await verifyArchiveSource(migratedSource)).status).toBe('valid');

    const afterOpened = await openArchive(migratedSource);
    try {
      // 添付IDごとの SHA-256 が移行前後で入れ替わらず一致すること
      const afterAtts = afterOpened.getCollection('c001')!.reader.listAttachments();
      expect(afterAtts).toHaveLength(2);
      for (const att of afterAtts) {
        const readRes = await afterOpened.readAttachment('c001', att);
        expect(readRes.verified).toBe(true);
        expect(readRes.actualSha256).toBe(beforeShaById.get(att.attachmentId));
      }

      // 元の取得期間（全体・コレクションの startedAt / finishedAt）と createdAt が引き継がれ、移行日時は migratedAt に記録されること
      expect(afterOpened.manifest.createdAt).toBe('2026-06-01T10:00:00.000Z');
      expect(afterOpened.manifest.startedAt).toBe('2026-06-01T09:50:00.000Z');
      expect(afterOpened.manifest.finishedAt).toBe('2026-06-01T09:59:30.000Z');
      expect(afterOpened.manifest.collections[0]!.startedAt).toBe('2026-06-01T09:51:00.000Z');
      expect(afterOpened.manifest.collections[0]!.finishedAt).toBe('2026-06-01T09:58:00.000Z');
      const migratedFrom = afterOpened.manifest.source.sourceMeta?.migratedFrom as
        | { migratedAt?: string }
        | undefined;
      expect(migratedFrom?.migratedAt).toBe(migratedAt);
    } finally {
      await afterOpened.closeAsync();
    }

    // attachmentId 省略参照と attachmentId 付き参照が同一 sourceFileId で混在しても先取り・欠損しないこと
    const mixedEntries = Object.fromEntries(built.entries.entries());
    const mixedSqlite = await buildRecordsSqlite({
      archiveCollectionId: 'c001',
      sourceCollectionId: 'col-1',
      collectionName: 'Files',
      createdAt: '2026-06-01T09:51:00.000Z',
      schemaFields: [
        { code: 'title', label: 'Title', type: 'text' },
        { code: 'files', label: 'Files', type: 'file' },
      ],
      records: [
        {
          recordId: '1',
          fields: {
            title: 'mixed attachmentId presence',
            files: [
              // 先頭は attachmentId 省略（実体は att000002）、後続は attachmentId 明示（att000001）
              {
                sourceFileId: 'dup-file-id',
                name: 'first-in-field.txt',
                mimeType: 'text/plain',
                sizeBytes: payloadSecond.byteLength,
              },
              {
                attachmentId: 'att000001',
                sourceFileId: 'dup-file-id',
                name: 'second-in-field.txt',
                mimeType: 'text/plain',
                sizeBytes: payloadFirst.byteLength,
              },
            ] as CanonicalFileRef[],
          },
        },
      ],
      attachments: [
        {
          attachmentId: 'att000001',
          recordId: '1',
          ownerKind: 'field',
          ownerId: null,
          fieldCode: 'files',
          subtableCode: null,
          rowId: null,
          sourceFileId: 'dup-file-id',
          externalUrl: null,
          originalName: 'second-in-field.txt',
          mimeType: 'text/plain',
          archivePath: 'collections/c001/attachments/att000001_second-in-field.txt',
          sizeBytes: payloadFirst.byteLength,
          sha256: shaFirst,
          status: 'saved',
          errorMessage: null,
        },
        {
          attachmentId: 'att000002',
          recordId: '1',
          ownerKind: 'field',
          ownerId: null,
          fieldCode: 'files',
          subtableCode: null,
          rowId: null,
          sourceFileId: 'dup-file-id',
          externalUrl: null,
          originalName: 'first-in-field.txt',
          mimeType: 'text/plain',
          archivePath: 'collections/c001/attachments/att000002_first-in-field.txt',
          sizeBytes: payloadSecond.byteLength,
          sha256: shaSecond,
          status: 'saved',
          errorMessage: null,
        },
      ],
    });
    mixedEntries['collections/c001/records.sqlite'] = mixedSqlite.bytes;
    const mixedChecksums = JSON.parse(
      new TextDecoder().decode(mixedEntries['checksums.json']!)
    ) as {
      formatVersion: string;
      algorithm: 'sha256';
      entries: Record<string, { sha256: string; bytes: number }>;
    };
    mixedChecksums.entries['collections/c001/records.sqlite'] = {
      sha256: await sha256Hex(mixedSqlite.bytes),
      bytes: mixedSqlite.bytes.byteLength,
    };
    mixedEntries['checksums.json'] = encodeJson(mixedChecksums);

    const mixedSource = new MemoryArchiveSource(mixedEntries, 'mixed-att-id');
    expect((await verifyArchiveSource(mixedSource)).status).toBe('valid');
    const mixedMigrated = await migrateArchive(mixedSource, { migratedAt });
    const mixedAfterSource = await ZipArchiveSource.fromBytes(
      mixedMigrated.bundle.zipBytes,
      'mixed-migrated.herita.zip'
    );
    expect((await verifyArchiveSource(mixedAfterSource)).status).toBe('valid');
    const mixedAfter = await openArchive(mixedAfterSource);
    try {
      const col = mixedAfter.getCollection('c001')!;
      expect(col.manifest.attachmentSavedCount).toBe(2);
      expect(col.manifest.attachmentFailedCount).toBe(0);
      const atts = col.reader.listAttachments();
      const byName = new Map(atts.map((a) => [a.originalName, a]));
      expect(byName.get('first-in-field.txt')?.sha256).toBe(shaSecond);
      expect(byName.get('second-in-field.txt')?.sha256).toBe(shaFirst);
      expect(byName.get('second-in-field.txt')?.attachmentId).toBe('att000001');
    } finally {
      await mixedAfter.closeAsync();
    }
  });

  it('detects missing required archive files even when also omitted from checksums.json', async () => {
    const built = await buildArchiveBundle({
      archiveId: 'herita-required-files-test',
      generator: { name: 'test', version: '1.1.0' },
      createdAt: '2026-06-01T10:00:00.000Z',
      source: {
        system: 'generic',
        sourceSystemId: 'example',
        origin: 'https://example.invalid',
        namespace: null,
        executedBy: { id: 'u1', name: 'Tester' },
      },
      rootArchiveCollectionId: 'c001',
      collections: [
        {
          archiveCollectionId: 'c001',
          sourceCollectionId: 'col-1',
          name: 'Main',
          isRoot: true,
          accessScope: 'full',
          includeAttachments: false,
          normalizedSchema: {
            formatVersion: ARCHIVE_FORMAT_VERSION,
            archiveCollectionId: 'c001',
            sourceSystem: 'generic',
            sourceSystemId: 'example',
            sourceCollectionId: 'col-1',
            namespace: null,
            name: 'Main',
            revision: '1',
            fields: [{ code: 'title', label: 'Title', type: 'text' }],
          },
          layout: {
            formatVersion: ARCHIVE_FORMAT_VERSION,
            archiveCollectionId: 'c001',
            sections: [{ kind: 'row', fieldCodes: ['title'] }],
          },
          records: [{ recordId: '1', fields: { title: 'ok' } }],
        },
      ],
      relations: [],
    });

    const removeFromArchiveAndChecksums = (targetPath: string) => {
      const entries = Object.fromEntries(built.entries.entries());
      const checksums = JSON.parse(new TextDecoder().decode(entries['checksums.json']!)) as {
        formatVersion: string;
        algorithm: 'sha256';
        entries: Record<string, { sha256: string; bytes: number }>;
      };
      delete entries[targetPath];
      delete checksums.entries[targetPath];
      entries['checksums.json'] = encodeJson(checksums);
      return new MemoryArchiveSource(entries, `missing-${targetPath}`);
    };

    for (const reqPath of [
      'manifest.json',
      'relations.json',
      'collections/c001/schema.json',
      'collections/c001/records.sqlite',
      'collections/c001/layout.json',
    ]) {
      const report = await verifyArchiveSource(removeFromArchiveAndChecksums(reqPath));
      expect(report.status).toBe('tampered');
      expect(report.mismatches).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: reqPath, reason: 'missing_file' })])
      );
    }

    // 必須ファイルが実在しても checksums.json から除外されていれば valid にしない
    const unlistedEntries = Object.fromEntries(built.entries.entries());
    const checksums = JSON.parse(new TextDecoder().decode(unlistedEntries['checksums.json']!)) as {
      formatVersion: string;
      algorithm: 'sha256';
      entries: Record<string, { sha256: string; bytes: number }>;
    };
    delete checksums.entries['collections/c001/records.sqlite'];
    unlistedEntries['checksums.json'] = encodeJson(checksums);
    const unlistedReport = await verifyArchiveSource(
      new MemoryArchiveSource(unlistedEntries, 'unlisted-required')
    );
    expect(unlistedReport.status).toBe('incomplete');
    expect(unlistedReport.unlistedPaths).toContain('collections/c001/records.sqlite');

    // openArchive の startupVerification でも manifest 記載の layout.json の同時欠落を tampered として検知すること
    const openedMissingLayout = await openArchive(
      removeFromArchiveAndChecksums('collections/c001/layout.json')
    );
    try {
      expect(openedMissingLayout.startupVerification.status).toBe('tampered');
      expect(openedMissingLayout.startupVerification.mismatches).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: 'collections/c001/layout.json',
            reason: 'missing_file',
          }),
        ])
      );
    } finally {
      await openedMissingLayout.closeAsync();
    }

    // manifest.json が解析不能であっても、他ファイルで既に検出した不一致は破棄せず検証結果に残すこと
    const brokenManifestEntries = Object.fromEntries(built.entries.entries());
    const brokenManifestBytes = encodeUtf8('{broken-manifest-json');
    brokenManifestEntries['manifest.json'] = brokenManifestBytes;
    brokenManifestEntries['README.md'] = encodeUtf8('tampered-readme');
    const brokenChecksums = JSON.parse(
      new TextDecoder().decode(brokenManifestEntries['checksums.json']!)
    ) as {
      formatVersion: string;
      algorithm: 'sha256';
      entries: Record<string, { sha256: string; bytes: number }>;
    };
    brokenChecksums.entries['manifest.json'] = {
      sha256: await sha256Hex(brokenManifestBytes),
      bytes: brokenManifestBytes.byteLength,
    };
    brokenManifestEntries['checksums.json'] = encodeJson(brokenChecksums);
    const brokenReport = await verifyArchiveSource(
      new MemoryArchiveSource(brokenManifestEntries, 'broken-manifest-with-mismatch')
    );
    expect(brokenReport.status).toBe('tampered');
    expect(brokenReport.mismatches).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'README.md' })])
    );

    // kintone 条件式解析で 53bit 超・丸め発生・オーバーフロー数値リテラルの精度を保持すること
    expect(parseKintoneFilterToRelationFilter('amount = 0.10000000000000001').filter).toEqual({
      op: 'eq',
      fieldCode: 'amount',
      value: '0.10000000000000001',
    });
    expect(parseKintoneFilterToRelationFilter('code = 9007199254740993').filter).toEqual({
      op: 'eq',
      fieldCode: 'code',
      value: '9007199254740993',
    });
    const hugeDecimal = `1${'0'.repeat(309)}`;
    expect(parseKintoneFilterToRelationFilter(`huge = ${hugeDecimal}`).filter).toEqual({
      op: 'eq',
      fieldCode: 'huge',
      value: hugeDecimal,
    });
    expect(parseKintoneFilterToRelationFilter('amount >= 100').filter).toEqual({
      op: 'gte',
      fieldCode: 'amount',
      value: 100,
    });

    // 呼び出し時点で既に abort 済みの signal を渡した場合も即座に AbortError となること
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      verifyArchiveSource(
        new MemoryArchiveSource(Object.fromEntries(built.entries.entries()), 'pre-aborted'),
        { signal: preAborted.signal }
      )
    ).rejects.toMatchObject({ name: 'AbortError' });

    // verifyAllEntries が検証途中で abort された場合、結果を返さず AbortError で中断すること
    const opened = await openArchive(
      new MemoryArchiveSource(Object.fromEntries(built.entries.entries()), 'abort-test')
    );
    try {
      await expect(opened.verifyAllEntries({ signal: preAborted.signal })).rejects.toMatchObject({
        name: 'AbortError',
      });
      const controller = new AbortController();
      await expect(
        opened.verifyAllEntries({
          signal: controller.signal,
          onProgress: () => {
            controller.abort();
          },
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      await opened.closeAsync();
    }
  });

  it('hardens verification, optional JSON warnings, SQLite VIEW DoS, CSV formulas, NFKC search, and builder validation', async () => {
    const built = await buildArchiveBundle({
      archiveId: 'herita-review-hardening',
      generator: { name: 'test', version: '1.1.0' },
      createdAt: '2026-06-01T10:00:00.000Z',
      source: {
        system: 'generic',
        sourceSystemId: 'example',
        origin: 'https://example.invalid',
        namespace: null,
        executedBy: { id: 'u1', name: 'Tester' },
      },
      rootArchiveCollectionId: 'c001',
      collections: [
        {
          archiveCollectionId: 'c001',
          sourceCollectionId: 'col1',
          name: 'テスト|コレクション',
          isRoot: true,
          accessScope: 'full',
          includeAttachments: false,
          normalizedSchema: {
            formatVersion: ARCHIVE_FORMAT_VERSION,
            archiveCollectionId: 'c001',
            sourceSystem: 'generic',
            sourceSystemId: 'example',
            sourceCollectionId: 'col1',
            namespace: null,
            name: 'テスト|コレクション',
            revision: '1',
            fields: [
              { code: 'id_col', label: 'ID', type: 'record_id' },
              { code: 'title', label: '=件名', type: 'text' },
              { code: 'owner', label: '担当者', type: 'user' },
            ],
          },
          sourceSchema: { ok: true },
          layout: {
            formatVersion: ARCHIVE_FORMAT_VERSION,
            archiveCollectionId: 'c001',
            sections: [{ kind: 'row', fieldCodes: ['title'] }],
          },
          records: [
            {
              recordId: '1',
              fields: {
                id_col: null,
                title: '=SUM(A1:A2) ＡＢＣ カ\u3099',
                owner: [{ id: 'u-fallback', name: '' }],
              },
            },
          ],
        },
      ],
      relations: [],
    });

    // 既定 timezone が UTC に固定され、README のテーブルで | がエスケープされること
    expect(built.manifest.timezone).toBe('UTC');
    expect(new TextDecoder().decode(built.entries.get('README.md')!)).toContain(
      'テスト\\|コレクション'
    );

    // 1. Object.hasOwn: ルートに "constructor" を置いても未登録ファイルとして検出されること
    const protoEntries: Record<string, Uint8Array> = Object.fromEntries(built.entries.entries());
    Object.defineProperty(protoEntries, 'constructor', {
      value: encodeUtf8('evil'),
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const protoReport = await verifyArchiveSource(
      new MemoryArchiveSource(protoEntries, 'proto-test')
    );
    expect(protoReport.status).toBe('incomplete');
    expect(protoReport.unlistedPaths).toContain('constructor');

    // 2. unreadable エントリで verifyArchiveSource / verifyAllEntries が例外停止せず reason:'unreadable' で継続すること
    const baseMem = new MemoryArchiveSource(
      Object.fromEntries(built.entries.entries()),
      'unreadable-test'
    );
    const failingSource: ArchiveSource = {
      kind: baseMem.kind,
      label: baseMem.label,
      listPaths: () => baseMem.listPaths(),
      hasEntry: (p) => baseMem.hasEntry(p),
      getEntryInfo: (p) => baseMem.getEntryInfo(p),
      readBytes: async (p) => {
        if (p === 'README.md') {
          throw new Error('simulated 512 MiB limit exceeded');
        }
        return baseMem.readBytes(p);
      },
    };
    const unreadableReport = await verifyArchiveSource(failingSource);
    expect(unreadableReport.status).toBe('tampered');
    expect(unreadableReport.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'README.md',
          reason: 'unreadable',
          errorMessage: expect.stringContaining('512 MiB'),
        }),
      ])
    );
    expect(unreadableReport.verifiedCount).toBeGreaterThan(0);

    // 3. 壊れた layout.json / source-schema.json は warnings に記録され、migrateArchive は既定で拒否すること
    const brokenOptEntries = Object.fromEntries(built.entries.entries());
    const badLayoutBytes = encodeUtf8('{invalid-layout-json');
    brokenOptEntries['collections/c001/layout.json'] = badLayoutBytes;
    const csObj = JSON.parse(new TextDecoder().decode(brokenOptEntries['checksums.json']!)) as {
      formatVersion: string;
      algorithm: 'SHA-256';
      entries: Record<string, { sha256: string; bytes: number }>;
    };
    csObj.entries['collections/c001/layout.json'] = {
      sha256: await sha256Hex(badLayoutBytes),
      bytes: badLayoutBytes.byteLength,
    };
    brokenOptEntries['checksums.json'] = encodeJson(csObj);
    const brokenOptSource = new MemoryArchiveSource(brokenOptEntries, 'broken-opt');
    const openedBrokenOpt = await openArchive(brokenOptSource);
    try {
      expect(openedBrokenOpt.warnings.some((w) => w.includes('layout.json'))).toBe(true);
    } finally {
      await openedBrokenOpt.closeAsync();
    }
    await expect(migrateArchive(brokenOptSource)).rejects.toThrow(ArchiveLoadError);
    const forcedMigrate = await migrateArchive(brokenOptSource, { allowTampered: true });
    expect(
      forcedMigrate.bundle.manifest.collections[0]?.warnings.some((w) => w.includes('layout.json'))
    ).toBe(true);

    // 4. NFKC 全文検索（全角→半角、NFD→NFC、1-2文字 LIKE）および CSV 数式無害化・null/空名フォールバック
    const opened = await openArchive(
      new MemoryArchiveSource(Object.fromEntries(built.entries.entries()), 'nfkc-csv')
    );
    try {
      const col = opened.getCollection('c001')!;
      expect(col.reader.queryRecords({ search: 'abc' }).total).toBe(1);
      expect(col.reader.queryRecords({ search: 'ab' }).total).toBe(1);
      expect(col.reader.queryRecords({ search: 'ガ' }).total).toBe(1);
      expect(col.reader.queryRecords({ search: 'ＡＢＣ' }).total).toBe(1);

      const recs = col.reader.queryAllMatchingRecords();
      const safeCsv = exportRecordsToCsv(recs, col.schema.fields, { includeBom: false });
      expect(safeCsv).toContain("'=件名 (title)");
      expect(safeCsv).toContain("'=SUM(A1:A2)");
      expect(safeCsv).toContain(',1,'); // record_id null -> '1' (not "null")
      expect(safeCsv).toContain(',u-fallback'); // empty user name -> id fallback

      const rawCsv = exportRecordsToCsv(recs, col.schema.fields, {
        includeBom: false,
        sanitizeFormulas: false,
      });
      expect(rawCsv).toContain('=件名 (title)');
      expect(rawCsv).not.toContain("'=SUM(A1:A2)");
    } finally {
      await opened.closeAsync();
    }

    // 5. 信頼できない records.sqlite（records を再帰 CTE VIEW にした DB）を拒否すること
    const sqlite3 = await loadSqlite3();
    const evilDb = new sqlite3.oo1.DB(':memory:', 'c');
    let evilBytes: Uint8Array;
    try {
      evilDb.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE field_values (id INTEGER PRIMARY KEY, record_id TEXT, field_code TEXT, subtable_code TEXT, row_id TEXT, value_type TEXT, text_value TEXT, num_value REAL, date_value TEXT, raw_value_json TEXT);
        CREATE TABLE attachments (attachment_id TEXT PRIMARY KEY, record_id TEXT, owner_kind TEXT, owner_id TEXT, field_code TEXT, subtable_code TEXT, row_id TEXT, source_file_id TEXT, original_name TEXT, archive_path TEXT, mime_type TEXT, size_bytes INTEGER, sha256 TEXT, status TEXT, error_message TEXT, external_url TEXT);
        CREATE TABLE record_comments (record_id TEXT, comment_id TEXT);
        CREATE TABLE record_history (record_id TEXT, event_id TEXT);
        CREATE VIEW records AS WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < 1000000) SELECT CAST(x AS TEXT) AS record_id, '{}' AS fields_json, NULL AS body_format, NULL AS body FROM cnt;
      `);
      evilBytes = sqlite3.capi.sqlite3_js_db_export(evilDb);
    } finally {
      evilDb.close();
    }
    await expect(CollectionSqliteReader.open(evilBytes)).rejects.toThrow(MalformedSqliteError);

    // 6. ビルダーの入力検証（空 recordId・重複 recordId・NaN）が ArchiveWriteError に統一されていること
    const baseParams = {
      archiveId: 'herita-invalid-input',
      generator: { name: 'test', version: '1.1.0' },
      source: {
        system: 'generic',
        sourceSystemId: 'example',
        origin: 'https://example.invalid',
        namespace: null,
        executedBy: { id: 'u1', name: 'Tester' },
      },
      relations: [],
    };
    const makeCol = (records: Array<{ recordId: string; fields: Record<string, unknown> }>) => [
      {
        archiveCollectionId: 'c001',
        sourceCollectionId: 'col1',
        name: 'Col',
        accessScope: 'full' as const,
        includeAttachments: false,
        normalizedSchema: {
          formatVersion: ARCHIVE_FORMAT_VERSION,
          archiveCollectionId: 'c001',
          sourceSystem: 'generic',
          sourceSystemId: 'example',
          sourceCollectionId: 'col1',
          namespace: null,
          name: 'Col',
          revision: '1',
          fields: [{ code: 'n', label: 'N', type: 'number' as const }],
        },
        records: records as ArchiveCollectionBuildInput['records'],
      },
    ];
    await expect(
      buildArchiveBundle({ ...baseParams, collections: makeCol([{ recordId: '  ', fields: {} }]) })
    ).rejects.toThrow(ArchiveWriteError);
    await expect(
      buildArchiveBundle({
        ...baseParams,
        collections: makeCol([
          { recordId: '1', fields: {} },
          { recordId: '1', fields: {} },
        ]),
      })
    ).rejects.toThrow(ArchiveWriteError);
    await expect(
      buildArchiveBundle({
        ...baseParams,
        collections: makeCol([{ recordId: '1', fields: { n: Number.NaN } }]),
      })
    ).rejects.toThrow(ArchiveWriteError);

    // 重複 archiveCollectionId も ArchiveWriteError で拒否される
    await expect(
      buildArchiveBundle({
        ...baseParams,
        collections: [
          ...makeCol([{ recordId: '1', fields: { n: 1 } }]),
          ...makeCol([{ recordId: '2', fields: { n: 2 } }]),
        ],
      })
    ).rejects.toThrow(ArchiveWriteError);
  });

  it('covers legacy non-NFKC FTS compat, all CSV formula prefixes, numeric NULL rejection, progress tick abort, and DOS date >2107 clamp', async () => {
    // 1. 全 CSV 数式プレフィックス（=, +, -, @, \t, \r, \n=, \u3000=）を既定で無害化すること
    const csvRec: StoredRecord = {
      recordId: '1',
      revision: '1',
      createdAt: null,
      updatedAt: null,
      creatorId: null,
      creatorName: null,
      modifierId: null,
      modifierName: null,
      fieldsJson: '{}',
      fields: {
        f_eq: '=1+1',
        f_plus: '+1+1',
        f_minus: '-1+1',
        f_at: '@SUM(A1)',
        f_tab: '\tcmd',
        f_cr: '\rcmd',
        f_lf_eq: '\n=1+1',
        f_fw_eq: '\u3000=1+1',
      },
      body: null,
      sourceRawJson: null,
      sourceRaw: undefined,
    };
    const csvFields = Object.keys(csvRec.fields).map((code) => ({
      code,
      label: code,
      type: 'text' as const,
    }));
    const sanitizedCsv = exportRecordsToCsv([csvRec], csvFields, { includeBom: false });
    expect(sanitizedCsv).toContain("'=1+1");
    expect(sanitizedCsv).toContain("'+1+1");
    expect(sanitizedCsv).toContain("'-1+1");
    expect(sanitizedCsv).toContain("'@SUM(A1)");
    expect(sanitizedCsv).toContain("'\tcmd");
    expect(sanitizedCsv).toContain("'\rcmd");
    expect(sanitizedCsv).toContain("'\n=1+1");
    expect(sanitizedCsv).toContain("'\u3000=1+1");

    // 2. 旧非NFKC records_fts 検索互換（全角・㈱・カ\u3099ラ）および num_value IS NULL の非数値接頭辞誤一致防止
    const sqlite3 = await loadSqlite3();
    const legacyDb = new sqlite3.oo1.DB(':memory:', 'c');
    let legacyBytes: Uint8Array;
    try {
      legacyDb.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE records (
          record_id TEXT PRIMARY KEY, revision TEXT, created_at TEXT, updated_at TEXT,
          creator_id TEXT, creator_name TEXT, modifier_id TEXT, modifier_name TEXT,
          fields_json TEXT NOT NULL, source_raw_json TEXT, body_format TEXT, body TEXT
        );
        CREATE TABLE field_values (
          id INTEGER PRIMARY KEY AUTOINCREMENT, record_id TEXT NOT NULL, field_code TEXT NOT NULL,
          subtable_code TEXT, row_id TEXT, value_type TEXT NOT NULL,
          text_value TEXT, num_value REAL, date_value TEXT, raw_value_json TEXT
        );
        CREATE TABLE attachments (
          attachment_id TEXT PRIMARY KEY, record_id TEXT NOT NULL, owner_kind TEXT NOT NULL,
          owner_id TEXT, field_code TEXT, subtable_code TEXT, row_id TEXT, source_file_id TEXT,
          original_name TEXT NOT NULL, archive_path TEXT, mime_type TEXT, size_bytes INTEGER,
          sha256 TEXT, status TEXT NOT NULL, error_message TEXT, external_url TEXT
        );
        CREATE TABLE record_comments (record_id TEXT, comment_id TEXT);
        CREATE TABLE record_history (record_id TEXT, event_id TEXT);
        CREATE VIRTUAL TABLE records_fts USING fts5(record_id UNINDEXED, search_text, tokenize = 'trigram');
        INSERT INTO records (record_id, fields_json) VALUES ('1', '{"title":"ＡＢＣ㈱ カ\u3099ラ"}');
        INSERT INTO records_fts (record_id, search_text) VALUES ('1', 'ＡＢＣ㈱ カ\u3099ラ');
        INSERT INTO field_values (record_id, field_code, value_type, text_value, num_value)
        VALUES
          ('1', 'ref_no', 'reference', '123abc', NULL),
          ('2', 'ref_no', 'reference', '-foo', NULL),
          ('3', 'ref_no', 'reference', '123.00', NULL);
      `);
      legacyBytes = sqlite3.capi.sqlite3_js_db_export(legacyDb);
    } finally {
      legacyDb.close();
    }

    const legacyReader = await CollectionSqliteReader.open(legacyBytes);
    try {
      expect(legacyReader.queryRecords({ search: 'ＡＢＣ' }).total).toBe(1);
      expect(legacyReader.queryRecords({ search: '㈱' }).total).toBe(1);
      expect(legacyReader.queryRecords({ search: 'カ\u3099ラ' }).total).toBe(1);
      // num_value IS NULL でも '123abc' や '-foo' を数値 123 / 0 と誤一致させないこと
      expect(legacyReader.findRecordIdsByFieldValue('ref_no', 123, { numeric: true })).toEqual([
        '3',
      ]);
      expect(legacyReader.findRecordIdsByFieldValue('ref_no', 0, { numeric: true })).toEqual([]);
    } finally {
      legacyReader.close();
    }

    // 3. maxProgressTicks によるクエリ打ち切り（Workers のように時刻が進まない環境でも中断できること）
    const manyRecords = Array.from({ length: 1_500 }, (_, i) => ({
      recordId: String(i + 1),
      fields: { title: `record-${i + 1}-payload` },
    }));
    const heavyBuilt = await buildArchiveBundle({
      archiveId: 'herita-progress-limit',
      createdAt: '2150-05-01T00:00:00.000Z',
      generator: { name: 'test', version: '1.1.0' },
      source: {
        system: 'generic',
        sourceSystemId: 'example',
        origin: 'https://example.invalid',
        namespace: null,
        executedBy: { id: 'u1', name: 'Tester' },
      },
      collections: [
        {
          archiveCollectionId: 'c001',
          sourceCollectionId: 'col1',
          name: 'Heavy',
          accessScope: 'full',
          includeAttachments: false,
          normalizedSchema: {
            formatVersion: ARCHIVE_FORMAT_VERSION,
            archiveCollectionId: 'c001',
            sourceSystem: 'generic',
            sourceSystemId: 'example',
            sourceCollectionId: 'col1',
            namespace: null,
            name: 'Heavy',
            revision: '1',
            fields: [{ code: 'title', label: 'Title', type: 'text' }],
          },
          records: manyRecords,
        },
      ],
      relations: [],
    });
    // 2107年超の createdAt でも ZIP DOS 日付がオーバーフローせず正常に再読込できること
    const clampedZip = await ZipArchiveSource.fromBytes(heavyBuilt.zipBytes, 'clamped-2150.zip');
    expect(clampedZip.hasEntry('manifest.json')).toBe(true);

    // 極めて小さい maxProgressTicks で高コストクエリが SQLITE_INTERRUPT で中断されること
    const strictReader = await CollectionSqliteReader.open(
      heavyBuilt.entries.get('collections/c001/records.sqlite')!,
      { maxProgressTicks: 1 }
    );
    try {
      expect(() =>
        strictReader.queryRecords({
          search: 'pa',
          sort: { fieldCode: 'title', fieldType: 'text', direction: 'desc' },
        })
      ).toThrow(/interrupted/i);
    } finally {
      strictReader.close();
    }
  });
});
