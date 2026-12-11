import { parseHeritaAttachmentUri } from '@herita/archive-format';
import { isSafeHref } from './html-sanitizer.ts';

const escapeHtml = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/**
 * テキスト部分のインライン書式（太字・斜体・取り消し線）を適用する。
 * 入力はすでに HTML エスケープ済みであることを前提とする。
 */
const applyTextFormatting = (escaped: string): string => {
  let out = escaped;
  // 太字: **text** または __text__（単語内の snake_case は誤爆させない）
  out = out.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^\w])__([^_\n]+?)__(?=[^\w]|$)/g, '$1<strong>$2</strong>');
  // 取り消し線: ~~text~~
  out = out.replace(/~~([^~\n]+?)~~/g, '<del>$1</del>');
  // 斜体: *text* または _text_
  out = out.replace(/\*([^*\n]+?)\*/g, '<em>$1</em>');
  out = out.replace(/(^|[^\w])_([^_\n]+?)_(?=[^\w]|$)/g, '$1<em>$2</em>');
  return out;
};

/**
 * 1 行（インラインコード以外の区間）から `![alt](url)` と `[label](url)` を線形走査で展開し、
 * それ以外の文字はすべて HTML エスケープしてからインライン書式を適用する。
 */
const renderLinksAndFormatting = (segment: string): string => {
  let out = '';
  let textStart = 0;
  let i = 0;

  const flushText = (end: number) => {
    if (end > textStart) {
      out += applyTextFormatting(escapeHtml(segment.slice(textStart, end)));
    }
  };

  const lastLinkBoundary = segment.lastIndexOf('](');
  if (lastLinkBoundary === -1) {
    flushText(segment.length);
    return out;
  }

  while (i < segment.length) {
    const isImage = segment[i] === '!' && segment[i + 1] === '[';
    const isLink = segment[i] === '[';
    if (!isImage && !isLink) {
      i++;
      continue;
    }

    const labelStart = isImage ? i + 2 : i + 1;
    const labelEnd = segment.indexOf(']', labelStart);
    if (labelEnd === -1 || labelEnd > lastLinkBoundary) {
      // 以降にリンク終端 `](` が存在しないため、残りはすべて通常テキストとして終了する（O(N) 保証）
      break;
    }
    if (segment[labelEnd + 1] !== '(') {
      // i〜labelEnd 間の任意の `[` は同一の labelEnd にしか到達せずリンクにならないため一括スキップする
      i = labelEnd + 1;
      continue;
    }

    const urlStart = labelEnd + 2;
    const urlEnd = segment.indexOf(')', urlStart);
    if (urlEnd === -1) {
      // 以降に `)` が存在しないため終了する
      break;
    }

    const rawLabel = segment.slice(labelStart, labelEnd);
    const rawUrl = segment.slice(urlStart, urlEnd).trim();
    const isAttachmentUri = parseHeritaAttachmentUri(rawUrl) !== null;
    const isExternalSafe = !isAttachmentUri && isSafeHref(rawUrl);

    flushText(i);

    if (isImage) {
      const escapedAlt = escapeHtml(rawLabel);
      if (isAttachmentUri) {
        // インライン画像は後段の HTML サニタイザーが安全なプレースホルダーへ変換する
        out += `<img src="${escapeHtml(rawUrl)}" alt="${escapedAlt}">`;
      } else if (isExternalSafe) {
        // 外部画像はネットワーク通信を一切発生させないためクリック専用のリンクへ置換する
        out += `<a href="${escapeHtml(rawUrl)}">[画像: ${escapedAlt || '外部画像'}]</a>`;
      } else {
        out += `[画像: ${escapedAlt || '外部画像'}]`;
      }
    } else {
      const formattedLabel = applyTextFormatting(escapeHtml(rawLabel));
      if (isAttachmentUri || isExternalSafe) {
        out += `<a href="${escapeHtml(rawUrl)}">${formattedLabel || escapeHtml(rawUrl)}</a>`;
      } else {
        out += formattedLabel;
      }
    }

    i = urlEnd + 1;
    textStart = i;
  }

  flushText(segment.length);
  return out;
};

/**
 * インライン要素（インラインコード・画像・リンク・太字・斜体・取り消し線）を安全な HTML 文字列へ変換する。
 */
