import { parseHeritaAttachmentUri } from '@herita/archive-format';

/**
 * `RICH_TEXT` 向けの厳格 HTML サニタイザー。
 * - 許可する書式タグのみを残し、`<script>`, `<iframe>`, `<style>`, `on*`, 外部 `<img>` 等を完全除去する
 * - 外部通信を一切発生させないため外部画像・メディア・埋め込み要素も許可しない
 * - `allowInlineAttachments: true` の場合のみ、`herita-attachment://<attachmentId>` を指す `<img>` / `<a>` を
 *   inert な `DOMParser` 経由で安全なプレースホルダー（`data-herita-inline-img` / `data-herita-inline-link`）へ変換する
 * - `<font>` 等の無害な装飾ラッパー要素はタグのみ外して中の業務テキストを保持する
 * - ネイティブ Sanitizer API (`Element.prototype.setHTML`) がある場合は安全検証付きで優先利用し、
 *   未対応ブラウザや設定互換差・インライン添付解決時は inert な `DOMParser` ツリー再構築へフォールバックする
 */

export type SanitizeRichTextOptions = {
  /**
   * true のとき、`herita-attachment://<attachmentId>` を指す `<img>` と `<a>` を
   * ライブ DOM に `src`/`href` を出さずに `data-herita-inline-img` / `data-herita-inline-link` 要素へ変換する。
   */
  allowInlineAttachments?: boolean;
};

export const ALLOWED_RICHTEXT_ELEMENTS = [
  'p',
  'div',
  'span',
  'br',
  'hr',
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'del',
  'ins',
  'sub',
  'sup',
  'ul',
  'ol',
  'li',
  'blockquote',
  'pre',
  'code',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'a',
] as const;

const UNWRAP_FORMATTING_ELEMENTS = [
  'font',
  'center',
  'small',
  'big',
  'mark',
  'abbr',
  'section',
  'article',
  'header',
  'footer',
  'main',
  'aside',
  'figure',
  'figcaption',
] as const;

const ALLOWED_ELEMENT_SET = new Set<string>(ALLOWED_RICHTEXT_ELEMENTS);
const DROP_CONTENT_ELEMENTS = new Set<string>([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'noscript',
  'template',
  'svg',
  'math',
  'img',
  'picture',
  'video',
  'audio',
  'source',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'title',
  'head',
  'link',
  'meta',
  'base',
]);

const FORBIDDEN_SELECTOR =
  'script,style,iframe,object,embed,svg,math,img,picture,video,audio,source,form,input,link,meta,base';

export const isSafeHref = (rawHref: string): boolean => {
  const trimmed = rawHref.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed, 'https://example.invalid');
    if (!/^(https?:|mailto:)/i.test(trimmed)) {
      return false;
    }
    return (
      parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:'
    );
  } catch {
    return false;
  }
};

type SetHtmlElement = Element & {
  setHTML?: (
    input: string,
    options?: {
      sanitizer?: {
        elements?: readonly (string | { name: string; attributes?: readonly string[] })[];
        removeElements?: readonly string[];
        replaceWithChildrenElements?: readonly string[];
      };
    }
  ) => void;
};

const hardenLinksInElement = (container: Element): void => {
  const links = container.querySelectorAll('a');
  for (const link of links) {
    const href = link.getAttribute('href') ?? '';
    if (!isSafeHref(href)) {
      link.removeAttribute('href');
    } else {
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    }
  }
};

