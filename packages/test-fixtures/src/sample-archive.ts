import { type BuiltArchiveBundle, buildArchiveBundle, encodeUtf8 } from '@herita/archive-core';
import { ARCHIVE_FORMAT_VERSION } from '@herita/archive-format';

/**
 * 16x16 PNG（外部通信なしのインラインプレビュー検証用・有効な最小PNG）
 */
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAIklEQVR4nGNg+M/wnwEPYGRgYGD4jwX/x4rJNgY1AwYDAAC5oQP5N0rNTwAAAABJRU5ErkJggg==';

const decodeBase64 = (b64: string): Uint8Array => {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
};

/**
 * 最小構成の有効な PDF バイト列（スクリプトなし・オフライン安全プレビュー検証用）
 */
const buildMinimalPdfBytes = (): Uint8Array => {
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    '4 0 obj\n<< /Length 73 >>\nstream\nBT /F1 14 Tf 36 140 Td (Herita Sample Archive PDF Preview) Tj 0 -24 Td (Offline & Safe) Tj ET\nendstream\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += obj;
  }
  const xrefPos = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (const off of offsets) {
    pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return encodeUtf8(pdf);
};

/**
 * ビューアーの「サンプルアーカイブで試す」および受入テスト兼用の 3 コレクション連携デモアーカイブを生成する。
 * - 3コレクション連携（案件管理 ↔ 顧客マスタ、見積管理 → 案件管理 / 顧客マスタ）
 * - 循環参照（案件管理 ↔ 顧客マスタ）、共通マスタ重複参照、未収録・権限不足コレクション
 * - ルックアップのコピー済み値と現在マスタ値の差分保持、一致・不存在・複数一致
 * - 汎用外部キー参照（reference）、関連レコード一覧の静的フィルター一致・0件・動的条件（TODAY()）による評価不能
 * - サブテーブル、boolean、画像/テキスト/PDF/HTML添付、XSS・外部画像を含む rich_text の無害化確認
 */
