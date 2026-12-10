import type { StoredRecord } from '@herita/archive-core';
import type { NormalizedField, RelationFilterExpr } from '@herita/archive-format';
import { describe, expect, it } from 'vitest';
import { evaluateRelationFilter, sortRecordsByClauses } from './index.ts';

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
});
