import type {
  LoadedArchiveCollection,
  OpenedArchive,
  StoredAttachment,
  StoredComment,
  StoredHistoryEntry,
  StoredRecord,
} from '@herita/archive-core';
import type { CanonicalRecordBody, NormalizedField } from '@herita/archive-format';
import { FileText, History, MessageSquare, Paperclip } from 'lucide-react';
import { useMemo } from 'react';
import { AttachmentList } from '@/components/attachment-list.tsx';
import { type InlineAttachmentContext, SanitizedHtml } from '@/components/sanitized-html.tsx';
import { Badge } from '@/components/ui/badge.tsx';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card.tsx';
import { formatDateTimeJa, formatFieldPreviewText } from '@/lib/field-format.ts';

const HISTORY_KIND_LABELS: Record<string, string> = {
  created: '作成',
  updated: '更新',
  deleted: '削除',
  restored: '復元',
  status_changed: 'ステータス変更',
  assigned: '担当変更',
  commented: 'コメント',
  other: 'その他',
};

/**
 * レコード本文を書式に応じて安全に表示する。
 * HTML・Markdown は厳格サニタイズ＋同一レコード境界のインライン添付解決を行う。
 */
const RecordBodyView = ({
  body,
  inlineAttachments,
}: {
  body: CanonicalRecordBody;
  inlineAttachments: InlineAttachmentContext;
}) => {
  if (body.format === 'html') {
    return <SanitizedHtml html={body.content} inlineAttachments={inlineAttachments} />;
  }
  if (body.format === 'markdown') {
    return <SanitizedHtml html={body.content} markdown inlineAttachments={inlineAttachments} />;
  }
  if (body.format === 'json') {
    let pretty = body.content;
    try {
      pretty = JSON.stringify(JSON.parse(body.content), null, 2);
    } catch {
      // JSON として解釈できない場合は原文のまま表示する
    }
    return (
      <pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-code text-foreground">
        {pretty}
      </pre>
    );
  }
  return (
    <p className="whitespace-pre-wrap break-words text-body-sm text-foreground">{body.content}</p>
  );
};

const CommentVisibilityBadge = ({
  visibility,
  detail,
}: {
  visibility: StoredComment['visibility'];
  detail: StoredComment['visibilityDetail'];
}) => {
  if (!visibility) return null;
  if (visibility === 'internal') {
    return <Badge variant="warning">{detail ? `社内メモ (${detail})` : '社内メモ'}</Badge>;
  }
  if (visibility === 'restricted') {
    return <Badge variant="warning">{detail ? `閲覧制限 (${detail})` : '閲覧制限'}</Badge>;
  }
  if (visibility === 'public') {
    return <Badge variant="outline">{detail ? `公開 (${detail})` : '公開'}</Badge>;
  }
  return <Badge variant="secondary">{detail ? `公開区分不明 (${detail})` : '公開区分不明'}</Badge>;
};

const CommentItem = ({
  comment,
  attachments,
  inlineAttachments,
  isReply,
  timezone,
  locale,
  onPreview,
}: {
  comment: StoredComment;
  attachments: readonly StoredAttachment[];
  inlineAttachments: InlineAttachmentContext;
  isReply: boolean;
  timezone?: string;
  locale?: string;
  onPreview: (attachment: StoredAttachment) => void;
}) => (
  <li className={`flex flex-col gap-2 py-3 ${isReply ? 'ml-6 border-l border-border pl-4' : ''}`}>
    <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
      <span
        className="font-semibold text-foreground"
        title={comment.author?.email ?? comment.author?.code ?? undefined}
      >
        {comment.authorName ?? comment.authorId ?? '（不明なユーザー）'}
      </span>
      <CommentVisibilityBadge visibility={comment.visibility} detail={comment.visibilityDetail} />
      <span className="tabular-nums">
        {formatDateTimeJa(comment.createdAt, { timezone, locale })}
      </span>
      {comment.mentions.length > 0 ? (
        <span>宛先: {comment.mentions.map((m) => m.name ?? m.code ?? m.id).join(', ')}</span>
      ) : null}
    </div>
    <RecordBodyView body={comment.body} inlineAttachments={inlineAttachments} />
    {attachments.length > 0 ? (
      <AttachmentList attachments={attachments} onPreview={onPreview} />
    ) : null}
  </li>
);

const HistoryItem = ({
  entry,
  fieldByCode,
  timezone,
  locale,
}: {
  entry: StoredHistoryEntry;
  fieldByCode: ReadonlyMap<string, NormalizedField>;
  timezone?: string;
  locale?: string;
}) => {
  const changeByFieldCode = new Map(entry.changes.map((c) => [c.fieldCode, c]));
  return (
    <li className="flex flex-col gap-1 py-3 text-body-sm">
      <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
        <Badge variant="outline">{HISTORY_KIND_LABELS[entry.kind] ?? entry.kind}</Badge>
        <span className="tabular-nums">
          {formatDateTimeJa(entry.occurredAt, { timezone, locale })}
        </span>
        {(entry.actorName ?? entry.actorId) ? (
          <span>{entry.actorName ?? entry.actorId}</span>
        ) : null}
      </div>
      {entry.summary ? <p className="text-foreground">{entry.summary}</p> : null}
      {entry.changes.length > 0 ? (
        <ul className="list-disc pl-5 text-caption text-muted-foreground">
          {entry.changes.map((change, index) => {
            const field = fieldByCode.get(change.fieldCode);
            // 過去履歴の金額へ最新スナップショットの通貨を誤付与しないよう、同一イベント内の通貨変更のみ参照する
            const currRefCode = field?.currencyFieldCode;
            const currChange = currRefCode ? changeByFieldCode.get(currRefCode) : undefined;
            const beforeFields =
              currRefCode && currChange?.before !== undefined
                ? { [currRefCode]: currChange.before }
                : undefined;
            const afterFields =
              currRefCode && currChange?.after !== undefined
                ? { [currRefCode]: currChange.after }
                : undefined;
            return (
              // 1 イベント内で同一フィールドの変更が複数ありうるため、位置を含めて key を一意にする
              <li key={`${change.fieldCode}:${index}`}>
                {field?.label ?? change.fieldCode}:{' '}
                {formatFieldPreviewText(change.before, field, {
                  ...(beforeFields ? { recordFields: beforeFields } : {}),
                  timezone,
                  locale,
                })}{' '}
                →{' '}
                {formatFieldPreviewText(change.after, field, {
                  ...(afterFields ? { recordFields: afterFields } : {}),
                  timezone,
                  locale,
                })}
              </li>
            );
          })}
        </ul>
      ) : null}
    </li>
  );
};

