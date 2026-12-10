import type {
  LoadedArchiveCollection,
  OpenedArchive,
  StoredAttachment,
  StoredRecord,
} from '@herita/archive-core';
import {
  type ArchiveRelation,
  type CanonicalSubtableRow,
  type NormalizedField,
  type RelationResolutionStatus,
  resolveFieldType,
} from '@herita/archive-format';
import { resolveLookupRelation, resolveRelatedRecordsRelation } from '@herita/relation-engine';
import { AlertTriangle, ArrowLeft, ExternalLink, Info, Link2, Table2 } from 'lucide-react';
import { useCallback, useMemo } from 'react';
import { AttachmentList } from '@/components/attachment-list.tsx';
import { RecordAnnotations } from '@/components/record-annotations.tsx';
import { type InlineAttachmentContext, SanitizedHtml } from '@/components/sanitized-html.tsx';
import { Alert, AlertDescription } from '@/components/ui/alert.tsx';
import { Badge } from '@/components/ui/badge.tsx';
import { Button } from '@/components/ui/button.tsx';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card.tsx';
import { PageHeading } from '@/components/ui/page-heading.tsx';
import { Separator } from '@/components/ui/primitives.tsx';
import {
  buildDetailLayoutSections,
  formatDateTimeJa,
  formatFieldPreviewText,
  formatRelationFilterSummary,
  getRecordDisplayKey,
  getRecordSummaryTitle,
} from '@/lib/field-format.ts';
import { MESSAGES } from '@/lib/messages.ts';

const statusBadgeVariant = (
  status: RelationResolutionStatus
): 'success' | 'warning' | 'destructive' | 'secondary' => {
  switch (status) {
    case 'resolved':
      return 'success';
    case 'partial':
    case 'ambiguous':
    case 'unsupported':
      return 'warning';
    case 'inaccessible':
      return 'destructive';
    default:
      return 'secondary';
  }
};

