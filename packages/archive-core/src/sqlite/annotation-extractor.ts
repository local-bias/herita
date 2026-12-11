import {
  type CanonicalComment,
  type CanonicalEntity,
  type CanonicalHistoryEntry,
  type CanonicalRecordBody,
  type CommentVisibility,
  normalizeDateTimeForIndex,
  RECORD_BODY_FORMATS,
  type RecordBodyFormat,
  resolveCommentVisibility,
} from '@herita/archive-format';

export type ExtractedCommentRow = {
  recordId: string;
  commentId: string;
  parentCommentId: string | null;
  authorId: string | null;
  authorName: string | null;
  authorJson: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  visibility: CommentVisibility | null;
  visibilityDetail: string | null;
  bodyFormat: RecordBodyFormat;
  body: string;
  mentionsJson: string | null;
  sourceRawJson: string | null;
};

export type ExtractedHistoryRow = {
  recordId: string;
  eventId: string;
  occurredAt: string | null;
  actorId: string | null;
  actorName: string | null;
  actorJson: string | null;
  kind: string;
  summary: string | null;
  changesJson: string | null;
  sourceRawJson: string | null;
};

const KNOWN_BODY_FORMATS = new Set<string>(RECORD_BODY_FORMATS);

/** 未知の本文書式は仕様どおりプレーンテキストとして扱う。 */
export const resolveBodyFormat = (format: string | null | undefined): RecordBodyFormat =>
  format && KNOWN_BODY_FORMATS.has(format) ? (format as RecordBodyFormat) : 'text';

/**
 * HTML タグを線形時間 O(N) で除去する（未閉鎖の `<` が大量に並んでもバックトラックしない）。
 */
export const stripHtmlForSearch = (html: string): string => {
  const out: string[] = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      out.push(html.slice(i));
      break;
    }
    if (lt > i) {
      out.push(html.slice(i, lt));
    }
    const gt = html.indexOf('>', lt + 1);
    if (gt === -1) {
      out.push(html.slice(lt));
      break;
    }
    out.push(' ');
    i = gt + 1;
  }
  return out
    .join('')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
};

const JSON_AST_STRUCTURAL_KEYS = new Set([
  'type',
  'nodeType',
  'markType',
  'object',
  'kind',
  'format',
  'color',
  'align',
  'layout',
  'collection',
  'occurrenceKey',
  'id',
  'localId',
  'page_id',
  'block_id',
  'database_id',
  'data_source_id',
  'workspace_id',
  'parent_id',
  'panelType',
  'accessLevel',
  'userType',
  'language',
  'created_time',
  'last_edited_time',
  'expiry_time',
]);
const ASCII_IDENTIFIER_RE = /^[A-Za-z0-9_.:+-]+$/;
const MAX_JSON_SEARCH_DEPTH = 64;
const MAX_JSON_SEARCH_PARTS = 10_000;

/**
 * ADF や Notion Blocks のような構造化 JSON 本文から、JSON キー名や AST 構造タグを除いた
 * 人間可読な文字列値のみを全文検索索引向けに抽出する。JSON として解釈できない場合は原文を返す。
 */
export const extractJsonTextForSearch = (rawJson: string): string => {
  const trimmed = rawJson.trim();
  if (trimmed.length === 0) return '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return trimmed;
  }

  const parts: string[] = [];
  const visit = (node: unknown, parentKey: string | null, depth: number): void => {
    if (depth > MAX_JSON_SEARCH_DEPTH || parts.length >= MAX_JSON_SEARCH_PARTS) return;
    if (typeof node === 'string') {
      const text = node.trim();
      if (text.length === 0) return;
      if (
        parentKey !== null &&
        JSON_AST_STRUCTURAL_KEYS.has(parentKey) &&
        ASCII_IDENTIFIER_RE.test(text)
      ) {
        return;
      }
      parts.push(text);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        if (parts.length >= MAX_JSON_SEARCH_PARTS) break;
        visit(item, parentKey, depth + 1);
      }
      return;
    }
    if (node && typeof node === 'object') {
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if (parts.length >= MAX_JSON_SEARCH_PARTS) break;
        visit(value, key, depth + 1);
      }
    }
  };

  visit(parsed, null, 0);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
};

const formatBodyContentForSearch = (format: RecordBodyFormat, content: string): string => {
  if (format === 'html') return stripHtmlForSearch(content);
  if (format === 'json') return extractJsonTextForSearch(content);
  return content.trim();
};

/** 本文を全文検索索引向けのプレーンテキストへ変換する。 */
export const bodyToSearchText = (body: CanonicalRecordBody | null | undefined): string => {
  if (!body || typeof body.content !== 'string') return '';
  return formatBodyContentForSearch(resolveBodyFormat(body.format), body.content);
};