const sanitizeNodeRecursive = (
  node: Node,
  targetDoc: Document,
  allowInlineAttachments: boolean
): Node | null => {
  if (node.nodeType === Node.TEXT_NODE) {
    return targetDoc.createTextNode(node.textContent ?? '');
  }
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return null;
  }

  const el = node as Element;
  const tag = el.tagName.toLowerCase();

  // アーカイブ内インライン画像: `herita-attachment://<attachmentId>` のみ安全なプレースホルダーへ変換し、外部画像は完全除去
  if (allowInlineAttachments && tag === 'img') {
    const src = el.getAttribute('src') ?? '';
    const attachmentId = parseHeritaAttachmentUri(src);
    if (!attachmentId) {
      return null;
    }
    const alt = (el.getAttribute('alt') ?? '').trim();
    const placeholder = targetDoc.createElement('span');
    placeholder.setAttribute('data-herita-inline-img', attachmentId);
    if (alt) {
      placeholder.setAttribute('data-herita-alt', alt);
    }
    placeholder.setAttribute(
      'class',
      'inline-block rounded-sm border border-border bg-muted px-2 py-1 text-caption text-muted-foreground'
    );
    placeholder.textContent = `[画像読み込み中: ${alt || attachmentId}]`;
    return placeholder;
  }

  if (DROP_CONTENT_ELEMENTS.has(tag)) {
    return null;
  }

  // 非許可の装飾ラッパー（kintone リッチテキストが生成する <font> 等）はタグのみ外し子孫を安全に再帰展開する
  if (!ALLOWED_ELEMENT_SET.has(tag)) {
    const frag = targetDoc.createDocumentFragment();
    for (const child of el.childNodes) {
      const sanitizedChild = sanitizeNodeRecursive(child, targetDoc, allowInlineAttachments);
      if (sanitizedChild) {
        frag.appendChild(sanitizedChild);
      }
    }
    return frag;
  }

  // アーカイブ内添付リンク: `href` をライブ DOM に残さずクリックハンドラ用の `<button>` へ変換
  if (allowInlineAttachments && tag === 'a') {
    const href = el.getAttribute('href') ?? '';
    const attachmentId = parseHeritaAttachmentUri(href);
    if (attachmentId) {
      const btn = targetDoc.createElement('button');
      btn.setAttribute('type', 'button');
      btn.setAttribute('data-herita-inline-link', attachmentId);
      btn.setAttribute('class', 'hr-link inline font-semibold');
      for (const child of el.childNodes) {
        const sanitizedChild = sanitizeNodeRecursive(child, targetDoc, allowInlineAttachments);
        if (sanitizedChild) {
          btn.appendChild(sanitizedChild);
        }
      }
      if (!btn.textContent?.trim() && btn.childNodes.length === 0) {
        btn.textContent = attachmentId;
      }
      return btn;
    }
  }

  const cleanEl = targetDoc.createElement(tag);
  if (tag === 'a') {
    const href = el.getAttribute('href') ?? '';
    if (isSafeHref(href)) {
      cleanEl.setAttribute('href', href.trim());
      cleanEl.setAttribute('target', '_blank');
      cleanEl.setAttribute('rel', 'noopener noreferrer');
    }
  }

  for (const child of el.childNodes) {
    const sanitizedChild = sanitizeNodeRecursive(child, targetDoc, allowInlineAttachments);
    if (sanitizedChild) {
      cleanEl.appendChild(sanitizedChild);
    }
  }
  return cleanEl;
};

/**
 * 単一 DOM ノードを再帰的にサニタイズして安全なノードツリーを返す。
 * テストからの直接検証にも利用できる。
 */
export const sanitizeDomNode = (
  node: Node,
  targetDoc: Document,
  allowInlineAttachments = false
): Node | null => sanitizeNodeRecursive(node, targetDoc, allowInlineAttachments);

const renderWithDomParserFallback = (
  container: HTMLElement,
  rawHtml: string,
  allowInlineAttachments: boolean
): void => {
  const parser = new DOMParser();
  const parsed = parser.parseFromString(rawHtml, 'text/html');
  const fragment = container.ownerDocument.createDocumentFragment();
  for (const child of parsed.body.childNodes) {
    const sanitized = sanitizeNodeRecursive(child, container.ownerDocument, allowInlineAttachments);
    if (sanitized) {
      fragment.appendChild(sanitized);
    }
  }
  container.replaceChildren(fragment);
};

/**
 * 信頼できない HTML を対象 DOM コンテナへ安全に描画する。
 * `innerHTML` への生文字列代入は一切行わない。
 */
export const renderSanitizedRichText = (
  container: HTMLElement,
  rawHtml: string,
  options: SanitizeRichTextOptions = {}
): void => {
  const allowInlineAttachments = options.allowInlineAttachments === true;

  // インライン添付解決時は inert DOMParser 経由でのみプレースホルダー変換を行う
  if (
    !allowInlineAttachments &&
    'setHTML' in Element.prototype &&
    typeof (globalThis as { Sanitizer?: unknown }).Sanitizer === 'function'
  ) {
    try {
      const target = container as SetHtmlElement;
      const elementSpecs = ALLOWED_RICHTEXT_ELEMENTS.map((name) =>
        name === 'a' ? { name: 'a', attributes: ['href'] } : { name, attributes: [] }
      );
      target.setHTML?.(rawHtml, {
        sanitizer: {
          elements: elementSpecs,
          removeElements: [...DROP_CONTENT_ELEMENTS],
          replaceWithChildrenElements: UNWRAP_FORMATTING_ELEMENTS,
        },
      });
      // ブラウザ実装差異により禁止要素が残存していないことを防衛的に確認
      if (container.querySelector(FORBIDDEN_SELECTOR) === null) {
        hardenLinksInElement(container);
        return;
      }
    } catch {
      // 設定形式非互換時は DOMParser ベースへ安全フォールバック
    }
  }

  renderWithDomParserFallback(container, rawHtml, allowInlineAttachments);
};