export const RecordDetail = ({
  archive,
  collection,
  record,
  canGoBack,
  onGoBack,
  onNavigateRecord,
  onPreviewAttachment,
}: {
  archive: OpenedArchive;
  collection: LoadedArchiveCollection;
  record: StoredRecord;
  canGoBack: boolean;
  onGoBack: () => void;
  onNavigateRecord: (archiveCollectionId: string, recordId: string) => void;
  onPreviewAttachment: (archiveCollectionId: string, attachment: StoredAttachment) => void;
}) => {
  const fieldByCode = useMemo(
    () => new Map(collection.schema.fields.map((f) => [f.code, f])),
    [collection.schema.fields]
  );

  const layoutSections = useMemo(
    () => buildDetailLayoutSections(collection.schema.fields, collection.layout),
    [collection.schema.fields, collection.layout]
  );

  const collectionRelations = useMemo(
    () => archive.getRelationsForCollection(collection.manifest.archiveCollectionId),
    [archive, collection.manifest.archiveCollectionId]
  );

  const referenceRelationByKey = useMemo(() => {
    const map = new Map<string, ArchiveRelation>();
    for (const rel of collectionRelations) {
      if ((rel.type === 'lookup' || rel.type === 'reference') && rel.source.fieldCode) {
        const key = rel.source.subtableCode
          ? `${rel.source.subtableCode}:${rel.source.fieldCode}`
          : rel.source.fieldCode;
        map.set(key, rel);
      }
    }
    return map;
  }, [collectionRelations]);

  const relatedRecordsRelations = useMemo(
    () => collectionRelations.filter((r) => r.type === 'relatedRecords'),
    [collectionRelations]
  );

  const actionRelations = useMemo(
    () => collectionRelations.filter((r) => r.type === 'action'),
    [collectionRelations]
  );

  const attachments = useMemo(
    () => collection.reader.getAttachmentsForRecord(record.recordId),
    [collection.reader, record.recordId]
  );

  const handlePreviewAttachment = useCallback(
    (att: StoredAttachment) => {
      onPreviewAttachment(collection.manifest.archiveCollectionId, att);
    },
    [collection.manifest.archiveCollectionId, onPreviewAttachment]
  );

  const inlineAttachments = useMemo<InlineAttachmentContext>(
    () => ({
      archive,
      archiveCollectionId: collection.manifest.archiveCollectionId,
      recordAttachments: attachments,
      onPreviewAttachment: handlePreviewAttachment,
    }),
    [archive, collection.manifest.archiveCollectionId, attachments, handlePreviewAttachment]
  );

  const attachmentsForField = (fieldCode: string, subtableCode?: string, rowId?: string) =>
    attachments.filter(
      (att) =>
        att.ownerKind === 'field' &&
        att.fieldCode === fieldCode &&
        (att.subtableCode ?? null) === (subtableCode ?? null) &&
        (att.rowId ?? null) === (rowId ?? null)
    );

  const dateTimeOptions = useMemo(
    () => ({ timezone: archive.manifest.timezone, locale: archive.manifest.locale }),
    [archive.manifest.timezone, archive.manifest.locale]
  );

  const title = getRecordSummaryTitle(
    record,
    collection.schema.fields,
    collection.schema.titleFieldCode,
    dateTimeOptions
  );
  const displayKey = getRecordDisplayKey(record, collection.schema.displayKeyFieldCode);

  const renderFieldCell = (fieldCode: string) => {
    const schema = fieldByCode.get(fieldCode);
    const fieldType = schema ? resolveFieldType(schema.type) : undefined;
    const val = record.fields[fieldCode];
    const refRel = referenceRelationByKey.get(fieldCode);
    const fieldAtts = fieldType === 'file' ? attachmentsForField(fieldCode) : [];

    return (
      <div
        key={fieldCode}
        className="flex flex-col gap-1 rounded-md border border-border bg-card p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-1">
          <span className="text-caption font-semibold text-muted-foreground">
            {schema?.label ?? fieldCode}
          </span>
          <span className="font-mono text-[11px] leading-4 text-muted-foreground">{fieldCode}</span>
        </div>

        {/* フィールド本体 */}
        {fieldType === 'rich_text' && typeof val === 'string' && val.length > 0 ? (
          <SanitizedHtml
            html={val}
            markdown={schema?.format === 'markdown'}
            inlineAttachments={inlineAttachments}
          />
        ) : fieldType === 'file' ? (
          <AttachmentList
            attachments={fieldAtts}
            onPreview={(att) => onPreviewAttachment(collection.manifest.archiveCollectionId, att)}
          />
        ) : fieldType === 'multiline_text' && typeof val === 'string' ? (
          <p className="whitespace-pre-wrap break-words text-body-sm text-foreground">
            {val || '—'}
          </p>
        ) : (
          <div
            className="break-words text-body-sm text-foreground"
            title={
              typeof val === 'string' &&
              (fieldType === 'datetime' || fieldType === 'created_at' || fieldType === 'updated_at')
                ? val
                : undefined
            }
          >
            {formatFieldPreviewText(val, schema, {
              recordFields: record.fields,
              ...dateTimeOptions,
            })}
          </div>
        )}

        {/* 参照 / ルックアップ解決状態 */}
        {refRel ? (
          <ReferenceResolutionPanel
            archive={archive}
            relation={refRel}
            record={record}
            onNavigateRecord={onNavigateRecord}
          />
        ) : null}
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-6">
      {/* ヘッダー */}
      <div className="flex flex-col gap-4">
        <div>
          <Button variant="outline" size="sm" onClick={onGoBack}>
            <ArrowLeft data-icon="inline-start" />
            {canGoBack ? '前の画面に戻る' : '一覧に戻る'}
          </Button>
        </div>
        <PageHeading
          eyebrow={`RECORD · #${displayKey}${record.revision !== null ? ` · REV. ${record.revision}` : ''}`}
          title={title}
          lead={
            <span className="tabular-nums">
              アーカイブ取得時点:{' '}
              {formatDateTimeJa(collection.manifest.finishedAt, dateTimeOptions)}
              {record.updatedAt
                ? ` / 元レコード更新: ${formatDateTimeJa(record.updatedAt, dateTimeOptions)}`
                : ''}
              {record.creatorName ? ` / 作成者: ${record.creatorName}` : ''}
            </span>
          }
          badges={<Badge variant="outline">{collection.manifest.name}</Badge>}
        />
      </div>

      {collection.manifest.status !== 'complete_for_scope' ? (
        <Alert variant="warning">
          <AlertTriangle />
          <AlertDescription>
            このコレクションは部分取得（{MESSAGES.scopeStatus[collection.manifest.status]}
            ）のため、一部のフィールドや添付が欠落している可能性があります。
          </AlertDescription>
        </Alert>
      ) : null}

      {/* フィールド本体（正規化 layout.json のグループ・行構造を反映） */}
      <div className="flex flex-col gap-4">
        {layoutSections.map((section) => {
          if (section.kind === 'row') {
            const colClass =
              section.fieldCodes.length >= 3
                ? 'grid gap-3 sm:grid-cols-2 lg:grid-cols-3'
                : section.fieldCodes.length === 2
                  ? 'grid gap-3 sm:grid-cols-2'
                  : 'grid gap-3';
            return (
              <div key={`row-${section.fieldCodes.join('-')}`} className={colClass}>
                {section.fieldCodes.map((code) => renderFieldCell(code))}
              </div>
            );
          }

          if (section.kind === 'group') {
            return (
              <Card key={`group-${section.code}`}>
                <CardHeader className="pb-4">
                  <CardTitle>{section.label}</CardTitle>
                </CardHeader>
                <CardContent className="flex flex-col gap-3">
                  {section.rows.map((r) => (
                    <div
                      key={r.fieldCodes.join('-')}
                      className={
                        r.fieldCodes.length >= 3
                          ? 'grid gap-3 sm:grid-cols-2 lg:grid-cols-3'
                          : r.fieldCodes.length === 2
                            ? 'grid gap-3 sm:grid-cols-2'
                            : 'grid gap-3'
                      }
                    >
                      {r.fieldCodes.map((code) => renderFieldCell(code))}
                    </div>
                  ))}
                </CardContent>
              </Card>
            );
          }

          // subtable（displayFields 指定時はその順を優先しつつ未指定列も末尾補完して隠蔽ゼロを維持）
          const subSchema = fieldByCode.get(section.fieldCode);
          const allSubFields = subSchema?.subtableFields ?? [];
          const orderedSubFields = (() => {
            if (!section.displayFields || section.displayFields.length === 0) {
              return allSubFields;
            }
            const byCode = new Map(allSubFields.map((sf) => [sf.code, sf]));
            const seen = new Set<string>();
            const ordered = [];
            for (const code of section.displayFields) {
              const sf = byCode.get(code);
              if (sf && !seen.has(code)) {
                seen.add(code);
                ordered.push(sf);
              }
            }
            for (const sf of allSubFields) {
              if (!seen.has(sf.code)) ordered.push(sf);
            }
            return ordered;
          })();
          const subRaw = record.fields[section.fieldCode];
          const rows = Array.isArray(subRaw) ? (subRaw as CanonicalSubtableRow[]) : [];

          return (
            <Card key={`sub-${section.fieldCode}`}>
              <CardHeader className="pb-4">
                <CardTitle className="flex items-center gap-2">
                  <Table2 className="size-5 text-muted-foreground" />
                  <span>{subSchema?.label ?? section.fieldCode}</span>
                  <Badge variant="secondary">{rows.length} 行</Badge>
                </CardTitle>
              </CardHeader>
              <CardContent>
                {rows.length === 0 ? (
                  <p className="text-body-sm text-muted-foreground">明細行はありません。</p>
                ) : (
                  <section
                    className="hr-table-wrap"
                    tabIndex={0}
                    aria-label={subSchema?.label ?? section.fieldCode}
                  >
                    <table className="hr-table">
                      <thead>
                        <tr>
                          <th scope="col" className="hr-table__num">
                            #
                          </th>
                          {orderedSubFields.map((sf) => (
                            <th key={sf.code} scope="col">
                              {sf.label}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((row, rowIdx) => {
                          const rowId = row.rowId ? String(row.rowId) : String(rowIdx + 1);
                          return (
                            <tr key={rowId}>
                              <td className="hr-table__num hr-table__mono text-muted-foreground">
                                {rowIdx + 1}
                              </td>
                              {orderedSubFields.map((sf) => {
                                const cellVal = row.fields?.[sf.code];
                                const subRefRel = referenceRelationByKey.get(
                                  `${section.fieldCode}:${sf.code}`
                                );
                                return (
                                  <td key={sf.code}>
                                    {resolveFieldType(sf.type) === 'file' ? (
                                      <AttachmentList
                                        attachments={attachmentsForField(
                                          sf.code,
                                          section.fieldCode,
                                          rowId
                                        )}
                                        onPreview={(att) =>
                                          onPreviewAttachment(
                                            collection.manifest.archiveCollectionId,
                                            att
                                          )
                                        }
                                      />
                                    ) : (
                                      <span>
                                        {formatFieldPreviewText(cellVal, sf, {
                                          recordFields: record.fields,
                                          subtableRowFields: row.fields,
                                          ...dateTimeOptions,
                                        })}
                                      </span>
                                    )}
                                    {subRefRel ? (
                                      <ReferenceResolutionPanel
                                        archive={archive}
                                        relation={subRefRel}
                                        record={record}
                                        subtableRowId={rowId}
                                        onNavigateRecord={onNavigateRecord}
                                      />
                                    ) : null}
                                  </td>
                                );
                              })}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </section>
                )}
              </CardContent>
            </Card>
          );
        })}
      </div>

      {/* フィールド外のレコード付随データ（本文・レコード添付・コメント・変更履歴） */}
      <RecordAnnotations
        archive={archive}
        collection={collection}
        record={record}
        attachments={attachments}
        timezone={archive.manifest.timezone}
        locale={archive.manifest.locale}
        onPreviewAttachment={handlePreviewAttachment}
      />

      {/* 関連レコード一覧パネル */}
      {relatedRecordsRelations.length > 0 ? (
        <div className="flex flex-col gap-4">
          <Separator />
          <h2 className="text-heading-2 text-foreground">関連レコード一覧</h2>
          {relatedRecordsRelations.map((rel) => (
            <RelatedRecordsPanel
              key={rel.id}
              archive={archive}
              relation={rel}
              sourceField={rel.source.fieldCode ? fieldByCode.get(rel.source.fieldCode) : undefined}
              sourceRecord={record}
              onNavigateRecord={onNavigateRecord}
            />
          ))}
        </div>
      ) : null}

      {/* アクション参照情報（読み取り専用） */}
      {actionRelations.length > 0 ? (
        <Card>
          <CardHeader className="pb-4">
            <CardTitle className="flex items-center gap-2">
              <Info className="size-5 text-muted-foreground" />
              アクション定義（参照情報のみ）
            </CardTitle>
            <CardDescription>
              元のシステムに設定されていた転記・連携アクションです。アーカイブは読み取り専用のため操作の再現は行いません。
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="flex flex-col divide-y divide-border border-y border-border text-body-sm">
              {actionRelations.map((act) => {
                const target = act.targets[0];
                const targetCol = target?.archiveCollectionId
                  ? archive.getCollection(target.archiveCollectionId)
                  : undefined;
                return (
                  <li
                    key={act.id}
                    className="flex flex-wrap items-center justify-between gap-2 py-3"
                  >
                    <span className="font-mono text-code text-foreground">
                      {act.label ?? act.name ?? act.source.fieldCode ?? act.id}
                    </span>
                    <span className="text-muted-foreground">
                      連携先:{' '}
                      {targetCol
                        ? `${targetCol.manifest.name} (${targetCol.manifest.archiveCollectionId})`
                        : `元コレクション #${target?.sourceCollectionId ?? '不明'}（未収録）`}
                    </span>
                  </li>
                );
              })}
            </ul>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
};

const ReferenceResolutionPanel = ({
  archive,
  relation,
  record,
  subtableRowId,
  onNavigateRecord,
}: {
  archive: OpenedArchive;
  relation: ArchiveRelation;
  record: StoredRecord;
  subtableRowId?: string;
  onNavigateRecord: (archiveCollectionId: string, recordId: string) => void;
}) => {
  const result = useMemo(
    () => resolveLookupRelation(archive, relation, record, { subtableRowId }),
    [archive, relation, record, subtableRowId]
  );

  const label = relation.type === 'lookup' ? 'ルックアップ:' : '参照:';

  return (
    <div className="mt-2 flex flex-col gap-1 border-t border-border pt-2 text-caption">
      <div className="flex flex-wrap items-center gap-1.5">
        <Link2 className="size-4 text-muted-foreground" />
        <span className="text-muted-foreground">{label}</span>
        <Badge variant={statusBadgeVariant(result.status)}>
          {MESSAGES.relationStatus[result.status]}
        </Badge>
        {result.matches.map((match) => (
          <button
            key={`${match.targetCollection.manifest.archiveCollectionId}:${match.record.recordId}`}
            type="button"
            onClick={() =>
              onNavigateRecord(
                match.targetCollection.manifest.archiveCollectionId,
                match.record.recordId
              )
            }
            className="hr-link inline-flex items-center gap-1 font-semibold"
          >
            <span>
              {match.targetCollection.manifest.name} #
              {getRecordDisplayKey(match.record, match.targetCollection.schema.displayKeyFieldCode)}{' '}
              を開く
            </span>
            <ExternalLink className="size-3" />
          </button>
        ))}
      </div>

      {result.isInferredByKey ? (
        <p className="text-caption text-muted-foreground">
          ※
          キー照合によるアーカイブ内データからの推定リンクです（取得時点のコピー済み値は変更せず表示しています）。
        </p>
      ) : null}

      {result.targetIsPartial ? (
        <p className="text-caption text-warning">
          ※ 参照先コレクションは部分取得のため、未収録のレコードが存在する可能性があります。
        </p>
      ) : null}

      {result.reason ? <p className="text-caption text-muted-foreground">{result.reason}</p> : null}

      {result.copiedValueDiffers ? (
        <div className="rounded-md border border-border bg-warning-surface p-3 text-caption text-foreground">
          <p className="font-semibold text-warning">
            取得時のコピー済み値が、参照先マスタの現在値と異なります（原データを保持しています）：
          </p>
          <ul className="mt-1 list-disc pl-4">
            {result.mappingDiffs.map((d) => (
              <li key={`${d.sourceFieldCode}-${d.targetFieldCode}`}>
                {d.sourceFieldCode}: コピー値「{d.copiedValue || '（空）'}」 / 現在マスタ「
                {d.currentTargetValue || '（空）'}」
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
};

const RelatedRecordsPanel = ({
  archive,
  relation,
  sourceField,
  sourceRecord,
  onNavigateRecord,
}: {
  archive: OpenedArchive;
  relation: ArchiveRelation;
  sourceField?: NormalizedField;
  sourceRecord: StoredRecord;
  onNavigateRecord: (archiveCollectionId: string, recordId: string) => void;
}) => {
  const result = useMemo(
    () => resolveRelatedRecordsRelation(archive, relation, sourceRecord),
    [archive, relation, sourceRecord]
  );

  const targetFields = result.targetCollection?.schema.fields ?? [];
  const targetFieldMap = new Map(targetFields.map((f) => [f.code, f]));
  const columns =
    result.displayFields.length > 0
      ? result.displayFields
      : targetFields.slice(0, 5).map((f) => f.code);
  const filterSummary = formatRelationFilterSummary(relation);

  const relationTitle =
    sourceField?.label ??
    relation.label ??
    relation.name ??
    relation.source.fieldCode ??
    relation.id;

  return (
    <Card>
      <CardHeader className="pb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex flex-wrap items-center gap-2">
            <span>{relationTitle}</span>
            <Badge variant={statusBadgeVariant(result.status)}>
              {MESSAGES.relationStatus[result.status]}
            </Badge>
            {result.status === 'resolved' || result.status === 'partial' ? (
              <Badge variant="outline" className="tabular-nums">
                {result.records.length} 件
              </Badge>
            ) : null}
          </CardTitle>
          <span className="text-body-sm text-muted-foreground">
            参照先:{' '}
            {result.targetCollection
              ? `${result.targetCollection.manifest.name} (${result.targetCollection.manifest.archiveCollectionId})`
              : `元コレクション #${relation.targets[0]?.sourceCollectionId ?? '不明'}`}
          </span>
        </div>
        {filterSummary ? (
          <CardDescription className="font-mono text-code">
            フィルター条件: {filterSummary}
          </CardDescription>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {result.reason ? (
          <Alert variant={result.status === 'inaccessible' ? 'destructive' : 'warning'}>
            <AlertTriangle />
            <div className="flex flex-col gap-1">
              <AlertDescription>{result.reason}</AlertDescription>
              {result.warning ? (
                <p className="font-mono text-code text-muted-foreground">{result.warning}</p>
              ) : null}
            </div>
          </Alert>
        ) : null}

        {!result.reason && result.warning ? (
          <Alert variant="warning">
            <AlertTriangle />
            <AlertDescription>{result.warning}</AlertDescription>
          </Alert>
        ) : null}

        {(result.status === 'resolved' || result.status === 'partial') &&
          (result.records.length === 0 ? (
            <p className="text-body-sm text-muted-foreground">
              {result.status === 'partial'
                ? '取得済みデータ内に一致レコードはありません（部分取得のため完全な0件は保証されません）。'
                : '条件に一致する関連レコードは 0 件です。'}
            </p>
          ) : (
            <section className="hr-table-wrap" tabIndex={0} aria-label={relationTitle}>
              <table className="hr-table">
                <thead>
                  <tr>
                    <th scope="col">ID</th>
                    {columns.map((code) => (
                      <th key={code} scope="col">
                        {targetFieldMap.get(code)?.label ?? code}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {result.records.map((rec) => (
                    <tr
                      key={rec.recordId}
                      onClick={() =>
                        result.targetCollection &&
                        onNavigateRecord(
                          result.targetCollection.manifest.archiveCollectionId,
                          rec.recordId
                        )
                      }
                      className="hr-table__row--link"
                    >
                      <td className="hr-table__mono whitespace-nowrap">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (result.targetCollection) {
                              onNavigateRecord(
                                result.targetCollection.manifest.archiveCollectionId,
                                rec.recordId
                              );
                            }
                          }}
                          className="hr-link focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                        >
                          #{rec.recordId}
                        </button>
                      </td>
                      {columns.map((code) => (
                        <td key={code} className="max-w-xs truncate">
                          {formatFieldPreviewText(rec.fields[code], targetFieldMap.get(code), {
                            recordFields: rec.fields,
                            timezone: archive.manifest.timezone,
                            locale: archive.manifest.locale,
                          })}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          ))}
      </CardContent>
    </Card>
  );
};
