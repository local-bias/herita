import {
  exportRecordsToCsv,
  exportRecordsToJson,
  type LoadedArchiveCollection,
  type RecordFieldFilter,
  type RecordFilterOperator,
  type RecordSortSpec,
  type StoredRecord,
} from '@herita/archive-core';
import { type CanonicalFieldType, resolveFieldType } from '@herita/archive-format';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  Columns3,
  Download,
  Filter,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Empty,
} from '@/components/ui/primitives.tsx';
import { triggerBlobDownload } from '@/lib/attachment-safety.ts';
import {
  formatFieldPreviewText,
  resolveDefaultListColumns,
  resolveOptionalFieldType,
} from '@/lib/field-format.ts';

const PAGE_SIZE = 50;

const OPERATOR_LABELS: Record<RecordFilterOperator, string> = {
  contains: 'を含む',
  eq: 'と一致',
  neq: 'と一致しない',
  gte: '以上 (>=)',
  gt: 'より大きい (>)',
  lte: '以下 (<=)',
  lt: 'より小さい (<)',
  is_empty: 'が空',
  is_not_empty: 'が空でない',
};

export type FilterDraft = {
  id: string;
  fieldCode: string;
  operator: RecordFilterOperator;
  value: string;
};

/**
 * 主キー列（records.record_id）の画面内識別キー。フィールドコードとは衝突しない値にする
 * （`_id` 等の文字列は実在のフィールドコードになりうるため使わない）。
 */
const RECORD_ID_COLUMN_KEY = '\u0000record_id';

export type RecordTableState = {
  search: string;
  filters: FilterDraft[];
  showFilterBar: boolean;
  sort: RecordSortSpec;
  page: number;
  visibleColumns: string[];
};

export const createDefaultRecordTableState = (
  collection: LoadedArchiveCollection
): RecordTableState => ({
  search: '',
  filters: [],
  showFilterBar: false,
  sort: {
    fieldCode: RECORD_ID_COLUMN_KEY,
    direction: 'desc',
    fieldType: 'record_id',
  },
  page: 0,
  visibleColumns: resolveDefaultListColumns(collection.schema.fields, collection.views),
});