export const buildSampleDemoArchive = async (): Promise<BuiltArchiveBundle> => {
  const sampleAttachments = new Map<string, Uint8Array>([
    ['demo-png-1', decodeBase64(SAMPLE_PNG_BASE64)],
    [
      'demo-txt-1',
      encodeUtf8(
        '案件メモ: 2025年度 基幹システム刷新\n・旧業務システム廃止に伴いアーカイブ作成\n・顧客社名は契約時点の「株式会社アカツキ商事」のまま保持\n'
      ),
    ],
    ['demo-pdf-1', buildMinimalPdfBytes()],
    [
      'demo-html-1',
      encodeUtf8(
        '<!doctype html><html><body><script>window.__HERITA_XSS__=1;</script><p>危険なHTML添付テスト（実行されずダウンロード専用であること）</p></body></html>'
      ),
    ],
    ['demo-sub-txt', encodeUtf8('サブテーブル添付: 検収チェックリスト完了済み\n')],
    [
      'demo-record-txt',
      encodeUtf8('レコード添付: 旧システム移行時の議事録（フィールド外の添付）\n'),
    ],
    ['demo-comment-txt', encodeUtf8('コメント添付: 検収書スキャンの控え\n')],
  ]);

  return buildArchiveBundle({
    archiveId: 'herita-demo-2026-01',
    createdAt: '2026-12-08T09:00:00.000Z',
    timezone: 'Asia/Tokyo',
    generator: { name: 'herita-sample-generator', version: '1.1.0' },
    source: {
      system: 'kintone',
      sourceSystemId: 'sample.cybozu.com',
      origin: 'https://sample.cybozu.com',
      namespace: null,
      executedBy: { id: 'sato', code: 'sato', name: '佐藤 花子' },
    },
    rootArchiveCollectionId: 'c001',
    excludedCollections: [
      {
        sourceCollectionId: '204',
        namespace: null,
        name: '請求台帳（未収録サンプル）',
        reason: 'not_selected',
        referencedBy: [
          {
            sourceCollectionId: '101',
            relationType: 'relatedRecords',
            fieldCode: 'external_invoices',
          },
        ],
      },
      {
        sourceCollectionId: '205',
        namespace: null,
        name: null,
        reason: 'inaccessible',
        referencedBy: [
          {
            sourceCollectionId: '101',
            relationType: 'lookup',
            fieldCode: 'secret_partner_code',
          },
        ],
      },
    ],
    relations: [
      {
        id: 'r001',
        type: 'lookup',
        cardinality: 'one',
        source: { archiveCollectionId: 'c001', fieldCode: 'customer_code' },
        targets: [
          {
            sourceSystemId: 'sample.cybozu.com',
            sourceCollectionId: '102',
            archiveCollectionId: 'c002',
            status: 'included',
            key: { kind: 'field', fieldCode: 'code' },
          },
        ],
        fieldMappings: [{ sourceFieldCode: 'customer_name', targetFieldCode: 'company_name' }],
      },
      {
        id: 'r002',
        type: 'lookup',
        cardinality: 'one',
        source: { archiveCollectionId: 'c001', fieldCode: 'secret_partner_code' },
        targets: [
          {
            sourceSystemId: 'sample.cybozu.com',
            sourceCollectionId: '205',
            archiveCollectionId: null,
            status: 'inaccessible',
            key: { kind: 'field', fieldCode: 'code' },
          },
        ],
      },
      {
        id: 'r003',
        type: 'relatedRecords',
        source: { archiveCollectionId: 'c001', fieldCode: 'quotes' },
        targets: [
          {
            sourceSystemId: 'sample.cybozu.com',
            sourceCollectionId: '103',
            archiveCollectionId: 'c003',
            status: 'included',
          },
        ],
        join: [
          {
            sourceKey: { kind: 'field', fieldCode: 'project_code' },
            targetKey: { kind: 'field', fieldCode: 'project_code' },
          },
        ],
        filter: { op: 'neq', fieldCode: 'status', value: 'rejected' },
        sourceFilter: {
          dialect: 'kintone',
          expression: 'status != "却下"',
          evaluable: true,
        },
        sort: [{ fieldCode: 'quote_date', direction: 'desc' }],
        displayFields: ['quote_no', 'quote_date', 'status', 'total_amount'],
      },
      {
        id: 'r004',
        type: 'relatedRecords',
        source: { archiveCollectionId: 'c001', fieldCode: 'recent_quotes_dynamic' },
        targets: [
          {
            sourceSystemId: 'sample.cybozu.com',
            sourceCollectionId: '103',
            archiveCollectionId: 'c003',
            status: 'included',
          },
        ],
        join: [
          {
            sourceKey: { kind: 'field', fieldCode: 'project_code' },
            targetKey: { kind: 'field', fieldCode: 'project_code' },
          },
        ],
        sourceFilter: {
          dialect: 'kintone',
          expression: 'quote_date >= TODAY()',
          evaluable: false,
          unsupportedReason: '動的関数 TODAY() はアーカイブの静的評価に対応していません。',
        },
        sort: [{ fieldCode: 'quote_date', direction: 'desc' }],
        displayFields: ['quote_no', 'quote_date', 'total_amount'],
      },
      {
        id: 'r005',
        type: 'relatedRecords',
        source: { archiveCollectionId: 'c001', fieldCode: 'external_invoices' },
        targets: [
          {
            sourceSystemId: 'sample.cybozu.com',
            sourceCollectionId: '204',
            archiveCollectionId: null,
            status: 'not_included',
          },
        ],
        join: [
          {
            sourceKey: { kind: 'field', fieldCode: 'project_code' },
            targetKey: { kind: 'field', fieldCode: 'project_code' },
          },
        ],
        displayFields: ['invoice_no', 'amount'],
      },
      {
        id: 'r006',
        type: 'action',
        source: { archiveCollectionId: 'c001', fieldCode: '見積書を起票' },
        targets: [
          {
            sourceSystemId: 'sample.cybozu.com',
            sourceCollectionId: '103',
            archiveCollectionId: 'c003',
            status: 'included',
          },
        ],
      },
      // 循環参照: 顧客マスタ(c002) → 案件管理(c001)
      {
        id: 'r007',
        type: 'relatedRecords',
        source: { archiveCollectionId: 'c002', fieldCode: 'related_projects' },
        targets: [
          {
            sourceSystemId: 'sample.cybozu.com',
            sourceCollectionId: '101',
            archiveCollectionId: 'c001',
            status: 'included',
          },
        ],
        join: [
          {
            sourceKey: { kind: 'field', fieldCode: 'code' },
            targetKey: { kind: 'field', fieldCode: 'customer_code' },
          },
        ],
        sort: [{ fieldCode: 'contract_date', direction: 'desc' }],
        displayFields: ['project_code', 'project_name', 'status', 'budget'],
      },
      // 共通マスタ重複参照: 見積管理(c003) → 案件管理(c001) & 顧客マスタ(c002)
      {
        id: 'r008',
        type: 'reference',
        cardinality: 'one',
        source: { archiveCollectionId: 'c003', fieldCode: 'project_code' },
        targets: [
          {
            sourceSystemId: 'sample.cybozu.com',
            sourceCollectionId: '101',
            archiveCollectionId: 'c001',
            status: 'included',
            key: { kind: 'field', fieldCode: 'project_code' },
          },
        ],
      },
      {
        id: 'r009',
        type: 'lookup',
        cardinality: 'one',
        source: { archiveCollectionId: 'c003', fieldCode: 'customer_code' },
        targets: [
          {
            sourceSystemId: 'sample.cybozu.com',
            sourceCollectionId: '102',
            archiveCollectionId: 'c002',
            status: 'included',
            key: { kind: 'field', fieldCode: 'code' },
          },
        ],
      },
      // 多態参照: 見積管理(c003) の「関連先」は案件（主キー照合）または顧客（顧客コード照合）を指す
      {
        id: 'r010',
        type: 'reference',
        cardinality: 'one',
        source: { archiveCollectionId: 'c003', fieldCode: 'related_to' },
        targets: [
          {
            sourceSystemId: 'sample.cybozu.com',
            sourceCollectionId: '101',
            archiveCollectionId: 'c001',
            status: 'included',
            key: { kind: 'record_id' },
          },
          {
            sourceSystemId: 'sample.cybozu.com',
            sourceCollectionId: '102',
            archiveCollectionId: 'c002',
            status: 'included',
            key: { kind: 'field', fieldCode: 'code' },
          },
        ],
      },
    ],
    collections: [
      {
        archiveCollectionId: 'c001',
        sourceCollectionId: '101',
        name: '案件管理',
        isRoot: true,
        accessScope: 'full',
        includeAttachments: true,
        schemaRevision: '12',
        normalizedSchema: {
          formatVersion: ARCHIVE_FORMAT_VERSION,
          archiveCollectionId: 'c001',
          sourceSystem: 'kintone',
          sourceCollectionId: '101',
          namespace: null,
          name: '案件管理',
          description: '廃止予定の過年度案件アーカイブ（サンプル）',
          revision: '12',
          titleFieldCode: 'project_name',
          displayKeyFieldCode: 'project_code',
          fields: [
            {
              code: 'project_code',
              label: '案件コード',
              type: 'text',
              sourceType: 'SINGLE_LINE_TEXT',
              unique: true,
            },
            {
              code: 'project_name',
              label: '案件名',
              type: 'text',
              sourceType: 'SINGLE_LINE_TEXT',
              required: true,
            },
            {
              code: 'customer_code',
              label: '顧客コード',
              type: 'reference',
              sourceType: 'SINGLE_LINE_TEXT',
            },
            {
              code: 'customer_name',
              label: '顧客名（契約時コピー）',
              type: 'text',
              sourceType: 'SINGLE_LINE_TEXT',
            },
            {
              code: 'secret_partner_code',
              label: '機密パートナーコード',
              type: 'reference',
              sourceType: 'SINGLE_LINE_TEXT',
            },
            {
              code: 'status',
              label: 'ステータス',
              type: 'single_select',
              sourceType: 'DROP_DOWN',
              options: [
                { value: 'negotiating', label: '商談中', index: 0 },
                { value: 'won', label: '受注', index: 1 },
                { value: 'accepted', label: '検収済', index: 2 },
                { value: 'lost', label: '失注', index: 3 },
              ],
            },
            { code: 'is_priority', label: '重要案件', type: 'boolean' },
            { code: 'budget', label: '受注金額（円）', type: 'number', sourceType: 'NUMBER' },
            {
              code: 'contact_email',
              label: '先方窓口メール',
              type: 'email',
              sourceType: 'LINK',
            },
            {
              code: 'progress',
              label: '進捗率',
              type: 'percent',
              sourceType: 'CALC',
              computed: true,
            },
            { code: 'contract_date', label: '契約日', type: 'date', sourceType: 'DATE' },
            {
              code: 'tags',
              label: 'カテゴリ',
              type: 'multi_select',
              sourceType: 'CHECK_BOX',
            },
            { code: 'owner', label: '主担当', type: 'user', sourceType: 'USER_SELECT' },
            {
              code: 'notes',
              label: '案件メモ（リッチテキスト）',
              type: 'rich_text',
              sourceType: 'RICH_TEXT',
            },
            { code: 'attachments', label: '関連資料', type: 'file', sourceType: 'FILE' },
            {
              code: 'milestones',
              label: 'マイルストーン明細',
              type: 'subtable',
              sourceType: 'SUBTABLE',
              subtableFields: [
                { code: 'phase', label: '工程', type: 'text' },
                { code: 'due', label: '予定日', type: 'date' },
                { code: 'deliverable', label: '成果物', type: 'file' },
              ],
            },
            {
              code: 'quotes',
              label: '関連見積（却下除外）',
              type: 'related_list',
              sourceType: 'REFERENCE_TABLE',
            },
            {
              code: 'recent_quotes_dynamic',
              label: '本日以降の見積（動的条件・評価不能）',
              type: 'related_list',
              sourceType: 'REFERENCE_TABLE',
            },
            {
              code: 'external_invoices',
              label: '請求台帳（未収録コレクション）',
              type: 'related_list',
              sourceType: 'REFERENCE_TABLE',
            },
          ],
        },
        sourceSchema: { properties: {} },
        views: {
          formatVersion: ARCHIVE_FORMAT_VERSION,
          archiveCollectionId: 'c001',
          views: [
            {
              id: 'default-list',
              name: '案件一覧',
              kind: 'list',
              isDefault: true,
              fields: [
                'project_code',
                'project_name',
                'customer_name',
                'status',
                'budget',
                'contract_date',
              ],
            },
          ],
        },
        layout: {
          formatVersion: ARCHIVE_FORMAT_VERSION,
          archiveCollectionId: 'c001',
          sections: [
            { kind: 'row', fieldCodes: ['project_code', 'project_name', 'status'] },
            {
              kind: 'group',
              code: 'group_customer',
              label: '顧客・契約情報',
              rows: [
                { fieldCodes: ['customer_code', 'customer_name'] },
                { fieldCodes: ['budget', 'contract_date', 'owner'] },
                { fieldCodes: ['contact_email', 'progress'] },
                { fieldCodes: ['tags', 'is_priority', 'secret_partner_code'] },
              ],
            },
            { kind: 'row', fieldCodes: ['notes'] },
            { kind: 'row', fieldCodes: ['attachments'] },
            { kind: 'subtable', fieldCode: 'milestones' },
          ],
        },
        artifacts: {
          appSettings: {
            fileName: 'app-settings.json',
            data: { name: '案件管理', theme: 'WHITE' },
          },
        },
        records: [
          {
            recordId: '1',
            revision: '7',
            createdAt: '2025-04-01T01:00:00Z',
            updatedAt: '2025-10-02T05:30:00Z',
            creator: { id: 'sato', code: 'sato', name: '佐藤 花子' },
            fields: {
              project_code: 'PRJ-2025-001',
              project_name: '基幹システム刷新プロジェクト',
              customer_code: 'C-001',
              // 契約時点の社名（マスタ側では社名変更済み → 差分表示かつ原値保持の確認用）
              customer_name: '株式会社アカツキ商事',
              secret_partner_code: 'P-SECRET-01',
              status: 'accepted',
              is_priority: true,
              budget: '4800000',
              contact_email: 'it-project@akatsuki.example.com',
              progress: 100,
              contract_date: '2025-04-15',
              tags: ['クラウド移行', 'セキュリティ'],
              owner: [{ id: 'sato', code: 'sato', name: '佐藤 花子' }],
              notes:
                '<div><b>重要メモ</b>：旧システムから完全移行済み。<ul><li>データ照合完了</li><li>検収書受領済み</li></ul><script>window.__XSS_TEST__=true;</script><img src="https://tracker.example.invalid/open.png" alt="blocked" /><a href="https://example.com/docs" onclick="alert(1)">参考URL</a></div>',
              attachments: [
                {
                  sourceFileId: 'demo-png-1',
                  name: '構成図サムネイル.png',
                  mimeType: 'image/png',
                  sizeBytes: 110,
                },
                {
                  sourceFileId: 'demo-txt-1',
                  name: '案件メモ.txt',
                  mimeType: 'text/plain',
                  sizeBytes: 170,
                },
                {
                  sourceFileId: 'demo-pdf-1',
                  name: '見積サマリー.pdf',
                  mimeType: 'application/pdf',
                  sizeBytes: 540,
                },
                {
                  sourceFileId: 'demo-html-1',
                  name: 'export_report.html',
                  mimeType: 'text/html',
                  sizeBytes: 160,
                },
              ],
              milestones: [
                {
                  rowId: 'm1',
                  fields: {
                    phase: '要件定義',
                    due: '2025-05-31',
                    deliverable: [],
                  },
                },
                {
                  rowId: 'm2',
                  fields: {
                    phase: '本番切替・検収',
                    due: '2025-09-30',
                    deliverable: [
                      {
                        sourceFileId: 'demo-sub-txt',
                        name: '検収チェックリスト.txt',
                        mimeType: 'text/plain',
                        sizeBytes: 60,
                      },
                    ],
                  },
                },
              ],
            },
            attachments: [
              {
                sourceFileId: 'demo-record-txt',
                name: '移行時議事録.txt',
                mimeType: 'text/plain',
                sizeBytes: 90,
              },
            ],
            comments: [
              {
                commentId: '1',
                author: { id: 'sato', code: 'sato', name: '佐藤 花子' },
                createdAt: '2025-09-30T08:15:00Z',
                body: { format: 'text', content: '本番切替が完了しました。検収書を受領済みです。' },
                attachments: [
                  {
                    sourceFileId: 'demo-comment-txt',
                    name: '検収書控え.txt',
                    mimeType: 'text/plain',
                    sizeBytes: 50,
                  },
                ],
              },
              {
                commentId: '2',
                parentCommentId: '1',
                author: { id: 'suzuki', code: 'suzuki', name: '鈴木 一郎' },
                createdAt: '2025-10-02T05:30:00Z',
                body: { format: 'text', content: '確認しました。アーカイブ対象として登録します。' },
                mentions: [{ id: 'sato', code: 'sato', name: '佐藤 花子' }],
              },
            ],
            history: [
              {
                eventId: 'h1',
                occurredAt: '2025-09-30T08:00:00Z',
                actor: { id: 'sato', code: 'sato', name: '佐藤 花子' },
                kind: 'status_changed',
                summary: 'ステータスを「受注」から「検収済」へ変更',
                changes: [{ fieldCode: 'status', before: 'won', after: 'accepted' }],
              },
            ],
          },
          {
            recordId: '2',
            revision: '3',
            createdAt: '2025-08-01T02:00:00Z',
            updatedAt: '2025-08-21T03:00:00Z',
            fields: {
              project_code: 'PRJ-2025-002',
              project_name: '東京支社 営業データ統合',
              customer_code: 'C-002',
              customer_name: 'ミドリ産業株式会社',
              secret_partner_code: '',
              status: 'won',
              is_priority: false,
              budget: '1850000',
              contact_email: 'sales@midori.example.com',
              progress: 40,
              contract_date: '2025-08-20',
              tags: ['データ分析'],
              owner: [{ id: 'suzuki', code: 'suzuki', name: '鈴木 一郎' }],
              notes: '<p>関連見積が1件、却下見積が1件あります。</p>',
              attachments: [],
              milestones: [],
            },
          },
          {
            recordId: '3',
            revision: '1',
            createdAt: '2024-11-01T01:00:00Z',
            updatedAt: '2024-12-01T01:00:00Z',
            fields: {
              project_code: 'PRJ-2025-003',
              project_name: '廃止顧客の過去保守案件',
              customer_code: 'C-999',
              customer_name: '旧・北辰テクノ（マスタ削除済）',
              secret_partner_code: '',
              status: 'accepted',
              is_priority: false,
              budget: '620000',
              contract_date: '2024-11-10',
              tags: ['保守'],
              owner: [{ id: 'sato', code: 'sato', name: '佐藤 花子' }],
              notes: '<p>顧客マスタから削除済みのキー（C-999）かつ関連見積 0件のケース。</p>',
              attachments: [],
              milestones: [],
            },
          },
          {
            recordId: '4',
            revision: '2',
            createdAt: '2025-11-01T01:00:00Z',
            updatedAt: '2025-11-05T01:00:00Z',
            fields: {
              project_code: 'PRJ-2025-004',
              project_name: '重複マスタキー確認案件',
              customer_code: 'C-DUP',
              customer_name: 'テスト重複株式会社',
              secret_partner_code: '',
              status: 'negotiating',
              is_priority: false,
              budget: '950000',
              contract_date: '2025-11-05',
              tags: ['検証'],
              owner: [{ id: 'tanaka', code: 'tanaka', name: '田中 健' }],
              notes: '<p>参照先キー C-DUP が複数一致（ambiguous）するケース。</p>',
              attachments: [],
              milestones: [],
            },
          },
        ],
        downloadAttachment: async (ref) => {
          const bytes = ref.sourceFileId ? sampleAttachments.get(ref.sourceFileId) : undefined;
          if (!bytes) throw new Error(`Missing sample attachment: ${ref.sourceFileId}`);
          return bytes;
        },
      },
      {
        archiveCollectionId: 'c002',
        sourceCollectionId: '102',
        name: '顧客マスタ',
        isRoot: false,
        accessScope: 'full',
        includeAttachments: false,
        schemaRevision: '8',
        normalizedSchema: {
          formatVersion: ARCHIVE_FORMAT_VERSION,
          archiveCollectionId: 'c002',
          sourceSystem: 'kintone',
          sourceCollectionId: '102',
          namespace: null,
          name: '顧客マスタ',
          revision: '8',
          fields: [
            { code: 'code', label: '顧客コード', type: 'text' },
            { code: 'company_name', label: '会社名', type: 'text' },
            { code: 'prefecture', label: '都道府県', type: 'text' },
            { code: 'industry', label: '業種', type: 'single_select' },
            { code: 'related_projects', label: '関連案件一覧', type: 'related_list' },
          ],
        },
        sourceSchema: { properties: {} },
        records: [
          {
            recordId: '1',
            fields: {
              code: 'C-001',
              company_name: '株式会社アカツキホールディングス',
              prefecture: '東京都',
              industry: '卸売・商社',
            },
          },
          {
            recordId: '2',
            fields: {
              code: 'C-002',
              company_name: 'ミドリ産業株式会社',
              prefecture: '大阪府',
              industry: '製造業',
            },
          },
          {
            recordId: '3',
            fields: {
              code: 'C-DUP',
              company_name: 'テスト重複株式会社（本社）',
              prefecture: '東京都',
              industry: 'IT',
            },
          },
          {
            recordId: '4',
            fields: {
              code: 'C-DUP',
              company_name: 'テスト重複株式会社（旧法人）',
              prefecture: '神奈川県',
              industry: 'IT',
            },
          },
        ],
      },
      {
        archiveCollectionId: 'c003',
        sourceCollectionId: '103',
        name: '見積管理',
        isRoot: false,
        accessScope: 'full',
        includeAttachments: false,
        schemaRevision: '5',
        normalizedSchema: {
          formatVersion: ARCHIVE_FORMAT_VERSION,
          archiveCollectionId: 'c003',
          sourceSystem: 'kintone',
          sourceCollectionId: '103',
          namespace: null,
          name: '見積管理',
          revision: '5',
          fields: [
            { code: 'quote_no', label: '見積番号', type: 'text' },
            { code: 'project_code', label: '案件コード', type: 'reference' },
            { code: 'customer_code', label: '顧客コード', type: 'reference' },
            { code: 'related_to', label: '関連先（案件または顧客）', type: 'reference' },
            { code: 'quote_date', label: '見積日', type: 'date' },
            {
              code: 'status',
              label: '承認状態',
              type: 'single_select',
              options: [
                { value: 'approved', label: '承認済', index: 0 },
                { value: 'rejected', label: '却下', index: 1 },
              ],
            },
            { code: 'total_amount', label: '見積金額', type: 'number' },
          ],
        },
        sourceSchema: { properties: {} },
        records: [
          {
            recordId: '1',
            fields: {
              quote_no: 'Q-2025-010',
              project_code: 'PRJ-2025-001',
              customer_code: 'C-001',
              related_to: {
                key: '1',
                targetSourceCollectionId: '101',
                label: '基幹システム刷新プロジェクト',
              },
              quote_date: '2025-03-20',
              status: 'approved',
              total_amount: '3200000',
            },
          },
          {
            recordId: '2',
            fields: {
              quote_no: 'Q-2025-024',
              project_code: 'PRJ-2025-001',
              customer_code: 'C-001',
              related_to: {
                key: 'C-001',
                targetSourceCollectionId: '102',
                label: '株式会社アカツキホールディングス',
              },
              quote_date: '2025-06-10',
              status: 'approved',
              total_amount: '1600000',
            },
          },
          {
            recordId: '3',
            fields: {
              quote_no: 'Q-2025-030',
              project_code: 'PRJ-2025-002',
              customer_code: 'C-002',
              quote_date: '2025-08-05',
              status: 'rejected',
              total_amount: '2400000',
            },
          },
          {
            recordId: '4',
            fields: {
              quote_no: 'Q-2025-031',
              project_code: 'PRJ-2025-002',
              customer_code: 'C-002',
              quote_date: '2025-08-12',
              status: 'approved',
              total_amount: '1850000',
            },
          },
        ],
      },
    ],
  });
};