const renderInlineMarkdown = (raw: string): string => {
  let out = '';
  let cursor = 0;

  while (cursor < raw.length) {
    const tickStart = raw.indexOf('`', cursor);
    if (tickStart === -1) {
      out += renderLinksAndFormatting(raw.slice(cursor));
      break;
    }
    const tickEnd = raw.indexOf('`', tickStart + 1);
    if (tickEnd === -1) {
      out += renderLinksAndFormatting(raw.slice(cursor));
      break;
    }
    if (tickStart > cursor) {
      out += renderLinksAndFormatting(raw.slice(cursor, tickStart));
    }
    out += `<code>${escapeHtml(raw.slice(tickStart + 1, tickEnd))}</code>`;
    cursor = tickEnd + 1;
  }

  return out;
};

const HEADING_RE = /^(#{1,6})\s+(.+)$/;
const HR_RE = /^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const UL_ITEM_RE = /^\s*[-*+]\s+(.*)$/;
const OL_ITEM_RE = /^\s*\d+\.\s+(.*)$/;
const BLOCKQUOTE_RE = /^\s*>\s?(.*)$/;
const FENCE_RE = /^\s*```/;

/**
 * 信頼できない Markdown 文字列を依存ライブラリなしで安全な HTML 文字列へ変換する。
 * - 生 HTML タグは変換前に必ずエスケープされるため、Markdown 内の `<script>` 等はリテラル文字列になる
 * - 外部画像 `![alt](https://...)` は自動読み込みを防ぐため `<img>` を生成せずリンク表現へ落とす
 * - アーカイブ内添付 `![alt](herita-attachment://<id>)` は後段の `renderSanitizedRichText` でプレースホルダー化される
 * - 出力は必ず `renderSanitizedRichText` を通して DOM へ反映すること（多層防御）
 */
export const renderMarkdownToSafeHtml = (markdown: string): string => {
  const normalized = markdown.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const blocks: string[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';

    if (line.trim() === '') {
      i++;
      continue;
    }

    // フェンスコードブロック
    if (FENCE_RE.test(line)) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !FENCE_RE.test(lines[i] ?? '')) {
        codeLines.push(lines[i] ?? '');
        i++;
      }
      if (i < lines.length) i++; // 閉じフェンスを消費
      blocks.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      continue;
    }

    // 見出し
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const content = headingMatch[2]!.replace(/\s+#+\s*$/, '');
      blocks.push(`<h${level}>${renderInlineMarkdown(content)}</h${level}>`);
      i++;
      continue;
    }

    // 水平線
    if (HR_RE.test(line)) {
      blocks.push('<hr>');
      i++;
      continue;
    }

    // 引用ブロック
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && BLOCKQUOTE_RE.test(lines[i] ?? '')) {
        const m = BLOCKQUOTE_RE.exec(lines[i] ?? '');
        quoteLines.push(renderInlineMarkdown(m?.[1] ?? ''));
        i++;
      }
      blocks.push(`<blockquote><p>${quoteLines.join('<br>')}</p></blockquote>`);
      continue;
    }

    // 箇条書きリスト
    if (UL_ITEM_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length && UL_ITEM_RE.test(lines[i] ?? '')) {
        const m = UL_ITEM_RE.exec(lines[i] ?? '');
        items.push(`<li>${renderInlineMarkdown(m?.[1] ?? '')}</li>`);
        i++;
      }
      blocks.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // 番号付きリスト
    if (OL_ITEM_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length && OL_ITEM_RE.test(lines[i] ?? '')) {
        const m = OL_ITEM_RE.exec(lines[i] ?? '');
        items.push(`<li>${renderInlineMarkdown(m?.[1] ?? '')}</li>`);
        i++;
      }
      blocks.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // 通常段落
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? '').trim() !== '' &&
      !FENCE_RE.test(lines[i] ?? '') &&
      !HEADING_RE.test(lines[i] ?? '') &&
      !HR_RE.test(lines[i] ?? '') &&
      !BLOCKQUOTE_RE.test(lines[i] ?? '') &&
      !UL_ITEM_RE.test(lines[i] ?? '') &&
      !OL_ITEM_RE.test(lines[i] ?? '')
    ) {
      paraLines.push(renderInlineMarkdown(lines[i] ?? ''));
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push(`<p>${paraLines.join('<br>')}</p>`);
    }
  }

  return blocks.join('\n');
};
