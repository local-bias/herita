import {
  ArchiveIntegrityError,
  type DiscoveredAttachmentRef,
  decodeUtf8,
  encodeUtf8,
  MemoryArchiveSource,
  migrateArchive,
  openArchive,
  sha256Hex,
  verifyArchiveSource,
  ZipArchiveSource,
} from '@herita/archive-core';
import {
  convertKintoneRecordToCanonical,
  type KintoneRawRecord,
  mapKintoneFieldType,
  parseKintoneFilterToRelationFilter,
} from '@herita/archive-core/adapters/kintone';
import {
  ARCHIVE_FORMAT_ID,
  type ArchiveRelation,
  type CanonicalFileRef,
  SQLITE_APPLICATION_ID,
  SQLITE_USER_VERSION,
} from '@herita/archive-format';
import {
  resolveLookupRelation,
  resolveReferenceRelation,
  resolveRelatedRecordsRelation,
} from '@herita/relation-engine';
import { describe, expect, it } from 'vitest';
import {
  buildLargeScaleArchive,
  buildLegacyCollectionsArchive,
  buildLegacyPrototypeArchive,
  buildPartialScopeArchive,
  buildSampleDemoArchive,
} from './index.ts';

describe('MVP acceptance scenarios (Plan Section 11)', () => {
  it('handles 3-collection chain, circular ref, reference/lookup drift/not_found/ambiguous/inaccessible, and relatedRecords match/0/unsupported/not_included', async () => {
    const built = await buildSampleDemoArchive();
    const archive = await openArchive(await ZipArchiveSource.fromBytes(built.zipBytes, 'demo.zip'));

    try {
      expect(archive.startupVerification.status).toBe('valid');
      expect((await archive.verifyAllEntries()).status).toBe('valid');

      const col1 = archive.getCollection('c001')!;
      const col2 = archive.getCollection('c002')!;
      const col3 = archive.getCollection('c003')!;
      const rels1 = archive.getRelationsForCollection('c001');
      const rels2 = archive.getRelationsForCollection('c002');
      const rels3 = archive.getRelationsForCollection('c003');

      const rec1 = col1.reader.getRecordById('1')!;
      const rec2 = col1.reader.getRecordById('2')!;
      const rec3 = col1.reader.getRecordById('3')!;
      const rec4 = col1.reader.getRecordById('4')!;

      // 1. ルックアップ一意解決 + コピー済み値の原データ保持と差分検出
      const lookupRel = rels1.find((r) => r.id === 'r001')!;
      const res1 = resolveLookupRelation(archive, lookupRel, rec1);
      expect(res1.status).toBe('resolved');
      expect(res1.isInferredByKey).toBe(true);
      expect(res1.targetRecord?.recordId).toBe('1');
      expect(res1.copiedValueDiffers).toBe(true);
      expect(res1.mappingDiffs[0]).toEqual({
        sourceFieldCode: 'customer_name',
        targetFieldCode: 'company_name',
        copiedValue: '株式会社アカツキ商事',
        currentTargetValue: '株式会社アカツキホールディングス',
      });
      // 原レコードのコピー済み値が上書きされていないこと
      expect(rec1.fields.customer_name).toBe('株式会社アカツキ商事');

      // 2. ルックアップ不一致 (not_found)
      const res3 = resolveLookupRelation(archive, lookupRel, rec3);
      expect(res3.status).toBe('not_found');

      // 3. ルックアップ複数一致 (ambiguous)
      const res4 = resolveLookupRelation(archive, lookupRel, rec4);
      expect(res4.status).toBe('ambiguous');
      expect(res4.ambiguousRecordIds).toHaveLength(2);
      expect(res4.targetRecord).toBeNull();

      // 4. 権限不足参照先 (inaccessible)
      const inaccRel = rels1.find((r) => r.id === 'r002')!;
      expect(resolveLookupRelation(archive, inaccRel, rec1).status).toBe('inaccessible');

      // 5. 関連レコード一覧: 構造化静的フィルター評価 & ソート (却下除外)
      const quotesRel = rels1.find((r) => r.id === 'r003')!;
      const quotes1 = resolveRelatedRecordsRelation(archive, quotesRel, rec1);
      expect(quotes1.status).toBe('resolved');
      expect(quotes1.records.map((r) => r.fields.quote_no)).toEqual(['Q-2025-024', 'Q-2025-010']);

      // PRJ-2025-002 は 2 件中 1 件が「却下 (rejected)」なので 1 件のみ残る
      const quotes2 = resolveRelatedRecordsRelation(archive, quotesRel, rec2);
      expect(quotes2.status).toBe('resolved');
      expect(quotes2.records.map((r) => r.fields.quote_no)).toEqual(['Q-2025-031']);

      // PRJ-2025-003 は完全取得済みデータに対して正常に 0 件
      const quotes3 = resolveRelatedRecordsRelation(archive, quotesRel, rec3);
      expect(quotes3.status).toBe('resolved');
      expect(quotes3.records).toHaveLength(0);

      // 6. 動的関数 (TODAY()) は無視せず unsupported（評価不能）
      const dynamicRel = rels1.find((r) => r.id === 'r004')!;
      const dynamicRes = resolveRelatedRecordsRelation(archive, dynamicRel, rec1);
      expect(dynamicRes.status).toBe('unsupported');
      expect(dynamicRes.records).toHaveLength(0);
      expect(dynamicRes.reason).toContain('TODAY()');

      // 7. 未収録コレクション (not_included)
      const notIncRel = rels1.find((r) => r.id === 'r005')!;
      expect(resolveRelatedRecordsRelation(archive, notIncRel, rec1).status).toBe('not_included');

      // 8. 循環参照（顧客マスタ c002 → 案件管理 c001）
      const reverseRel = rels2.find((r) => r.id === 'r007')!;
      const cust1 = col2.reader.getRecordById('1')!;
      const reverseRes = resolveRelatedRecordsRelation(archive, reverseRel, cust1);
      expect(reverseRes.status).toBe('resolved');
      expect(reverseRes.records.map((r) => r.fields.project_code)).toEqual(['PRJ-2025-001']);

      // 9. 汎用外部キー参照 (reference: 見積管理 c003 → 案件管理 c001)
      const refRel = rels3.find((r) => r.id === 'r008')!;
      const quote1 = col3.reader.getRecordById('1')!;
      const refRes = resolveReferenceRelation(archive, refRel, quote1);
      expect(refRes.status).toBe('resolved');
      expect(refRes.targetCollection?.manifest.archiveCollectionId).toBe('c001');
      expect(refRes.targetRecord?.recordId).toBe('1');

      // 10. 多態参照: 値ごとの参照先コレクションとキー種別で解決する
      const polyRel = rels3.find((r) => r.id === 'r010')!;
      const polyToProject = resolveReferenceRelation(archive, polyRel, quote1);
      expect(polyToProject.status).toBe('resolved');
      expect(polyToProject.isInferredByKey).toBe(false);
      expect(
        polyToProject.matches.map((m) => [
          m.targetCollection.manifest.archiveCollectionId,
          m.record.recordId,
        ])
      ).toEqual([['c001', '1']]);
      const polyToCustomer = resolveReferenceRelation(
        archive,
        polyRel,
        col3.reader.getRecordById('2')!
      );
      expect(polyToCustomer.status).toBe('resolved');
      expect(polyToCustomer.isInferredByKey).toBe(true);
      expect(polyToCustomer.targetCollection?.manifest.archiveCollectionId).toBe('c002');
      expect(polyToCustomer.targetRecord?.fields.code).toBe('C-001');
      expect(
        resolveReferenceRelation(archive, polyRel, col3.reader.getRecordById('3')!).status
      ).toBe('not_found');

      // 11. 複数キー結合（AND）: 案件コード一致かつ「関連先」が自レコードの主キー
      const multiJoinRel: ArchiveRelation = {
        ...quotesRel,
        id: 'r-multi',
        filter: undefined,
        join: [
          {
            sourceKey: { kind: 'field', fieldCode: 'project_code' },
            targetKey: { kind: 'field', fieldCode: 'project_code' },
          },
          {
            sourceKey: { kind: 'record_id' },
            targetKey: { kind: 'field', fieldCode: 'related_to' },
          },
        ],
      };
      const multi = resolveRelatedRecordsRelation(archive, multiJoinRel, rec1);
      expect(multi.status).toBe('resolved');
      expect(multi.records.map((r) => r.fields.quote_no)).toEqual(['Q-2025-010']);
      expect(resolveRelatedRecordsRelation(archive, multiJoinRel, rec2).records).toHaveLength(0);

      // 12. 未知のキー種別は推測せず unsupported
      const unknownKeyRel = {
        ...lookupRel,
        id: 'r-unknown-key',
        targets: lookupRel.targets.map((t) => ({
          ...t,
          key: { kind: '$unsupported', sourceKind: 'composite_hash' },
        })),
      } as ArchiveRelation;
      expect(resolveLookupRelation(archive, unknownKeyRel, rec1).status).toBe('unsupported');
    } finally {
      archive.close();
    }
  });

  it('distinguishes partial-scope 0 results from confirmed 0 results', async () => {
    const built = await buildPartialScopeArchive();
    const archive = await openArchive(await ZipArchiveSource.fromBytes(built.zipBytes));

    try {
      expect(archive.manifest.status).toBe('partial');
      const parent = archive.getCollection('c001')!.reader.getRecordById('1')!;
      const rel = archive.getRelationsForCollection('c001')[0]!;
      const res = resolveRelatedRecordsRelation(archive, rel, parent);
      expect(res.status).toBe('partial');
      expect(res.records).toHaveLength(0);
      expect(res.warning).toBeTruthy();
    } finally {
      archive.close();
    }
  });

  it('builds, opens, verifies, and searches 10,000 records within practical latency', async () => {
    const built = await buildLargeScaleArchive(10_000);
    const archive = await openArchive(
      await ZipArchiveSource.fromBytes(built.zipBytes, 'scale-10k.zip')
    );

    try {
      expect(archive.startupVerification.status).toBe('valid');
      const col = archive.getRootCollection()!;
      expect(col.reader.getRecordCount()).toBe(10_000);

      // 3文字以上 FTS5 検索
      const t0 = performance.now();
      const fts = col.reader.queryRecords({ search: '特別検索ターゲット' });
      const ftsMs = performance.now() - t0;
      expect(fts.total).toBe(1);
      expect(fts.records[0]?.recordId).toBe('7777');
      expect(ftsMs).toBeLessThan(2000);

      // 2文字検索フォールバック
      const short = col.reader.queryRecords({ search: '佐藤' });
      expect(short.total).toBe(1);
      expect(short.records[0]?.recordId).toBe('7777');

      // ページネーション + 数値ソート
      const page = col.reader.queryRecords({
        sort: { fieldCode: 'record_id', direction: 'desc', fieldType: 'record_id' },
        limit: 20,
        offset: 0,
      });
      expect(page.total).toBe(10_000);
      expect(page.records[0]?.recordId).toBe('10000');
      expect(page.records[19]?.recordId).toBe('9981');
    } finally {
      archive.close();
    }
  });

  it('reads legacy prototype archives (apps/ layout) transparently and migrates them to canonical v1.0.0', async () => {
    const legacy = await buildLegacyPrototypeArchive();
    const legacySource = await ZipArchiveSource.fromBytes(legacy.zipBytes, 'legacy-2025.zip');
    const archive = await openArchive(legacySource);

    try {
      expect(archive.formatVariant).toBe('legacy-v1-apps');
      expect(archive.startupVerification.status).toBe('valid');
      expect((await archive.verifyAllEntries()).status).toBe('valid');
      expect(archive.manifest.archiveId).toBe('legacy-arc-2025');
      expect(archive.manifest.rootArchiveCollectionId).toBe('a001');
      expect(archive.manifest.excludedCollections[0]?.referencedBy[0]?.relationType).toBe('action');
      expect(archive.manifest.errors[0]?.scope).toBe('collection');

      const col1 = archive.getCollection('a001')!;
      const col2 = archive.getCollection('a002')!;
      expect(col1.manifest.accessScope).toBe('full');
      expect(col1.manifest.sourceQuery).toEqual({ dialect: 'kintone', expression: 'amount > 0' });
      expect(col2.manifest.accessScope).toBe('scoped');
      expect(col1.schema.displayKeyFieldCode).toBe('レコード番号');
      expect(col1.schema.fields.find((f) => f.code === 'contact_mail')?.type).toBe('email');
      expect(col1.schema.fields.find((f) => f.code === 'customer_code')?.type).toBe('reference');
      expect(col1.layout?.sections[0]).toMatchObject({ kind: 'group', label: '基本情報' });
      expect(col1.views?.views[0]?.sourceFilter).toMatchObject({
        dialect: 'kintone',
        expression: 'closed_at >= TODAY()',
        evaluable: false,
      });

      // 全文検索（3文字 & 2文字）とミリ秒なし日時 eq フィルター・TIME フィルター・RECORD_NUMBER 数値比較
      expect(col1.reader.queryRecords({ search: 'アルファ商事' }).total).toBe(1);
      expect(col1.reader.queryRecords({ search: '佐藤' }).total).toBe(1);
      expect(
        col1.reader.queryRecords({
          filters: [
            {
              fieldCode: 'closed_at',
              fieldType: 'datetime',
              operator: 'eq',
              value: '2025-11-01T09:00:00+09:00',
            },
          ],
        }).total
      ).toBe(1);
      expect(
        col1.reader.queryRecords({
          filters: [
            { fieldCode: 'meeting_time', fieldType: 'time', operator: 'eq', value: '09:30' },
          ],
        }).total
      ).toBe(1);
      expect(
        col1.reader.queryRecords({
          filters: [
            { fieldCode: 'meeting_time', fieldType: 'time', operator: 'gt', value: '10:00' },
          ],
        }).total
      ).toBe(0);
      // 文字列比較なら "10" > "2" は偽だが、旧 SQLite の autonumber 数値フォールバックで真になること
      expect(
        col2.reader.queryRecords({
          filters: [
            { fieldCode: 'レコード番号', fieldType: 'autonumber', operator: 'gt', value: '2' },
          ],
        }).total
      ).toBe(1);
      expect(
        col2.reader.queryRecords({
          filters: [
            { fieldCode: 'レコード番号', fieldType: 'autonumber', operator: 'gt', value: '15' },
          ],
        }).total
      ).toBe(0);

      // 添付ファイルと旧固有成果物の検証付きオンデマンド読込
      const atts = col1.reader.getAttachmentsForRecord('1');
      expect(atts).toHaveLength(1);
      expect(atts[0]?.ownerKind).toBe('field');
      const attRead = await archive.readAttachment('a001', atts[0]!);
      expect(attRead.verified).toBe(true);
      expect(new TextDecoder().decode(attRead.bytes)).toBe('LEGACY-PDF-CONTENT-2025');

      const appSettingsRead = await archive.readArtifact('a001', 'appSettings');
      expect(appSettingsRead.verified).toBe(true);
      expect(JSON.parse(new TextDecoder().decode(appSettingsRead.bytes))).toMatchObject({
        name: '案件管理',
      });

      // 旧アーカイブに対するリレーション解決（ルックアップ差分検出・関連レコード静的/動的判定）
      const rec1 = col1.reader.getRecordById('1')!;
      const rels = archive.getRelationsForCollection('a001');
      const lookupRes = resolveLookupRelation(archive, rels.find((r) => r.id === 'r001')!, rec1);
      expect(lookupRes.status).toBe('resolved');
      expect(lookupRes.copiedValueDiffers).toBe(true);
      expect(lookupRes.mappingDiffs[0]).toMatchObject({
        sourceFieldCode: 'customer_name',
        copiedValue: '旧アルファ商事',
        currentTargetValue: '株式会社アルファ（改称後）',
      });

      const staticRelRes = resolveRelatedRecordsRelation(
        archive,
        rels.find((r) => r.id === 'r002')!,
        rec1
      );
      expect(staticRelRes.status).toBe('partial'); // 参照先 a002 が scoped(partial) のため
      expect(staticRelRes.records.map((r) => r.recordId)).toEqual(['10']);

      const dynamicRelRes = resolveRelatedRecordsRelation(
        archive,
        rels.find((r) => r.id === 'r003')!,
        rec1
      );
      expect(dynamicRelRes.status).toBe('unsupported');
    } finally {
      archive.close();
    }

    // 改ざんされた旧アーカイブは既定で移行を拒否
    const tamperedEntries = Object.fromEntries(legacy.entries.entries());
    tamperedEntries['README.md'] = encodeUtf8('tampered');
    await expect(migrateArchive(new MemoryArchiveSource(tamperedEntries))).rejects.toThrow(
      ArchiveIntegrityError
    );

    // 正常な旧アーカイブを現行 v1.0.0 へ移行
    const migrated = await migrateArchive(
      await ZipArchiveSource.fromBytes(legacy.zipBytes, 'legacy-2025.zip'),
      { migratedAt: '2026-12-09T14:00:00.000Z' }
    );
    expect(migrated.sourceFormatVariant).toBe('legacy-v1-apps');
    expect(migrated.collectionIdMap).toEqual({ a001: 'c001', a002: 'c002' });

    const newArchive = await openArchive(
      await ZipArchiveSource.fromBytes(migrated.bundle.zipBytes, 'migrated.herita.zip')
    );
    try {
      expect(newArchive.formatVariant).toBe('v1');
      expect(newArchive.manifest.format).toBe(ARCHIVE_FORMAT_ID);
      expect(newArchive.startupVerification.status).toBe('valid');
      expect((await newArchive.verifyAllEntries()).status).toBe('valid');
      expect(newArchive.manifest.rootArchiveCollectionId).toBe('c001');
      expect(newArchive.manifest.source.sourceMeta?.migratedFrom).toMatchObject({
        formatVariant: 'legacy-v1-apps',
        originalArchiveId: 'legacy-arc-2025',
        collectionIdMap: { a001: 'c001', a002: 'c002' },
      });
      expect(newArchive.manifest.warnings).toContain('旧形式アーカイブのグローバル注記');
      expect(newArchive.manifest.errors).toEqual([
        {
          scope: 'collection',
          sourceCollectionId: '209',
          message: 'スキップされました',
        },
      ]);
      expect(newArchive.manifest.status).toBe('partial');

      const c1 = newArchive.getCollection('c001')!;
      expect(c1.reader.getPragmaInfo()).toEqual({
        applicationId: SQLITE_APPLICATION_ID,
        userVersion: SQLITE_USER_VERSION,
      });
      const rec1 = c1.reader.getRecordById('1')!;
      const files = rec1.fields.files as CanonicalFileRef[];
      expect(files[0]?.attachmentId).toBe('att000001');
      const att = c1.reader.getAttachmentsForRecord('1')[0]!;
      const attBytes = await newArchive.readAttachment('c001', att);
      expect(attBytes.verified).toBe(true);
      expect(new TextDecoder().decode(attBytes.bytes)).toBe('LEGACY-PDF-CONTENT-2025');

      const artRead = await newArchive.readArtifact('c001', 'appSettings');
      expect(artRead.verified).toBe(true);

      // 移行後もリレーションが c001 → c002 で正しく解決する
      const r1 = newArchive.getRelationsForCollection('c001').find((r) => r.id === 'r001')!;
      const lookupAfter = resolveLookupRelation(newArchive, r1, rec1);
      expect(lookupAfter.status).toBe('resolved');
      expect(lookupAfter.targetCollection?.manifest.archiveCollectionId).toBe('c002');
      expect(lookupAfter.copiedValueDiffers).toBe(true);
    } finally {
      newArchive.close();
    }
  });

  it('handles allowTampered, failed status preservation, incomplete legacy relations, and v1->v1 round-trip cleanly', async () => {
    const legacy = await buildLegacyPrototypeArchive();

    // 1. 改ざん + 成果物欠損 + failed ステータス + 条件欠落リレーションを含む旧アーカイブ
    const modifiedEntries = new Map(legacy.entries);
    modifiedEntries.set('README.md', encodeUtf8('tampered-readme'));
    modifiedEntries.delete('apps/a001/actions.json');

    const rawManifest = JSON.parse(new TextDecoder().decode(modifiedEntries.get('manifest.json')!));
    rawManifest.status = 'failed';
    rawManifest.apps[0].status = 'failed';
    modifiedEntries.set('manifest.json', encodeUtf8(JSON.stringify(rawManifest)));

    const rawRelations = JSON.parse(
      new TextDecoder().decode(modifiedEntries.get('relations.json')!)
    );
    rawRelations.relations.push({
      id: 'r999',
      type: 'relatedRecords',
      source: { appId: 'a001', fieldCode: 'broken_rel' },
      target: { sourceSystemId: 'legacy.cybozu.com', sourceAppId: '102' },
      targetArchiveAppId: 'a002',
      status: 'included',
    });
    modifiedEntries.set('relations.json', encodeUtf8(JSON.stringify(rawRelations)));

    let sourceClosed = false;
    const baseMemSource = new MemoryArchiveSource(Object.fromEntries(modifiedEntries.entries()));
    const trackedSource = {
      kind: baseMemSource.kind,
      label: baseMemSource.label,
      listPaths: () => baseMemSource.listPaths(),
      hasEntry: (p: string) => baseMemSource.hasEntry(p),
      getEntryInfo: (p: string) => baseMemSource.getEntryInfo(p),
      readBytes: (p: string) => baseMemSource.readBytes(p),
      close: () => {
        sourceClosed = true;
      },
    };

    // allowTampered=true で強制移行できること・呼び出し元 source を勝手に閉じないこと
    const forced = await migrateArchive(trackedSource, {
      allowTampered: true,
      migratedAt: '2026-12-09T15:00:00.000Z',
    });
    expect(sourceClosed).toBe(false);
    expect(forced.sourceVerification.status).toBe('tampered');
    // failed ステータスが complete_for_scope へ昇格されないこと
    expect(forced.bundle.manifest.status).toBe('failed');
    expect(forced.bundle.manifest.collections[0]?.status).toBe('failed');
    // 欠損成果物と不正リレーションが警告付きで除外され、migratedFrom に退避されること
    expect(forced.bundle.manifest.warnings.some((w) => w.includes('allowTampered=true'))).toBe(
      true
    );
    expect(forced.bundle.manifest.warnings.some((w) => w.includes('r999'))).toBe(true);
    const migratedFrom = forced.bundle.manifest.source.sourceMeta?.migratedFrom as {
      droppedInvalidRelations?: Array<{ relation: { id: string } }>;
    };
    expect(migratedFrom.droppedInvalidRelations?.map((d) => d.relation.id)).toEqual(['r999']);

    // 2. 現行 v1 -> v1 移行で警告が重複増殖しないこと・comment/history の sourceRaw が保持されること
    const demo = await buildSampleDemoArchive();
    const demoSource = await ZipArchiveSource.fromBytes(demo.zipBytes, 'demo.zip');
    const remigrated = await migrateArchive(demoSource, {
      migratedAt: '2026-12-09T16:00:00.000Z',
    });
    const openedRe = await openArchive(
      await ZipArchiveSource.fromBytes(remigrated.bundle.zipBytes, 'demo-remigrated.zip')
    );
    try {
      expect(openedRe.startupVerification.status).toBe('valid');
      // 警告の重複がないこと
      const uniqueWarnings = new Set(openedRe.manifest.warnings);
      expect(openedRe.manifest.warnings.length).toBe(uniqueWarnings.size);
      for (const col of openedRe.getCollections()) {
        const uniqueColWarnings = new Set(col.manifest.warnings);
        expect(col.manifest.warnings.length).toBe(uniqueColWarnings.size);
      }
      // サンプルのコメント・履歴が引き継がれていること
      const c1 = openedRe.getCollection('c001')!;
      expect(c1.reader.getCommentsForRecord('1').length).toBeGreaterThanOrEqual(1);
      expect(c1.reader.getHistoryForRecord('1').length).toBeGreaterThanOrEqual(1);
    } finally {
      openedRe.close();
    }
  });

  it('reads intermediate collections/ v1.0.0 archives (data-archive@2.0.0) transparently and migrates them to canonical v1.0.0', async () => {
    const intermediate = await buildLegacyCollectionsArchive();
    const archive = await openArchive(
      await ZipArchiveSource.fromBytes(intermediate.zipBytes, 'data-archive-2.0.0.zip')
    );

    try {
      expect(archive.formatVariant).toBe('legacy-v1-collections');
      expect(archive.startupVerification.status).toBe('valid');
      expect((await archive.verifyAllEntries()).status).toBe('valid');
      expect(archive.manifest.format).toBe(ARCHIVE_FORMAT_ID);

      const c1 = archive.getCollection('c001')!;
      expect(c1.manifest.sourceQuery).toEqual({
        dialect: 'kintone',
        expression: 'customer_code != ""',
      });
      // RECORD_NUMBER が autonumber へ補正され、$id が補完されていること
      expect(c1.schema.displayKeyFieldCode).toBe('レコード番号');
      expect(c1.schema.fields.find((f) => f.code === 'レコード番号')?.type).toBe('autonumber');
      expect(c1.schema.fields.find((f) => f.code === '$id')?.type).toBe('record_id');
      // views.json の _id が $id へ書き換えられていること
      expect(c1.views?.views[0]?.sort).toEqual([{ fieldCode: '$id', direction: 'desc' }]);

      // 未正規化日時・時刻のフィルタリングが機能すること
      expect(
        c1.reader.queryRecords({
          filters: [
            {
              fieldCode: 'closed_at',
              fieldType: 'datetime',
              operator: 'eq',
              value: '2026-01-10T18:00:00+09:00',
            },
          ],
        }).total
      ).toBe(1);
      expect(
        c1.reader.queryRecords({
          filters: [
            { fieldCode: 'meeting_time', fieldType: 'time', operator: 'eq', value: '09:30' },
          ],
        }).total
      ).toBe(1);

      // owner_kind なし attachments（source_file_id 列あり）の読込検証
      const atts = c1.reader.getAttachmentsForRecord('1');
      expect(atts).toHaveLength(1);
      expect(atts[0]?.ownerKind).toBe('field');
      expect(atts[0]?.sourceFileId).toBe('fk-v200-1');
      const attRead = await archive.readAttachment('c001', atts[0]!);
      expect(attRead.verified).toBe(true);
      expect(new TextDecoder().decode(attRead.bytes)).toBe('INTERMEDIATE-V200-PDF-CONTENT');

      // 移行前の透過読込時点でも補完された $id フィールドが参照できること
      const rec1 = c1.reader.getRecordById('1')!;
      expect(rec1.fields.$id).toBe('1');
      const c2 = archive.getCollection('c002')!;
      expect(c2.reader.getRecordById('10')?.fields.$id).toBe('10');

      // 旧単一 target リレーションが targets[] / join[] / action.name へ透過変換され解決すること
      const rels = archive.getRelationsForCollection('c001');
      const lookupRes = resolveLookupRelation(archive, rels.find((r) => r.id === 'r001')!, rec1);
      expect(lookupRes.status).toBe('resolved');
      expect(lookupRes.copiedValueDiffers).toBe(true);
      expect(lookupRes.mappingDiffs[0]?.currentTargetValue).toBe('新商事株式会社');

      const relRes = resolveRelatedRecordsRelation(
        archive,
        rels.find((r) => r.id === 'r002')!,
        rec1
      );
      expect(relRes.status).toBe('resolved');
      expect(relRes.records.map((r) => r.recordId)).toEqual(['10']);

      const actionRel = rels.find((r) => r.id === 'r003')!;
      expect(actionRel.type).toBe('action');
      expect(actionRel.name).toBe('請求作成');
      expect(actionRel.source.fieldCode).toBeUndefined();
    } finally {
      archive.close();
    }

    // 現行 v1.0.0 正本へ移行でき、PRJ-1 のレコード番号があっても主キー不一致にならず valid になること
    const migrated = await migrateArchive(
      await ZipArchiveSource.fromBytes(intermediate.zipBytes, 'data-archive-2.0.0.zip'),
      { migratedAt: '2026-12-10T01:00:00.000Z' }
    );
    expect(migrated.sourceFormatVariant).toBe('legacy-v1-collections');

    const openedNew = await openArchive(
      await ZipArchiveSource.fromBytes(migrated.bundle.zipBytes, 'migrated-v1.herita.zip')
    );
    try {
      expect(openedNew.formatVariant).toBe('v1');
      expect(openedNew.startupVerification.status).toBe('valid');
      expect((await openedNew.verifyAllEntries()).status).toBe('valid');
      const c1New = openedNew.getCollection('c001')!;
      const rec1New = c1New.reader.getRecordById('1')!;
      expect(rec1New.fields.$id).toBe('1');
      expect((rec1New.fields.files as CanonicalFileRef[])[0]?.attachmentId).toBe('att000001');
    } finally {
      openedNew.close();
    }

    // 改ざんされた中間版アーカイブは tampered 判定され、既定移行は拒否されること
    const tamperedSqliteEntries = Object.fromEntries(intermediate.entries.entries());
    const origSqlite = tamperedSqliteEntries['collections/c001/records.sqlite']!;
    const mutatedSqlite = new Uint8Array(origSqlite);
    mutatedSqlite[mutatedSqlite.length - 1] = (mutatedSqlite[mutatedSqlite.length - 1] ?? 0) ^ 0xff;
    tamperedSqliteEntries['collections/c001/records.sqlite'] = mutatedSqlite;
    const tamperedArchive = await openArchive(new MemoryArchiveSource(tamperedSqliteEntries));
    try {
      expect(tamperedArchive.formatVariant).toBe('legacy-v1-collections');
      expect(tamperedArchive.startupVerification.status).toBe('tampered');
    } finally {
      tamperedArchive.close();
    }
    await expect(migrateArchive(new MemoryArchiveSource(tamperedSqliteEntries))).rejects.toThrow(
      ArchiveIntegrityError
    );
  });

  it('keeps canonical v1 validation strict and preserves forward-compatible unknown relations', async () => {
    const sample = await buildSampleDemoArchive();
    const intermediate = await buildLegacyCollectionsArchive();

    const rebuildChecksums = async (
      entries: Record<string, Uint8Array>
    ): Promise<Record<string, Uint8Array>> => {
      const next: Record<string, Uint8Array> = { ...entries };
      const checksumEntries: Record<string, { sha256: string; bytes: number }> = {};
      for (const [path, bytes] of Object.entries(next)) {
        if (path === 'checksums.json') continue;
        checksumEntries[path] = { sha256: await sha256Hex(bytes), bytes: bytes.byteLength };
      }
      next['checksums.json'] = encodeUtf8(
        JSON.stringify({
          formatVersion: '1.0.0',
          algorithm: 'SHA-256',
          entries: checksumEntries,
        })
      );
      return next;
    };

    // 1. 正本 v1 で sourceQuery が欠落した場合は拒否されること
    const missingSourceQueryEntries = Object.fromEntries(sample.entries.entries());
    const manifestObj = JSON.parse(decodeUtf8(missingSourceQueryEntries['manifest.json']!));
    delete manifestObj.collections[0].sourceQuery;
    missingSourceQueryEntries['manifest.json'] = encodeUtf8(JSON.stringify(manifestObj));
    await expect(
      openArchive(new MemoryArchiveSource(await rebuildChecksums(missingSourceQueryEntries)))
    ).rejects.toThrow(/sourceQuery/);

    // 2. 正本 v1 で単一 target 旧リレーションへ改変された場合は legacy へフォールバックせず拒否されること
    const badRelEntries = Object.fromEntries(sample.entries.entries());
    const relsObj = JSON.parse(decodeUtf8(badRelEntries['relations.json']!));
    relsObj.relations = [
      {
        id: 'r_bad',
        type: 'lookup',
        source: { collectionId: 'c001', fieldCode: 'customer_code' },
        target: {
          sourceSystemId: 'demo',
          sourceCollectionId: '2',
          fieldCode: 'code',
        },
        targetArchiveCollectionId: 'c002',
        status: 'included',
      },
    ];
    badRelEntries['relations.json'] = encodeUtf8(JSON.stringify(relsObj));
    await expect(
      openArchive(new MemoryArchiveSource(await rebuildChecksums(badRelEntries)))
    ).rejects.toThrow(/archiveCollectionId|targets/);

    // 3. 正本 v1 の records.sqlite が中間版スキーマ（body/owner_kind/record_comments 欠損）の場合は拒否されること
    const swappedSqliteEntries = Object.fromEntries(sample.entries.entries());
    swappedSqliteEntries['collections/c001/records.sqlite'] = intermediate.entries.get(
      'collections/c001/records.sqlite'
    )!;
    await expect(
      openArchive(new MemoryArchiveSource(await rebuildChecksums(swappedSqliteEntries)))
    ).rejects.toThrow(/Required SQLite/i);

    // 4. 正本 v1 に未知 type の前方互換リレーション（target のみ等）があっても v1 として開けること
    const futureRelEntries = Object.fromEntries(sample.entries.entries());
    const futureRelsObj = JSON.parse(decodeUtf8(futureRelEntries['relations.json']!));
    futureRelsObj.relations.push({
      id: 'r_future_unknown',
      type: 'graph_edge',
      source: { collectionId: 'c001', fieldCode: 'customer_code' },
      target: { sourceSystemId: 'demo', sourceCollectionId: '2' },
    });
    futureRelEntries['relations.json'] = encodeUtf8(JSON.stringify(futureRelsObj));
    const openedFuture = await openArchive(
      new MemoryArchiveSource(await rebuildChecksums(futureRelEntries))
    );
    try {
      expect(openedFuture.formatVariant).toBe('v1');
      expect(openedFuture.startupVerification.status).toBe('valid');
      expect(openedFuture.relations.some((r) => r.id === 'r_future_unknown')).toBe(false);
    } finally {
      openedFuture.close();
    }

    // 5. 中間版で実フィールド `_id` を持つコレクションではリレーションの `_id` が record_id に誤変換されないこと
    const literalIdEntries = Object.fromEntries(intermediate.entries.entries());
    const c2Schema = JSON.parse(decodeUtf8(literalIdEntries['collections/c002/schema.json']!));
    c2Schema.fields.push({
      code: '_id',
      label: '外部ID',
      type: 'text',
      sourceType: 'SINGLE_LINE_TEXT',
      required: false,
      unique: false,
    });
    literalIdEntries['collections/c002/schema.json'] = encodeUtf8(JSON.stringify(c2Schema));
    const interRels = JSON.parse(decodeUtf8(literalIdEntries['relations.json']!));
    interRels.relations.push({
      id: 'r_literal_underscore_id',
      type: 'reference',
      source: { collectionId: 'c001', fieldCode: 'customer_code' },
      target: {
        sourceSystemId: 'example.cybozu.com',
        sourceCollectionId: '202',
        namespace: null,
        fieldCode: '_id',
      },
      targetArchiveCollectionId: 'c002',
      status: 'included',
    });
    literalIdEntries['relations.json'] = encodeUtf8(JSON.stringify(interRels));
    const openedLiteral = await openArchive(
      new MemoryArchiveSource(await rebuildChecksums(literalIdEntries))
    );
    try {
      expect(openedLiteral.formatVariant).toBe('legacy-v1-collections');
      const refRel = openedLiteral.relations.find((r) => r.id === 'r_literal_underscore_id');
      expect(refRel?.targets[0]?.key).toEqual({ kind: 'field', fieldCode: '_id' });
    } finally {
      openedLiteral.close();
    }

    // 旧 apps/ 形式で includedArtifacts.layout === true なのに layout.json が実体と checksums.json の双方から欠落している場合、
    // startupVerification / verifyAllEntries / verifyArchiveSource / migrateArchive すべてで検知されること
    const legacyProto = await buildLegacyPrototypeArchive();
    const missingLegacyLayout = Object.fromEntries(legacyProto.entries.entries());
    delete missingLegacyLayout['apps/a001/layout.json'];
    const rebuiltMissingLegacy = await rebuildChecksums(missingLegacyLayout);
    const missingLegacySource = new MemoryArchiveSource(
      rebuiltMissingLegacy,
      'legacy-missing-layout'
    );
    const cliReport = await verifyArchiveSource(missingLegacySource);
    expect(cliReport.status).toBe('tampered');
    expect(cliReport.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'apps/a001/layout.json', reason: 'missing_file' }),
      ])
    );
    const openedLegacyMissing = await openArchive(missingLegacySource);
    try {
      expect(openedLegacyMissing.startupVerification.status).toBe('tampered');
      expect(openedLegacyMissing.startupVerification.mismatches).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: 'apps/a001/layout.json', reason: 'missing_file' }),
        ])
      );
      const fullReport = await openedLegacyMissing.verifyAllEntries();
      expect(fullReport.status).toBe('tampered');
      expect(fullReport.mismatches).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: 'apps/a001/layout.json', reason: 'missing_file' }),
        ])
      );
    } finally {
      openedLegacyMissing.close();
    }
    await expect(migrateArchive(missingLegacySource)).rejects.toThrow(ArchiveIntegrityError);

    // 旧 apps/ 形式でミリ秒未満を含む RFC 3339 の取得日時が移行時に切り捨てられず保持されること
    const subMsEntries = Object.fromEntries(legacyProto.entries.entries());
    const legacyManifestJson = JSON.parse(decodeUtf8(subMsEntries['manifest.json']!)) as {
      startedAt: string;
      finishedAt: string;
      apps: Array<{ startedAt: string; finishedAt: string }>;
    };
    legacyManifestJson.startedAt = '2026-01-10T09:00:00.123456Z';
    legacyManifestJson.finishedAt = '2026-01-10T09:05:00.654321Z';
    legacyManifestJson.apps[0]!.startedAt = '2026-01-10T09:01:00.111222Z';
    legacyManifestJson.apps[0]!.finishedAt = '2026-01-10T09:02:00.333444Z';
    subMsEntries['manifest.json'] = encodeUtf8(JSON.stringify(legacyManifestJson));
    const subMsSource = new MemoryArchiveSource(await rebuildChecksums(subMsEntries));
    const subMsMigrated = await migrateArchive(subMsSource, {
      migratedAt: '2026-12-11T16:00:00.000Z',
    });
    expect(subMsMigrated.bundle.manifest.startedAt).toBe('2026-01-10T09:00:00.123456Z');
    expect(subMsMigrated.bundle.manifest.finishedAt).toBe('2026-01-10T09:05:00.654321Z');
    expect(subMsMigrated.bundle.manifest.collections[0]!.startedAt).toBe(
      '2026-01-10T09:01:00.111222Z'
    );
    expect(subMsMigrated.bundle.manifest.collections[0]!.finishedAt).toBe(
      '2026-01-10T09:02:00.333444Z'
    );
  });

  it('resolves @herita/archive-core/adapters/kintone subpath export and public DiscoveredAttachmentRef type', () => {
    const raw: KintoneRawRecord = {
      $id: { type: '__ID__', value: '42' },
      title: { type: 'SINGLE_LINE_TEXT', value: 'サブパス経由の変換' },
    };
    const canonical = convertKintoneRecordToCanonical(raw);
    expect(canonical.recordId).toBe('42');
    expect(canonical.fields.title).toBe('サブパス経由の変換');
    expect(mapKintoneFieldType('SINGLE_LINE_TEXT')).toBe('text');
    expect(parseKintoneFilterToRelationFilter('title = "A"').sourceFilter?.dialect).toBe('kintone');
    const attRef: DiscoveredAttachmentRef | null = null;
    expect(attRef).toBeNull();
  });
});