const stringifyOptional = (value: unknown): string | null =>
  value === undefined ? null : JSON.stringify(value);

const assertUniqueIds = (recordId: string, ids: readonly string[], label: string): void => {
  const seen = new Set<string>();
  for (const id of ids) {
    if (id.length === 0) {
      throw new Error(`Record "${recordId}" has a ${label} with an empty ID.`);
    }
    if (seen.has(id)) {
      throw new Error(`Record "${recordId}" has duplicate ${label} ID "${id}".`);
    }
    seen.add(id);
  }
};

const normalizeAnnotationTimestamp = (
  value: string | null | undefined,
  stats?: { invalidTemporalValueCount: number }
): string | null => {
  if (!value) return null;
  const normalized = normalizeDateTimeForIndex(value);
  if (normalized === null) {
    if (stats) stats.invalidTemporalValueCount++;
    return value;
  }
  return normalized;
};

const stringifyEntity = (entity: CanonicalEntity | null | undefined): string | null =>
  entity ? JSON.stringify(entity) : null;

const collectEntitySearchTerms = (
  entityJson: string | null,
  fallbackName: string | null
): string[] => {
  const out: string[] = [];
  if (fallbackName) out.push(fallbackName);
  if (!entityJson) return out;
  try {
    const parsed = JSON.parse(entityJson) as Partial<CanonicalEntity>;
    for (const candidate of [parsed.name, parsed.code, parsed.email]) {
      if (typeof candidate === 'string' && candidate.length > 0 && !out.includes(candidate)) {
        out.push(candidate);
      }
    }
  } catch {
    // 破損JSONは無視
  }
  return out;
};

export const extractCommentRows = (
  recordId: string,
  comments: readonly CanonicalComment[] | undefined,
  stats?: { invalidTemporalValueCount: number }
): ExtractedCommentRow[] => {
  if (!comments || comments.length === 0) return [];
  assertUniqueIds(
    recordId,
    comments.map((c) => c.commentId),
    'comment'
  );
  return comments.map((comment) => ({
    recordId,
    commentId: comment.commentId,
    parentCommentId: comment.parentCommentId ?? null,
    authorId: comment.author?.id ?? null,
    authorName: comment.author?.name ?? null,
    authorJson: stringifyEntity(comment.author),
    createdAt: normalizeAnnotationTimestamp(comment.createdAt, stats),
    updatedAt: normalizeAnnotationTimestamp(comment.updatedAt, stats),
    visibility:
      comment.visibility !== undefined && comment.visibility !== null
        ? resolveCommentVisibility(comment.visibility)
        : null,
    visibilityDetail: comment.visibilityDetail ?? null,
    bodyFormat: resolveBodyFormat(comment.body?.format),
    body: typeof comment.body?.content === 'string' ? comment.body.content : '',
    mentionsJson:
      comment.mentions && comment.mentions.length > 0 ? JSON.stringify(comment.mentions) : null,
    sourceRawJson: stringifyOptional(comment.sourceRaw),
  }));
};

export const extractHistoryRows = (
  recordId: string,
  history: readonly CanonicalHistoryEntry[] | undefined,
  stats?: { invalidTemporalValueCount: number }
): ExtractedHistoryRow[] => {
  if (!history || history.length === 0) return [];
  assertUniqueIds(
    recordId,
    history.map((h) => h.eventId),
    'history event'
  );
  return history.map((entry) => ({
    recordId,
    eventId: entry.eventId,
    occurredAt: normalizeAnnotationTimestamp(entry.occurredAt, stats),
    actorId: entry.actor?.id ?? null,
    actorName: entry.actor?.name ?? null,
    actorJson: stringifyEntity(entry.actor),
    kind: entry.kind.length > 0 ? entry.kind : 'other',
    summary: entry.summary ?? null,
    changesJson: entry.changes && entry.changes.length > 0 ? JSON.stringify(entry.changes) : null,
    sourceRawJson: stringifyOptional(entry.sourceRaw),
  }));
};

/** コメント・変更履歴から全文検索索引向けの語を集める。 */
export const collectAnnotationSearchParts = (
  comments: readonly ExtractedCommentRow[],
  history: readonly ExtractedHistoryRow[]
): string[] => {
  const parts: string[] = [];
  for (const c of comments) {
    const text = formatBodyContentForSearch(c.bodyFormat, c.body);
    if (text.length > 0) parts.push(text);
    parts.push(...collectEntitySearchTerms(c.authorJson, c.authorName));
  }
  for (const h of history) {
    if (h.summary) parts.push(h.summary);
    parts.push(...collectEntitySearchTerms(h.actorJson, h.actorName));
  }
  return parts;
};
