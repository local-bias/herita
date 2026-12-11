import {
  buildArchiveBundle,
  MemoryArchiveSource,
  openArchive,
  type StoredRecord,
} from '@herita/archive-core';
import {
  ARCHIVE_FORMAT_VERSION,
  type ArchiveRelation,
  type NormalizedField,
  type RelationFilterExpr,
} from '@herita/archive-format';
import { describe, expect, it } from 'vitest';
import {
  compareParsedDecimalKeys,
  evaluateRelationFilter,
  normalizeDecimalKey,
  parseDecimalKey,
  resolveLookupRelation,
  resolveRelatedRecordsRelation,
  sortRecordsByClauses,
} from './index.ts';

describe('relation-engine generic filter evaluator & sorter', () => {
  const schemaFields: NormalizedField[] = [
    { code: 'status', label: 'ステータス', type: 'single_select' },
    { code: 'amount', label: '金額', type: 'number' },
    { code: 'title', label: '件名', type: 'text' },
    { code: 'is_active', label: '有効', type: 'boolean' },
    { code: 'quote_date', label: '見積日', type: 'date' },
    // 主キーは名前ではなく record_id 型のフィールドとして参照する（値が省略されていれば主キーで補う）
    { code: '$id', label: 'レコードID', type: 'record_id' },
  ];

  const makeRec = (id: string, fields: StoredRecord['fields']): StoredRecord => ({
    recordId: id,
    revision: '1',
    createdAt: null,
    updatedAt: null,
    creatorId: null,
    creatorName: null,
    creator: null,
    modifierId: null,
    modifierName: null,
    modifier: null,
    fieldsJson: JSON.stringify(fields),
    fields,
    body: null,
    sourceRawJson: null,
    sourceRaw: undefined,
  });

  it('evaluates nested structured filter expressions including boolean and numeric comparisons', () => {
    const expr: RelationFilterExpr = {
      op: 'or',
      conditions: [
        {
          op: 'and',
          conditions: [
            { op: 'in', fieldCode: 'status', value: ['won', 'accepted'] },
            { op: 'gte', fieldCode: 'amount', value: 1_000_000 },
            { op: 'eq', fieldCode: 'is_active', value: true },
          ],
        },
        { op: 'contains', fieldCode: 'title', value: '緊急' },
      ],
    };

    expect(
      evaluateRelationFilter(
        makeRec('1', { status: 'won', amount: '1500000', title: '通常', is_active: true }),
        expr,
        schemaFields
      )
    ).toBe(true);

    expect(
      evaluateRelationFilter(
        makeRec('2', { status: 'won', amount: '1500000', title: '通常', is_active: false }),
        expr,
        schemaFields
      )
    ).toBe(false);

    expect(
      evaluateRelationFilter(
        makeRec('3', { status: 'lost', amount: '100', title: '緊急対応', is_active: false }),
        expr,
        schemaFields
      )
    ).toBe(true);
  });

  it('sorts records cleanly by multi-clause sort definitions', () => {
    const records = [
      makeRec('2', { quote_date: '2025-05-01', amount: '300' }),
      makeRec('10', { quote_date: '2025-05-01', amount: '50' }),
      makeRec('1', { quote_date: '2025-06-01', amount: '100' }),
    ];

    const sorted = sortRecordsByClauses(
      records,
      [
        { fieldCode: 'quote_date', direction: 'desc' },
        { fieldCode: '$id', direction: 'asc' },
      ],
      schemaFields
    );

    expect(sorted.map((r) => r.recordId)).toEqual(['1', '2', '10']);
  });

  it('compares primary keys numerically only when both are all digits, without precision loss', () => {
    const uuid = makeRec('1f3a9c00-uuid', {});
    // 2^53 を超える 19 桁の ID でも隣接値を区別する
    const big1 = makeRec('9007199254740993', {});
    const big2 = makeRec('9007199254740992', {});
    const gt2: RelationFilterExpr = { op: 'gt', fieldCode: '$id', value: '2' };
    expect(evaluateRelationFilter(makeRec('12', {}), gt2, schemaFields)).toBe(true);
    expect(
      evaluateRelationFilter(uuid, { op: 'eq', fieldCode: '$id', value: 1 }, schemaFields)
    ).toBe(false);
    expect(
      evaluateRelationFilter(
        big1,
        { op: 'eq', fieldCode: '$id', value: '9007199254740992' },
        schemaFields
      )
    ).toBe(false);
    const sorted = sortRecordsByClauses(
      [uuid, big1, makeRec('3', {}), big2],
      [{ fieldCode: '$id', direction: 'asc' }],
      schemaFields
    );
    expect(sorted.map((r) => r.recordId)).toEqual([
      '3',
      '9007199254740992',
      '9007199254740993',
      '1f3a9c00-uuid',
    ]);
  });

  it('supports logical not, subtableCode disambiguation, datetime offsets, and multi-currency values', () => {
    const fields: NormalizedField[] = [
      { code: 'name', label: '件名', type: 'text' },
      { code: 'event_at', label: '日時', type: 'datetime' },
      { code: 'price', label: '金額', type: 'currency' },
      {
        code: 'sub_a',
        label: '明細A',
        type: 'subtable',
        subtableFields: [{ code: 'name', label: '品名A', type: 'text' }],
      },
      {
        code: 'sub_b',
        label: '明細B',
        type: 'subtable',
        subtableFields: [{ code: 'name', label: '品名B', type: 'text' }],
      },
    ];
    const rec = makeRec('1', {
      name: '親',
      event_at: '2026-01-01T09:00:00+09:00',
      price: { amount: '500', currency: 'USD' },
      sub_a: [{ rowId: '1', fields: { name: 'りんご' } }],
      sub_b: [{ rowId: '1', fields: { name: 'みかん' } }],
    });

    // 同名フィールド `name` を subtableCode で正確に区別できる
    expect(
      evaluateRelationFilter(
        rec,
        { op: 'eq', fieldCode: 'name', subtableCode: 'sub_a', value: 'りんご' },
        fields
      )
    ).toBe(true);
    expect(
      evaluateRelationFilter(
        rec,
        { op: 'eq', fieldCode: 'name', subtableCode: 'sub_b', value: 'りんご' },
        fields
      )
    ).toBe(false);
    // logical not
    expect(
      evaluateRelationFilter(
        rec,
        {
          op: 'not',
          condition: { op: 'eq', fieldCode: 'name', subtableCode: 'sub_b', value: 'りんご' },
        },
        fields
      )
    ).toBe(true);
    // datetime offset equivalence
    expect(
      evaluateRelationFilter(
        rec,
        { op: 'eq', fieldCode: 'event_at', value: '2026-01-01T00:00:00Z' },
        fields
      )
    ).toBe(true);
    // multi-currency numeric comparison
    expect(evaluateRelationFilter(rec, { op: 'gte', fieldCode: 'price', value: 400 }, fields)).toBe(
      true
    );
    // 空白文字列を数値 0 と誤解釈しないこと、および配列内 Entity の email 抽出
    const fieldsWithUsers: NormalizedField[] = [
      ...fields,
      { code: 'assignees', label: '担当者', type: 'user' },
    ];
    const recWithUsers = makeRec('2', {
      price: '   ',
      assignees: [{ id: 'u1', name: 'Alice', email: 'alice@example.com' }],
    });
    expect(
      evaluateRelationFilter(
        recWithUsers,
        { op: 'eq', fieldCode: 'price', value: 0 },
        fieldsWithUsers
      )
    ).toBe(false);
    expect(
      evaluateRelationFilter(
        recWithUsers,
        { op: 'eq', fieldCode: 'assignees', value: 'alice@example.com' },
        fieldsWithUsers
      )
    ).toBe(true);
  });

  it('evaluates and sorts v1.1.0 date_range and datetime_range fields accurately', () => {
    const rangeFields: NormalizedField[] = [
      { code: 'sprint', label: 'スプリント', type: 'date_range' },
      { code: 'meeting', label: '会議', type: 'datetime_range' },
    ];
    const r1 = makeRec('1', {
      sprint: { start: '2026-04-01', end: '2026-04-14' },
      meeting: { start: '2026-04-02T09:00:00+09:00', end: '2026-04-02T10:00:00+09:00' },
    });
    const r2 = makeRec('2', {
      sprint: { start: '2026-03-10', end: '2026-03-20' },
      meeting: '2026-04-02',
    });

    expect(
      evaluateRelationFilter(
        r1,
        { op: 'gte', fieldCode: 'sprint', value: '2026-04-01' },
        rangeFields
      )
    ).toBe(true);
    expect(
      evaluateRelationFilter(
        r2,
        { op: 'gte', fieldCode: 'sprint', value: '2026-04-01' },
        rangeFields
      )
    ).toBe(false);
    // datetime_range で暦日境界 lte を評価すると同日の RFC 3339 時刻も一致する
    expect(
      evaluateRelationFilter(
        r1,
        { op: 'lte', fieldCode: 'meeting', value: '2026-04-02' },
        rangeFields
      )
    ).toBe(true);
    expect(
      evaluateRelationFilter(
        r2,
        { op: 'lte', fieldCode: 'meeting', value: '2026-04-02' },
        rangeFields
      )
    ).toBe(true);

    const sorted = sortRecordsByClauses(
      [r1, r2],
      [{ fieldCode: 'sprint', direction: 'asc' }],
      rangeFields
    );
    expect(sorted.map((r) => r.recordId)).toEqual(['2', '1']);
  });

  it('normalizes numeric keys with arbitrary decimal precision and avoids notation-dependent or float64-rounded resolution', async () => {
    expect(normalizeDecimalKey('1')).toBe(normalizeDecimalKey('1.0'));
    expect(normalizeDecimalKey('01.00')).toBe(normalizeDecimalKey('+1e0'));
    expect(normalizeDecimalKey('-0.0')).toBe(normalizeDecimalKey('0'));
    expect(normalizeDecimalKey('9007199254740993')).not.toBe(
      normalizeDecimalKey('9007199254740992')
    );
    expect(normalizeDecimalKey('9007199254740993.00')).toBe(
      normalizeDecimalKey('9007199254740993')
    );
    expect(normalizeDecimalKey('0x10')).toBeNull();
    expect(
      compareParsedDecimalKeys(
        parseDecimalKey('9007199254740992')!,
        parseDecimalKey('9007199254740993')!
      )
    ).toBe(-1);

    // フィルター・ソートでも 53bit 超の数値を丸めずに区別する
    const bigNumFields: NormalizedField[] = [{ code: 'code', label: '数値コード', type: 'number' }];
    const recBigA = makeRec('1', { code: '9007199254740992' });
    const recBigB = makeRec('2', { code: '9007199254740993' });
    expect(
      evaluateRelationFilter(
        recBigA,
        { op: 'eq', fieldCode: 'code', value: '9007199254740993' },
        bigNumFields
      )
    ).toBe(false);
    expect(
      evaluateRelationFilter(
        recBigB,
        { op: 'eq', fieldCode: 'code', value: '9007199254740993.0' },
        bigNumFields
      )
    ).toBe(true);
    expect(
      sortRecordsByClauses(
        [recBigB, recBigA],
        [{ fieldCode: 'code', direction: 'asc' }],
        bigNumFields
      ).map((r) => r.recordId)
    ).toEqual(['1', '2']);

    // ルックアップ / 関連レコード一覧で "1" vs "1.0" の曖昧さ検出と 53bit 超数値の誤照合防止を検証
    const lookupRelation: ArchiveRelation = {
      id: 'rel-num-lookup',
      type: 'lookup',
      cardinality: 'one',
      source: { archiveCollectionId: 'c001', fieldCode: 'ref_code' },
      targets: [
        {
          sourceSystem: 'generic',
          sourceSystemId: 'example',
          sourceCollectionId: 'master',
          namespace: null,
          archiveCollectionId: 'c002',
          status: 'included',
          key: { kind: 'field', fieldCode: 'num_key' },
        },
      ],
    };
    const relatedRelation: ArchiveRelation = {
      id: 'rel-num-related',
      type: 'relatedRecords',
      source: { archiveCollectionId: 'c001' },
      targets: [
        {
          sourceSystem: 'generic',
          sourceSystemId: 'example',
          sourceCollectionId: 'master',
          namespace: null,
          archiveCollectionId: 'c002',
          status: 'included',
        },
      ],
      join: [
        {
          sourceKey: { kind: 'field', fieldCode: 'ref_code' },
          targetKey: { kind: 'field', fieldCode: 'num_key' },
        },
      ],
    };

    const built = await buildArchiveBundle({
      archiveId: 'herita-numeric-key-test',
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
          sourceCollectionId: 'orders',
          name: 'Orders',
          isRoot: true,
          accessScope: 'full',
          includeAttachments: false,
          normalizedSchema: {
            formatVersion: ARCHIVE_FORMAT_VERSION,
            archiveCollectionId: 'c001',
            sourceSystem: 'generic',
            sourceSystemId: 'example',
            sourceCollectionId: 'orders',
            namespace: null,
            name: 'Orders',
            revision: '1',
            fields: [{ code: 'ref_code', label: 'Ref', type: 'reference' }],
          },
          records: [
            { recordId: 'o1', fields: { ref_code: '1' } },
            { recordId: 'o2', fields: { ref_code: '1.0' } },
            { recordId: 'o3', fields: { ref_code: '9007199254740993' } },
            { recordId: 'o4', fields: { ref_code: '9007199254740995' } },
            { recordId: 'o5', fields: { ref_code: '1e309' } },
            { recordId: 'o6', fields: { ref_code: '2e309' } },
          ],
        },
        {
          archiveCollectionId: 'c002',
          sourceCollectionId: 'master',
          name: 'Master',
          accessScope: 'full',
          includeAttachments: false,
          normalizedSchema: {
            formatVersion: ARCHIVE_FORMAT_VERSION,
            archiveCollectionId: 'c002',
            sourceSystem: 'generic',
            sourceSystemId: 'example',
            sourceCollectionId: 'master',
            namespace: null,
            name: 'Master',
            revision: '1',
            fields: [{ code: 'num_key', label: 'NumKey', type: 'number' }],
          },
          records: [
            { recordId: 'm1', fields: { num_key: '1' } },
            { recordId: 'm2', fields: { num_key: '1.0' } },
            { recordId: 'm3', fields: { num_key: '9007199254740992' } },
            { recordId: 'm4', fields: { num_key: '9007199254740995.00' } },
            { recordId: 'm5', fields: { num_key: '1e309' } },
            { recordId: 'm6', fields: { num_key: '10e308' } },
          ],
        },
      ],
      relations: [lookupRelation, relatedRelation],
    });

    const opened = await openArchive(
      new MemoryArchiveSource(Object.fromEntries(built.entries.entries()), 'num-key-test')
    );
    try {
      const orders = opened.getCollection('c001')!.reader;

      // "1" でも "1.0" でも候補 m1・m2 の両方が集まり、一意にならず ambiguous となること
      const resOne = resolveLookupRelation(opened, lookupRelation, orders.getRecordById('o1')!);
      expect(resOne.status).toBe('ambiguous');
      expect(resOne.ambiguousRecordIds.sort()).toEqual(['m1', 'm2']);

      const resOnePointZero = resolveLookupRelation(
        opened,
        lookupRelation,
        orders.getRecordById('o2')!
      );
      expect(resOnePointZero.status).toBe('ambiguous');
      expect(resOnePointZero.ambiguousRecordIds.sort()).toEqual(['m1', 'm2']);

      // 9007199254740993 が丸めにより 9007199254740992 (m3) に誤一致しないこと
      const resBigMiss = resolveLookupRelation(opened, lookupRelation, orders.getRecordById('o3')!);
      expect(resBigMiss.status).toBe('not_found');
      expect(resBigMiss.targetRecord).toBeNull();

      // 9007199254740995 が表記違いの 9007199254740995.00 (m4) へ正確に解決すること
      const resBigHit = resolveLookupRelation(opened, lookupRelation, orders.getRecordById('o4')!);
      expect(resBigHit.status).toBe('resolved');
      expect(resBigHit.targetRecord?.recordId).toBe('m4');

      // SQLite REAL で表現できない 1e309 と 10e308 の両方が候補として収集され ambiguous となること
      const resOverflow = resolveLookupRelation(
        opened,
        lookupRelation,
        orders.getRecordById('o5')!
      );
      expect(resOverflow.status).toBe('ambiguous');
      expect(resOverflow.ambiguousRecordIds.sort()).toEqual(['m5', 'm6']);

      // 2e309 は 1e309 / 10e308 に誤一致せず not_found となること
      const resOverflowMiss = resolveLookupRelation(
        opened,
        lookupRelation,
        orders.getRecordById('o6')!
      );
      expect(resOverflowMiss.status).toBe('not_found');

      // relatedRecords 結合でも同様に全候補収集と高精度一致が行われること
      const relOne = resolveRelatedRecordsRelation(
        opened,
        relatedRelation,
        orders.getRecordById('o1')!
      );
      expect(relOne.records.map((r) => r.recordId).sort()).toEqual(['m1', 'm2']);

      const relOverflow = resolveRelatedRecordsRelation(
        opened,
        relatedRelation,
        orders.getRecordById('o5')!
      );
      expect(relOverflow.records.map((r) => r.recordId).sort()).toEqual(['m5', 'm6']);

      const relBigMiss = resolveRelatedRecordsRelation(
        opened,
        relatedRelation,
        orders.getRecordById('o3')!
      );
      expect(relBigMiss.records).toHaveLength(0);
    } finally {
      await opened.closeAsync();
    }

    // 数値と文字列が混在する autonumber の昇順ソートが入力順に依存しない推移的な順序になること
    const autoFields: NormalizedField[] = [{ code: 'seq', label: '採番', type: 'autonumber' }];
    const rHuge = makeRec('huge', { seq: '1e309' });
    const rText = makeRec('text', { seq: '2x' });
    const rNine = makeRec('nine', { seq: '9' });
    const perms = [
      [rHuge, rText, rNine],
      [rHuge, rNine, rText],
      [rText, rHuge, rNine],
      [rText, rNine, rHuge],
      [rNine, rHuge, rText],
      [rNine, rText, rHuge],
    ];
    for (const perm of perms) {
      const sortedMixed = sortRecordsByClauses(
        perm,
        [{ fieldCode: 'seq', direction: 'asc' }],
        autoFields
      );
      expect(sortedMixed.map((r) => r.fields.seq)).toEqual(['9', '1e309', '2x']);
    }

    // 厳密精度の小数文字列リテラルでのフィルター一致確認
    const preciseFields: NormalizedField[] = [{ code: 'amount', label: '金額', type: 'number' }];
    expect(
      evaluateRelationFilter(
        makeRec('p1', { amount: '0.10000000000000001' }),
        { op: 'eq', fieldCode: 'amount', value: '0.10000000000000001' },
        preciseFields
      )
    ).toBe(true);
    expect(
      evaluateRelationFilter(
        makeRec('p2', { amount: '0.1' }),
        { op: 'eq', fieldCode: 'amount', value: '0.10000000000000001' },
        preciseFields
      )
    ).toBe(false);

    // kintone の NUMBER ルックアップ（type: 'reference', sourceType: 'NUMBER'）でも文字列保持された 53bit 超数値が数値比較されること
    const numericRefFields: NormalizedField[] = [
      { code: 'customer_no', label: '顧客番号', type: 'reference', sourceType: 'NUMBER' },
    ];
    expect(
      evaluateRelationFilter(
        makeRec('nr1', { customer_no: '10000000000000000' }),
        { op: 'gt', fieldCode: 'customer_no', value: '9007199254740993' },
        numericRefFields
      )
    ).toBe(true);
    expect(
      evaluateRelationFilter(
        makeRec('nr2', { customer_no: '9007199254740993' }),
        { op: 'eq', fieldCode: 'customer_no', value: '9007199254740993.0' },
        numericRefFields
      )
    ).toBe(true);
  });

  it('matches numeric reference target keys, rejects non-numeric ordering, sorts prefixed autonumbers naturally, and normalizes numeric lookup diffs', async () => {
    // 非数値の文字列が数値フィールドの順序比較（gt/lt/gte/lte）に一致しないこと
    expect(
      evaluateRelationFilter(
        makeRec('bad1', { amount: 'abc' }),
        { op: 'gt', fieldCode: 'amount', value: 5 },
        schemaFields
      )
    ).toBe(false);
    expect(
      evaluateRelationFilter(
        makeRec('bad2', { amount: 'abc' }),
        { op: 'lt', fieldCode: 'amount', value: 5 },
        schemaFields
      )
    ).toBe(false);

    // 接頭辞付き採番（INV-9, INV-10）が自然順に並ぶこと
    const invFields: NormalizedField[] = [
      { code: 'inv_no', label: '請求番号', type: 'autonumber' },
    ];
    const sortedInv = sortRecordsByClauses(
      [
        makeRec('a', { inv_no: 'INV-10' }),
        makeRec('b', { inv_no: 'INV-2' }),
        makeRec('c', { inv_no: 'INV-9' }),
      ],
      [{ fieldCode: 'inv_no', direction: 'asc' }],
      invFields
    );
    expect(sortedInv.map((r) => r.fields.inv_no)).toEqual(['INV-2', 'INV-9', 'INV-10']);

    // 照合先キーが reference (sourceType: NUMBER) のとき "1.50" と "1.5" が一致し、
    // かつ fieldMappings の数値差分比較で "100.00" と "100" が同一視されること
    const lookupRel: ArchiveRelation = {
      id: 'rel-num-ref-target',
      type: 'lookup',
      cardinality: 'one',
      source: { archiveCollectionId: 'c001', fieldCode: 'ref_no' },
      targets: [
        {
          sourceSystem: 'kintone',
          sourceSystemId: 'example',
          sourceCollectionId: 'master',
          namespace: null,
          archiveCollectionId: 'c002',
          status: 'included',
          key: { kind: 'field', fieldCode: 'master_ref_no' },
        },
      ],
      fieldMappings: [{ sourceFieldCode: 'copied_price', targetFieldCode: 'unit_price' }],
    };

    const built = await buildArchiveBundle({
      archiveId: 'herita-ref-num-target',
      generator: { name: 'test', version: '1.1.0' },
      createdAt: '2026-06-01T10:00:00.000Z',
      source: {
        system: 'kintone',
        sourceSystemId: 'example',
        origin: 'https://example.invalid',
        namespace: null,
        executedBy: { id: 'u1', name: 'Tester' },
      },
      rootArchiveCollectionId: 'c001',
      collections: [
        {
          archiveCollectionId: 'c001',
          sourceCollectionId: 'orders',
          name: 'Orders',
          isRoot: true,
          accessScope: 'full',
          includeAttachments: false,
          normalizedSchema: {
            formatVersion: ARCHIVE_FORMAT_VERSION,
            archiveCollectionId: 'c001',
            sourceSystem: 'kintone',
            sourceSystemId: 'example',
            sourceCollectionId: 'orders',
            namespace: null,
            name: 'Orders',
            revision: '1',
            fields: [
              { code: 'ref_no', label: 'RefNo', type: 'reference', sourceType: 'NUMBER' },
              { code: 'copied_price', label: '単価', type: 'number' },
            ],
          },
          records: [{ recordId: 'o1', fields: { ref_no: '1.50', copied_price: '100.00' } }],
        },
        {
          archiveCollectionId: 'c002',
          sourceCollectionId: 'master',
          name: 'Master',
          accessScope: 'full',
          includeAttachments: false,
          normalizedSchema: {
            formatVersion: ARCHIVE_FORMAT_VERSION,
            archiveCollectionId: 'c002',
            sourceSystem: 'kintone',
            sourceSystemId: 'example',
            sourceCollectionId: 'master',
            namespace: null,
            name: 'Master',
            revision: '1',
            fields: [
              {
                code: 'master_ref_no',
                label: 'MasterRefNo',
                type: 'reference',
                sourceType: 'NUMBER',
              },
              { code: 'unit_price', label: '単価', type: 'number' },
            ],
          },
          records: [{ recordId: 'm1', fields: { master_ref_no: '1.5', unit_price: '100' } }],
        },
      ],
      relations: [lookupRel],
    });

    const opened = await openArchive(
      new MemoryArchiveSource(Object.fromEntries(built.entries.entries()), 'ref-num-target')
    );
    try {
      const rec = opened.getCollection('c001')!.reader.getRecordById('o1')!;
      const res = resolveLookupRelation(opened, lookupRel, rec);
      expect(res.status).toBe('resolved');
      expect(res.targetRecord?.recordId).toBe('m1');
      expect(res.copiedValueDiffers).toBe(false);
      expect(res.mappingDiffs).toEqual([]);
    } finally {
      await opened.closeAsync();
    }
  });

  it('handles prefixed autonumber, string CALC reference, and invalid temporal ordering filters consistently', () => {
    const fields: NormalizedField[] = [
      { code: 'inv_no', label: '請求番号', type: 'autonumber' },
      { code: 'calc_label', label: '計算ラベル', type: 'reference', sourceType: 'CALC' },
      { code: 'happened_at', label: '発生日時', type: 'datetime' },
    ];
    const mk = (id: string, f: StoredRecord['fields']): StoredRecord => ({
      recordId: id,
      revision: '1',
      createdAt: null,
      updatedAt: null,
      creatorId: null,
      creatorName: null,
      modifierId: null,
      modifierName: null,
      fieldsJson: JSON.stringify(f),
      fields: f,
      body: null,
      sourceRawJson: null,
      sourceRaw: undefined,
    });

    const r9 = mk('1', {
      inv_no: 'INV-9',
      calc_label: 'A-100',
      happened_at: '2026-01-05T00:00:00Z',
    });
    const r10 = mk('2', { inv_no: 'INV-10', calc_label: 'B-200', happened_at: 'not-a-date' });

    // 接頭辞付き autonumber は自然順で比較でき、自身との >= / <= も一致する
    expect(
      evaluateRelationFilter(r10, { op: 'gt', fieldCode: 'inv_no', value: 'INV-9' }, fields)
    ).toBe(true);
    expect(
      evaluateRelationFilter(r9, { op: 'gt', fieldCode: 'inv_no', value: 'INV-10' }, fields)
    ).toBe(false);
    expect(
      evaluateRelationFilter(r10, { op: 'gte', fieldCode: 'inv_no', value: 'INV-10' }, fields)
    ).toBe(true);
    expect(
      evaluateRelationFilter(r10, { op: 'lte', fieldCode: 'inv_no', value: 'INV-10' }, fields)
    ).toBe(true);

    // 文字列結果の CALC 参照は文字列順序比較できる
    expect(
      evaluateRelationFilter(r10, { op: 'gt', fieldCode: 'calc_label', value: 'A-100' }, fields)
    ).toBe(true);

    // 不正日時文字列は順序比較（gt/lt）で文字列フォールバックせず false になる
    expect(
      evaluateRelationFilter(
        r10,
        { op: 'gt', fieldCode: 'happened_at', value: '2026-01-05' },
        fields
      )
    ).toBe(false);
    expect(
      evaluateRelationFilter(
        r10,
        { op: 'lt', fieldCode: 'happened_at', value: '2026-01-05' },
        fields
      )
    ).toBe(false);
  });
});