export const RecordTable = ({
  collection,
  timezone,
  locale,
  state,
  onStateChange,
  onSelectRecord,
}: {
  collection: LoadedArchiveCollection;
  timezone?: string;
  locale?: string;
  state: RecordTableState;
  onStateChange: (updater: (prev: RecordTableState) => RecordTableState) => void;
  onSelectRecord: (recordId: string) => void;
}) => {
  const captionId = useId();
  const { search, filters, showFilterBar, sort, page, visibleColumns } = state;
  const [sortAnnouncement, setSortAnnouncement] = useState('');

  const setSearch = (next: string) => onStateChange((prev) => ({ ...prev, search: next }));
  const setFilters = (updater: FilterDraft[] | ((prev: FilterDraft[]) => FilterDraft[])) =>
    onStateChange((prev) => ({
      ...prev,
      filters: typeof updater === 'function' ? updater(prev.filters) : updater,
    }));
  const setShowFilterBar = (updater: boolean | ((prev: boolean) => boolean)) =>
    onStateChange((prev) => ({
      ...prev,
      showFilterBar: typeof updater === 'function' ? updater(prev.showFilterBar) : updater,
    }));
  const setSort = (next: RecordSortSpec) => onStateChange((prev) => ({ ...prev, sort: next }));
  const setPage = (updater: number | ((prev: number) => number)) =>
    onStateChange((prev) => ({
      ...prev,
      page: typeof updater === 'function' ? updater(prev.page) : updater,
    }));
  const setVisibleColumns = (updater: string[] | ((prev: string[]) => string[])) =>
    onStateChange((prev) => ({
      ...prev,
      visibleColumns: typeof updater === 'function' ? updater(prev.visibleColumns) : updater,
    }));

  const defaultColumns = useMemo(
    () => resolveDefaultListColumns(collection.schema.fields, collection.views),
    [collection.schema.fields, collection.views]
  );

  const fieldByCode = useMemo(() => {
    const map = new Map(collection.schema.fields.map((f) => [f.code, f]));
    return map;
  }, [collection.schema.fields]);

  const filterableFields = useMemo(
    () =>
      collection.schema.fields.filter((f) => {
        const type = resolveFieldType(f.type);
        return type !== 'related_list' && type !== 'subtable';
      }),
    [collection.schema.fields]
  );

  const activeFilters = useMemo<RecordFieldFilter[]>(() => {
    return filters
      .filter(
        (f) =>
          f.operator === 'is_empty' || f.operator === 'is_not_empty' || f.value.trim().length > 0
      )
      .map((f) => ({
        fieldCode: f.fieldCode,
        fieldType:
          f.fieldCode === RECORD_ID_COLUMN_KEY
            ? 'record_id'
            : resolveOptionalFieldType(fieldByCode.get(f.fieldCode)?.type),
        operator: f.operator,
        value: f.value,
      }));
  }, [filters, fieldByCode]);

  const queryResult = useMemo(() => {
    return collection.reader.queryRecords({
      search,
      filters: activeFilters,
      sort,
      limit: PAGE_SIZE,
      offset: page * PAGE_SIZE,
    });
  }, [collection.reader, search, activeFilters, sort, page]);

  const totalPages = Math.max(1, Math.ceil(queryResult.total / PAGE_SIZE));

  const handleToggleSort = (fieldCode: string, label: string, fieldType?: CanonicalFieldType) => {
    const nextDirection: 'asc' | 'desc' =
      sort.fieldCode === fieldCode && sort.direction === 'asc' ? 'desc' : 'asc';
    setSort({ fieldCode, direction: nextDirection, fieldType });
    setPage(0);
    setSortAnnouncement(`${label} を${nextDirection === 'asc' ? '昇順' : '降順'}で並べ替えました`);
  };

  const handleAddFilter = () => {
    const firstField = filterableFields[0]?.code ?? RECORD_ID_COLUMN_KEY;
    setFilters((prev) => [
      ...prev,
      {
        id: `${Date.now()}-${Math.random()}`,
        fieldCode: firstField,
        operator: 'contains',
        value: '',
      },
    ]);
    setShowFilterBar(true);
    setPage(0);
  };

  const handleExport = (format: 'csv' | 'json', scope: 'filtered' | 'all') => {
    const records: StoredRecord[] =
      scope === 'all'
        ? collection.reader.listAllRecords()
        : collection.reader.queryAllMatchingRecords({
            search,
            filters: activeFilters,
            sort,
          });

    const safeName = collection.manifest.name.replace(/[\\/:*?"<>|]/g, '_');
    const suffix = scope === 'filtered' ? '_filtered' : '_all';

    if (format === 'csv') {
      const csv = exportRecordsToCsv(records, collection.schema.fields, { includeBom: true });
      triggerBlobDownload(csv, `${safeName}${suffix}.csv`, 'text/csv;charset=utf-8');
    } else {
      const json = exportRecordsToJson(records);
      triggerBlobDownload(json, `${safeName}${suffix}.json`, 'application/json;charset=utf-8');
    }
  };

  const toggleColumn = (code: string) => {
    setVisibleColumns((prev) =>
      prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code]
    );
  };

  const hasActiveConditions = search.trim().length > 0 || activeFilters.length > 0;

  return (
    <div className="flex flex-col gap-4">
      {/* ツールバー */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-64 flex-1 items-center gap-2">
          <div className="relative flex-1 max-w-md">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(0);
              }}
              placeholder="キーワード検索（1文字から検索可能・スペース区切りAND）"
              aria-label="レコード全文検索"
              className="pl-9 pr-8"
            />
            {search ? (
              <button
                type="button"
                aria-label="検索語をクリア"
                onClick={() => {
                  setSearch('');
                  setPage(0);
                }}
                className="absolute right-1.5 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:text-foreground cursor-pointer"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>

          <Button
            variant={showFilterBar || activeFilters.length > 0 ? 'secondary' : 'outline'}
            size="sm"
            onClick={() => {
              if (!showFilterBar && filters.length === 0) {
                handleAddFilter();
              } else {
                setShowFilterBar((v) => !v);
              }
            }}
          >
            <Filter data-icon="inline-start" />
            フィルター
            {activeFilters.length > 0 ? (
              <Badge variant="info" className="ml-1 tabular-nums">
                {activeFilters.length}
              </Badge>
            ) : null}
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* 表示列カスタマイズ */}
          <Dialog>
            <DialogTrigger asChild>
              <Button variant="outline" size="sm">
                <Columns3 data-icon="inline-start" />
                表示列 ({visibleColumns.length})
              </Button>
            </DialogTrigger>
            <DialogContent className="max-w-lg">
              <DialogHeader>
                <DialogTitle>一覧の表示列を選択</DialogTitle>
                <DialogDescription>
                  既定では正規化ビュー設定（views.json）またはスキーマ順の主要列を表示します。
                </DialogDescription>
              </DialogHeader>
              <div className="flex max-h-80 flex-col gap-1.5 overflow-y-auto pr-1">
                {collection.schema.fields
                  .filter((f) => f.type !== 'related_list')
                  .map((f) => {
                    const checked = visibleColumns.includes(f.code);
                    return (
                      <label
                        key={f.code}
                        className="flex items-center justify-between gap-2 rounded-sm border border-border px-3 py-2 text-body-sm hover:bg-muted cursor-pointer"
                      >
                        <span className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleColumn(f.code)}
                            className="size-4"
                          />
                          <span>{f.label}</span>
                        </span>
                        <span className="font-mono text-caption text-muted-foreground">
                          {f.code}
                        </span>
                      </label>
                    );
                  })}
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="ghost" size="sm" onClick={() => setVisibleColumns(defaultColumns)}>
                  既定に戻す
                </Button>
              </div>
            </DialogContent>
          </Dialog>

          {/* CSV / JSON 再出力 */}
          <Dialog>
            <DialogTrigger asChild>
              <Button variant="outline" size="sm">
                <Download data-icon="inline-start" />
                再出力 (CSV / JSON)
              </Button>
            </DialogTrigger>
            <DialogContent className="max-w-md">
              <DialogHeader>
                <DialogTitle>標準形式へ再出力</DialogTitle>
                <DialogDescription>
                  アーカイブの元データを変更せず、ローカルで CSV（UTF-8
                  BOM付き・サブテーブルJSON格納）または正規化レコード JSON を生成します。
                </DialogDescription>
              </DialogHeader>
              <div className="flex flex-col gap-3">
                <div className="rounded-md border border-border bg-background p-4">
                  <p className="text-body-sm font-semibold text-foreground">
                    CSV 出力（UTF-8 BOM付き・Excel対応）
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button size="sm" onClick={() => handleExport('csv', 'filtered')}>
                      現在の検索結果 ({queryResult.total.toLocaleString()}件)
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => handleExport('csv', 'all')}>
                      全件 ({collection.manifest.exportedRecordCount.toLocaleString()}件)
                    </Button>
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background p-4">
                  <p className="text-body-sm font-semibold text-foreground">
                    JSON 出力（正規化レコード JSON）
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => handleExport('json', 'filtered')}
                    >
                      現在の検索結果 ({queryResult.total.toLocaleString()}件)
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => handleExport('json', 'all')}>
                      全件 ({collection.manifest.exportedRecordCount.toLocaleString()}件)
                    </Button>
                  </div>
                </div>
              </div>
            </DialogContent>
          </Dialog>
        </div>
      </div>

      {/* フィールドフィルター行 */}
      {showFilterBar ? (
        <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-4">
          {filters.map((f) => (
            <div key={f.id} className="flex flex-wrap items-center gap-2">
              <select
                value={f.fieldCode}
                aria-label="絞り込み対象フィールド"
                onChange={(e) => {
                  const next = e.target.value;
                  setFilters((prev) =>
                    prev.map((item) => (item.id === f.id ? { ...item, fieldCode: next } : item))
                  );
                  setPage(0);
                }}
                className="h-8 rounded-sm border border-input bg-card px-2 text-body-sm text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                <option value={RECORD_ID_COLUMN_KEY}>レコードID（主キー）</option>
                {filterableFields.map((field) => (
                  <option key={field.code} value={field.code}>
                    {field.label} ({field.code})
                  </option>
                ))}
              </select>

              <select
                value={f.operator}
                aria-label="比較演算子"
                onChange={(e) => {
                  const op = e.target.value as RecordFilterOperator;
                  setFilters((prev) =>
                    prev.map((item) => (item.id === f.id ? { ...item, operator: op } : item))
                  );
                  setPage(0);
                }}
                className="h-8 rounded-sm border border-input bg-card px-2 text-body-sm text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                {(Object.keys(OPERATOR_LABELS) as RecordFilterOperator[]).map((op) => (
                  <option key={op} value={op}>
                    {OPERATOR_LABELS[op]}
                  </option>
                ))}
              </select>

              {f.operator !== 'is_empty' && f.operator !== 'is_not_empty' ? (
                <Input
                  value={f.value}
                  onChange={(e) => {
                    const val = e.target.value;
                    setFilters((prev) =>
                      prev.map((item) => (item.id === f.id ? { ...item, value: val } : item))
                    );
                    setPage(0);
                  }}
                  placeholder="比較値"
                  aria-label="フィルター値"
                  className="h-8 max-w-xs text-body-sm"
                />
              ) : null}

              <Button
                variant="ghost"
                size="sm"
                aria-label="条件を削除"
                onClick={() => {
                  setFilters((prev) => prev.filter((item) => item.id !== f.id));
                  setPage(0);
                }}
              >
                <Trash2 />
              </Button>
            </div>
          ))}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button variant="outline" size="sm" onClick={handleAddFilter}>
              <Plus data-icon="inline-start" />
              条件を追加
            </Button>
            {filters.length > 0 ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setFilters([]);
                  setPage(0);
                }}
              >
                すべてクリア
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* 件数バー */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-body-sm text-muted-foreground">
        <div aria-live="polite" aria-atomic="true">
          表示中:{' '}
          <strong className="font-semibold text-foreground tabular-nums">
            {queryResult.total.toLocaleString()}
          </strong>{' '}
          件
          {hasActiveConditions ? (
            <span>（全 {collection.manifest.exportedRecordCount.toLocaleString()} 件中）</span>
          ) : null}
        </div>
        {totalPages > 1 ? (
          <div className="flex items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              disabled={page <= 0}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
            >
              <ChevronLeft />
              前へ
            </Button>
            <span className="px-2 tabular-nums">
              {page + 1} / {totalPages}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={page + 1 >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
            >
              次へ
              <ChevronRight />
            </Button>
          </div>
        ) : null}
      </div>

      {/* スクリーンリーダー向けソート通知 */}
      <div role="status" className="sr-only">
        {sortAnnouncement}
      </div>

      {/* データテーブル */}
      {queryResult.records.length === 0 ? (
        <Empty
          title="該当するレコードがありません"
          description={
            hasActiveConditions
              ? '検索語やフィルター条件を緩めて再度お試しください。'
              : 'このコレクションには収録されたレコードがありません。'
          }
          action={
            hasActiveConditions ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setSearch('');
                  setFilters([]);
                  setPage(0);
                }}
              >
                検索・フィルターを解除
              </Button>
            ) : undefined
          }
        />
      ) : (
        <section
          tabIndex={0}
          aria-labelledby={captionId}
          className="hr-table-wrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <table className="hr-table min-w-[40rem]">
            <caption id={captionId} className="sr-only">
              {collection.manifest.name} のレコード一覧
            </caption>
            <thead className="sticky top-0 z-10">
              <tr>
                <th
                  scope="col"
                  aria-sort={
                    sort.fieldCode === RECORD_ID_COLUMN_KEY
                      ? sort.direction === 'asc'
                        ? 'ascending'
                        : 'descending'
                      : undefined
                  }
                  className="w-20 p-0"
                >
                  <button
                    type="button"
                    aria-description="並べ替え可能"
                    onClick={() => handleToggleSort(RECORD_ID_COLUMN_KEY, 'ID', 'record_id')}
                    className="flex w-full items-center gap-1 px-4 py-3 text-left hover:bg-border focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring cursor-pointer"
                  >
                    <span>ID</span>
                    <SortIcon
                      active={sort.fieldCode === RECORD_ID_COLUMN_KEY}
                      direction={sort.direction}
                    />
                  </button>
                </th>
                {visibleColumns.map((code) => {
                  const field = fieldByCode.get(code);
                  const label = field?.label ?? code;
                  const isSorted = sort.fieldCode === code;
                  const fieldType = resolveOptionalFieldType(field?.type);
                  const sortable =
                    fieldType !== 'subtable' &&
                    fieldType !== 'file' &&
                    fieldType !== 'json' &&
                    fieldType !== 'geo';
                  return (
                    <th
                      key={code}
                      scope="col"
                      aria-sort={
                        isSorted
                          ? sort.direction === 'asc'
                            ? 'ascending'
                            : 'descending'
                          : undefined
                      }
                      className={sortable ? 'p-0' : undefined}
                    >
                      {sortable ? (
                        <button
                          type="button"
                          aria-description="並べ替え可能"
                          onClick={() => handleToggleSort(code, label, fieldType)}
                          className="flex w-full items-center gap-1 px-4 py-3 text-left hover:bg-border focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring cursor-pointer"
                        >
                          <span className="truncate">{label}</span>
                          <SortIcon active={isSorted} direction={sort.direction} />
                        </button>
                      ) : (
                        <span className="truncate">{label}</span>
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {queryResult.records.map((rec) => (
                <tr
                  key={rec.recordId}
                  onClick={() => onSelectRecord(rec.recordId)}
                  className="hr-table__row--link"
                >
                  <th scope="row" className="hr-table__mono whitespace-nowrap">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectRecord(rec.recordId);
                      }}
                      className="hr-link focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                    >
                      #{rec.recordId}
                    </button>
                  </th>
                  {visibleColumns.map((code) => {
                    const preview = formatFieldPreviewText(
                      rec.fields[code],
                      fieldByCode.get(code),
                      {
                        recordFields: rec.fields,
                        timezone,
                        locale,
                      }
                    );
                    return (
                      <td key={code} className="max-w-xs truncate" title={preview}>
                        {preview}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
};

const SortIcon = ({ active, direction }: { active: boolean; direction: 'asc' | 'desc' }) => {
  if (!active) {
    return <ArrowUpDown aria-hidden="true" className="size-3.5 shrink-0 opacity-40" />;
  }
  return direction === 'asc' ? (
    <ArrowUp aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
  ) : (
    <ArrowDown aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
  );
};
