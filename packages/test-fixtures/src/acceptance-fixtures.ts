import { type BuiltArchiveBundle, buildArchiveBundle } from '@herita/archive-core';
import { ARCHIVE_FORMAT_VERSION, type CanonicalRecordInput } from '@herita/archive-format';

/**
 * 大量レコード（既定 10,000 件）の負荷・検索・ソート検証用アーカイブを生成する。
 */
export const buildLargeScaleArchive = async (recordCount = 10_000): Promise<BuiltArchiveBundle> => {
  const records: CanonicalRecordInput[] = [];
  const statuses = ['negotiating', 'won', 'accepted', 'lost'];
  const prefectures = ['東京都', '大阪府', '愛知県', '福岡県', '北海道'];

  for (let i = 1; i <= recordCount; i++) {
    records.push({
      recordId: String(i),
      revision: '1',
      fields: {
        code: `REC-${String(i).padStart(6, '0')}`,
        title: i === 7777 ? '特別検索ターゲット案件 佐藤' : `標準案件タイトル ${i}`,
        prefecture: prefectures[i % prefectures.length]!,
        status: statuses[i % statuses.length]!,
        amount: String((i % 500) * 10000),
        created_date: `2025-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
      },
    });
  }

  return buildArchiveBundle({
    archiveId: `herita-scale-${recordCount}`,
    createdAt: '2026-12-08T09:00:00.000Z',
    timezone: 'Asia/Tokyo',
    generator: { name: 'herita-test-fixtures', version: '1.0.0' },
    source: {
      system: 'generic-crm',
      sourceSystemId: 'scale.example.com',
      origin: 'https://scale.example.com',
      namespace: null,
      executedBy: { id: 'admin', code: 'admin', name: '管理者' },
    },
    rootArchiveCollectionId: 'c001',
    relations: [],
    collections: [
      {
        archiveCollectionId: 'c001',
        sourceCollectionId: '501',
        name: '大量データ検証コレクション',
        isRoot: true,
        accessScope: 'full',
        includeAttachments: false,
        normalizedSchema: {
          formatVersion: ARCHIVE_FORMAT_VERSION,
          archiveCollectionId: 'c001',
          sourceSystem: 'generic-crm',
          sourceCollectionId: '501',
          namespace: null,
          name: '大量データ検証コレクション',
          revision: '1',
          fields: [
            { code: 'code', label: 'コード', type: 'text' },
            { code: 'title', label: 'タイトル', type: 'text' },
            { code: 'prefecture', label: '都道府県', type: 'text' },
            { code: 'status', label: 'ステータス', type: 'single_select' },
            { code: 'amount', label: '金額', type: 'number' },
            { code: 'created_date', label: '登録日', type: 'date' },
          ],
        },
        sourceSchema: { fields: [] },
        records,
      },
    ],
  });
};

/**
 * 制限付き権限（部分取得 = partial）コレクションのアーカイブを生成する。
 */
export const buildPartialScopeArchive = async (): Promise<BuiltArchiveBundle> => {
  return buildArchiveBundle({
    archiveId: 'herita-partial-001',
    createdAt: '2026-12-08T09:00:00.000Z',
    timezone: 'Asia/Tokyo',
    generator: { name: 'herita-test-fixtures', version: '1.0.0' },
    source: {
      system: 'generic-crm',
      sourceSystemId: 'partial.example.com',
      origin: 'https://partial.example.com',
      namespace: null,
      executedBy: { id: 'member', code: 'member', name: '一般ユーザー' },
    },
    rootArchiveCollectionId: 'c001',
    relations: [
      {
        id: 'r001',
        type: 'relatedRecords',
        source: { archiveCollectionId: 'c001', fieldCode: 'children' },
        targets: [
          {
            sourceSystemId: 'partial.example.com',
            sourceCollectionId: '2',
            archiveCollectionId: 'c002',
            status: 'included',
          },
        ],
        join: [
          {
            sourceKey: { kind: 'field', fieldCode: 'code' },
            targetKey: { kind: 'field', fieldCode: 'parent_code' },
          },
        ],
        displayFields: ['title'],
      },
    ],
    collections: [
      {
        archiveCollectionId: 'c001',
        sourceCollectionId: '1',
        name: '親コレクション',
        isRoot: true,
        accessScope: 'full',
        includeAttachments: false,
        normalizedSchema: {
          formatVersion: ARCHIVE_FORMAT_VERSION,
          archiveCollectionId: 'c001',
          sourceSystem: 'generic-crm',
          sourceCollectionId: '1',
          namespace: null,
          name: '親コレクション',
          revision: '1',
          fields: [{ code: 'code', label: 'コード', type: 'text' }],
        },
        sourceSchema: { fields: [] },
        records: [
          {
            recordId: '1',
            fields: { code: 'P-1' },
          },
        ],
      },
      {
        archiveCollectionId: 'c002',
        sourceCollectionId: '2',
        name: '子コレクション（制限付き権限取得）',
        isRoot: false,
        accessScope: 'scoped',
        includeAttachments: false,
        normalizedSchema: {
          formatVersion: ARCHIVE_FORMAT_VERSION,
          archiveCollectionId: 'c002',
          sourceSystem: 'generic-crm',
          sourceCollectionId: '2',
          namespace: null,
          name: '子コレクション（制限付き権限取得）',
          revision: '1',
          fields: [
            { code: 'parent_code', label: '親コード', type: 'text' },
            { code: 'title', label: 'タイトル', type: 'text' },
          ],
        },
        sourceSchema: { fields: [] },
        records: [],
      },
    ],
  });
};