/**
 * フィールドに属さないレコード付随データ（本文・レコード添付・コメント・変更履歴）を表示する。
 */
export const RecordAnnotations = ({
  archive,
  collection,
  record,
  attachments,
  timezone,
  locale,
  onPreviewAttachment,
}: {
  archive: OpenedArchive;
  collection: LoadedArchiveCollection;
  record: StoredRecord;
  attachments: readonly StoredAttachment[];
  timezone?: string;
  locale?: string;
  onPreviewAttachment: (attachment: StoredAttachment) => void;
}) => {
  const comments = useMemo(
    () => collection.reader.getCommentsForRecord(record.recordId),
    [collection.reader, record.recordId]
  );
  const history = useMemo(
    () => collection.reader.getHistoryForRecord(record.recordId),
    [collection.reader, record.recordId]
  );
  const fieldByCode = useMemo(
    () => new Map(collection.schema.fields.map((f) => [f.code, f])),
    [collection.schema.fields]
  );
  const inlineAttachments = useMemo<InlineAttachmentContext>(
    () => ({
      archive,
      archiveCollectionId: collection.manifest.archiveCollectionId,
      recordAttachments: attachments,
      onPreviewAttachment,
    }),
    [archive, collection.manifest.archiveCollectionId, attachments, onPreviewAttachment]
  );
  const bodyAttachments = attachments.filter((att) => att.ownerKind === 'body');
  const recordAttachments = attachments.filter(
    (att) => att.ownerKind === 'record' || (!record.body && att.ownerKind === 'body')
  );
  const commentAttachments = (commentId: string) =>
    attachments.filter((att) => att.ownerKind === 'comment' && att.ownerId === commentId);
  const commentIds = new Set(comments.map((c) => c.commentId));

  return (
    <>
      {record.body ? (
        <Card>
          <CardHeader className="pb-4">
            <CardTitle className="flex items-center gap-2">
              <FileText className="size-5 text-muted-foreground" />
              本文
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <RecordBodyView body={record.body} inlineAttachments={inlineAttachments} />
            {bodyAttachments.length > 0 ? (
              <div className="flex flex-col gap-2 border-t border-border pt-3">
                <span className="text-caption font-semibold text-muted-foreground">
                  本文の添付ファイル
                </span>
                <AttachmentList attachments={bodyAttachments} onPreview={onPreviewAttachment} />
              </div>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      {recordAttachments.length > 0 ? (
        <Card>
          <CardHeader className="pb-4">
            <CardTitle className="flex items-center gap-2">
              <Paperclip className="size-5 text-muted-foreground" />
              レコードの添付ファイル
            </CardTitle>
            <CardDescription>
              どのフィールドにも属さず、レコードに直接紐づく添付です。
            </CardDescription>
          </CardHeader>
          <CardContent>
            <AttachmentList attachments={recordAttachments} onPreview={onPreviewAttachment} />
          </CardContent>
        </Card>
      ) : null}

      {comments.length > 0 ? (
        <Card>
          <CardHeader className="pb-4">
            <CardTitle className="flex items-center gap-2">
              <MessageSquare className="size-5 text-muted-foreground" />
              コメント
              <Badge variant="secondary">{comments.length} 件</Badge>
            </CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="flex flex-col divide-y divide-border">
              {comments.map((comment) => (
                <CommentItem
                  key={comment.commentId}
                  comment={comment}
                  attachments={commentAttachments(comment.commentId)}
                  inlineAttachments={inlineAttachments}
                  isReply={
                    comment.parentCommentId !== null && commentIds.has(comment.parentCommentId)
                  }
                  timezone={timezone}
                  locale={locale}
                  onPreview={onPreviewAttachment}
                />
              ))}
            </ul>
          </CardContent>
        </Card>
      ) : null}

      {history.length > 0 ? (
        <Card>
          <CardHeader className="pb-4">
            <CardTitle className="flex items-center gap-2">
              <History className="size-5 text-muted-foreground" />
              変更履歴
              <Badge variant="secondary">{history.length} 件</Badge>
            </CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="flex flex-col divide-y divide-border">
              {history.map((entry) => (
                <HistoryItem
                  key={entry.eventId}
                  entry={entry}
                  fieldByCode={fieldByCode}
                  timezone={timezone}
                  locale={locale}
                />
              ))}
            </ul>
          </CardContent>
        </Card>
      ) : null}
    </>
  );
};
