import type {
  RelationFilterExpr,
  RelationFilterScalar,
  RelationSortClause,
  SourceFilterMeta,
} from '@herita/archive-format';

// kintone クエリ文字列 → herita 構造化 AST 変換。
// `$id` 等のフィールドコードは変換せずそのまま用いる（主キーは schema.json の `record_id` 型フィールドで表す）。

type Token =
  | { type: 'ident'; value: string }
  | { type: 'string'; value: string }
  | { type: 'number'; value: string }
  | { type: 'op'; value: string }
  | { type: 'lparen' }
  | { type: 'rparen' }
  | { type: 'comma' }
  | { type: 'eof' };

const DECIMAL_LITERAL_RE = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;

const normalizeDecimalLiteral = (raw: string): string | null => {
  const match = DECIMAL_LITERAL_RE.exec(raw.trim());
  if (!match) return null;
  const sign = match[1];
  const intPart = match[2] ?? '';
  const fracPart = match[3] ?? match[4] ?? '';
  const rawExp = match[5] !== undefined ? BigInt(match[5]) : 0n;
  const allDigits = intPart + fracPart;
  let firstNonZero = -1;
  for (let i = 0; i < allDigits.length; i++) {
    if (allDigits[i] !== '0') {
      firstNonZero = i;
      break;
    }
  }
  if (firstNonZero === -1) return '0';
  let lastNonZero = allDigits.length - 1;
  while (lastNonZero > firstNonZero && allDigits[lastNonZero] === '0') {
    lastNonZero--;
  }
  const sig = allDigits.slice(firstNonZero, lastNonZero + 1);
  const exp = BigInt(intPart.length - 1 - firstNonZero) + rawExp;
  return `${sign === '-' ? '-' : ''}${sig}e${exp.toString()}`;
};

const isIdentStart = (ch: string): boolean =>
  /[A-Za-z_$\u3001-\u9FFF\uF900-\uFAFF\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A\uFF66-\uFF9F]/.test(
    ch
  );
const isIdentPart = (ch: string): boolean =>
  /[A-Za-z0-9_$\u3001-\u9FFF\uF900-\uFAFF\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A\uFF66-\uFF9F]/.test(
    ch
  );

const tokenizeKintoneQuery = (
  input: string
): { ok: true; tokens: Token[] } | { ok: false; detail: string } => {
  const tokens: Token[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen' });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'comma' });
      i++;
      continue;
    }
    const two = input.slice(i, i + 2);
    if (two === '!=' || two === '<=' || two === '>=') {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }
    if (ch === '=' || ch === '<' || ch === '>') {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let str = '';
      let closed = false;
      while (i < input.length) {
        const c = input[i]!;
        if (c === '\\' && i + 1 < input.length) {
          str += input[i + 1]!;
          i += 2;
          continue;
        }
        if (c === quote) {
          i++;
          closed = true;
          break;
        }
        str += c;
        i++;
      }
      if (!closed) {
        return { ok: false, detail: '文字列リテラルが閉じられていません。' };
      }
      tokens.push({ type: 'string', value: str });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '-' && i + 1 < input.length && /[0-9]/.test(input[i + 1]!))) {
      let numStr = ch;
      i++;
      while (i < input.length && /[0-9.]/.test(input[i]!)) {
        numStr += input[i]!;
        i++;
      }
      tokens.push({ type: 'number', value: numStr });
      continue;
    }
    if (isIdentStart(ch)) {
      let ident = ch;
      i++;
      while (i < input.length && isIdentPart(input[i]!)) {
        ident += input[i]!;
        i++;
      }
      tokens.push({ type: 'ident', value: ident });
      continue;
    }
    return { ok: false, detail: `未対応の文字 "${ch}" が含まれています。` };
  }

  tokens.push({ type: 'eof' });
  return { ok: true, tokens };
};

class KintoneFilterParser {
  readonly #tokens: Token[];
  #pos = 0;

  constructor(tokens: Token[]) {
    this.#tokens = tokens;
  }

  #peek(offset = 0): Token {
    return this.#tokens[this.#pos + offset] ?? { type: 'eof' };
  }

  #advance(): Token {
    const tok = this.#peek();
    if (tok.type !== 'eof') this.#pos++;
    return tok;
  }

  parse(): RelationFilterExpr | null {
    if (this.#peek().type === 'eof') return null;
    const expr = this.#parseOr();
    if (this.#peek().type !== 'eof') {
      throw new Error(`予期しないトークンが末尾に残っています (${this.#peek().type})。`);
    }
    return expr;
  }

  #parseOr(): RelationFilterExpr {
    const conditions: RelationFilterExpr[] = [this.#parseAnd()];
    while (
      this.#peek().type === 'ident' &&
      (this.#peek() as { value: string }).value.toLowerCase() === 'or'
    ) {
      this.#advance();
      conditions.push(this.#parseAnd());
    }
    return conditions.length === 1 ? conditions[0]! : { op: 'or', conditions };
  }

  #parseAnd(): RelationFilterExpr {
    const conditions: RelationFilterExpr[] = [this.#parsePrimary()];
    while (
      this.#peek().type === 'ident' &&
      (this.#peek() as { value: string }).value.toLowerCase() === 'and'
    ) {
      this.#advance();
      conditions.push(this.#parsePrimary());
    }
    return conditions.length === 1 ? conditions[0]! : { op: 'and', conditions };
  }

  #parsePrimary(): RelationFilterExpr {
    if (this.#peek().type === 'lparen') {
      this.#advance();
      const inner = this.#parseOr();
      if (this.#peek().type !== 'rparen') {
        throw new Error('閉じ括弧 ")" が不足しています。');
      }
      this.#advance();
      return inner;
    }

    const fieldTok = this.#advance();
    if (fieldTok.type !== 'ident') {
      throw new Error('フィールドコードが必要です。');
    }
    const fieldCode = fieldTok.value;
    const opTok = this.#advance();

    if (opTok.type === 'op') {
      const scalar = this.#parseScalar();
      if (scalar === '' && opTok.value === '=') return { op: 'is_empty', fieldCode };
      if (scalar === '' && opTok.value === '!=') return { op: 'is_not_empty', fieldCode };
      const opMap: Record<string, 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte'> = {
        '=': 'eq',
        '!=': 'neq',
        '<': 'lt',
        '<=': 'lte',
        '>': 'gt',
        '>=': 'gte',
      };
      const mapped = opMap[opTok.value];
      if (!mapped) throw new Error(`未対応の演算子 "${opTok.value}" です。`);
      return { op: mapped, fieldCode, value: scalar };
    }

    if (opTok.type === 'ident') {
      const lower = opTok.value.toLowerCase();
      if (lower === 'in') {
        return { op: 'in', fieldCode, value: this.#parseList() };
      }
      if (lower === 'like') {
        return { op: 'contains', fieldCode, value: this.#parseScalar() };
      }
      if (lower === 'not') {
        const next = this.#advance();
        if (next.type === 'ident') {
          const nextLower = next.value.toLowerCase();
          if (nextLower === 'in') return { op: 'not_in', fieldCode, value: this.#parseList() };
          if (nextLower === 'like') {
            return { op: 'not_contains', fieldCode, value: this.#parseScalar() };
          }
        }
        throw new Error('未対応の "not" 演算子です。');
      }
      throw new Error(`未対応の演算子 "${opTok.value}" です。`);
    }

    throw new Error('比較演算子が必要です。');
  }

  #parseScalar(): RelationFilterScalar {
    const tok = this.#peek();
    if (tok.type === 'string') {
      this.#advance();
      return tok.value;
    }
    if (tok.type === 'number') {
      this.#advance();
      const normalized = normalizeDecimalLiteral(tok.value);
      if (normalized === null) {
        throw new Error(`数値リテラルが不正です: ${tok.value}`);
      }
      // IEEE 754 倍精度へ変換しても精度が失われない場合のみ number とし、丸め・超過が生じる場合は厳密な文字列表現を保持する
      const num = Number(tok.value);
      if (Number.isFinite(num) && normalizeDecimalLiteral(String(num)) === normalized) {
        return num === 0 ? 0 : num;
      }
      return tok.value;
    }
    if (tok.type === 'ident') {
      if (this.#peek(1).type === 'lparen') {
        throw new Error(`動的関数 ${tok.value}() はアーカイブの静的評価に対応していません。`);
      }
      throw new Error(`動的な識別子 "${tok.value}" の評価には対応していません。`);
    }
    throw new Error('比較対象の値が不正です。');
  }

  #parseList(): RelationFilterScalar[] {
    if (this.#peek().type !== 'lparen') {
      throw new Error('リスト演算子の右辺は括弧リスト "(...)" が必要です。');
    }
    this.#advance();
    const items: RelationFilterScalar[] = [];
    if (this.#peek().type !== 'rparen') {
      items.push(this.#parseScalar());
      while (this.#peek().type === 'comma') {
        this.#advance();
        items.push(this.#parseScalar());
      }
    }
    if (this.#peek().type !== 'rparen') {
      throw new Error('リストの閉じ括弧 ")" が不足しています。');
    }
    this.#advance();
    return items;
  }
}

/**
 * kintone の `filterCond` 文字列を herita の構造化 `RelationFilterExpr` と `SourceFilterMeta` へ変換する。
 * `TODAY()`・`LOGINUSER()` 等の動的関数や未対応演算子を含む場合は `sourceFilter.evaluable = false` を返す。
 */
export const parseKintoneFilterToRelationFilter = (
  filterCond: string | null | undefined
): { filter?: RelationFilterExpr; sourceFilter?: SourceFilterMeta } => {
  const trimmed = filterCond?.trim() ?? '';
  if (trimmed.length === 0) {
    return {};
  }

  const tokenized = tokenizeKintoneQuery(trimmed);
  if (!tokenized.ok) {
    return {
      sourceFilter: {
        dialect: 'kintone',
        expression: trimmed,
        evaluable: false,
        unsupportedReason: tokenized.detail,
      },
    };
  }

  try {
    const ast = new KintoneFilterParser(tokenized.tokens).parse();
    return {
      ...(ast ? { filter: ast } : {}),
      sourceFilter: {
        dialect: 'kintone',
        expression: trimmed,
        evaluable: true,
      },
    };
  } catch (error) {
    return {
      sourceFilter: {
        dialect: 'kintone',
        expression: trimmed,
        evaluable: false,
        unsupportedReason: error instanceof Error ? error.message : String(error),
      },
    };
  }
};

/**
 * kintone のソート文字列（例: `"created_at desc, $id asc"`）を herita の `RelationSortClause[]` へ変換する。
 */
export const parseKintoneSortToRelationSort = (
  sortStr: string | null | undefined
): RelationSortClause[] => {
  const trimmed = sortStr?.trim() ?? '';
  if (!trimmed) return [];

  const clauses: RelationSortClause[] = [];
  for (const part of trimmed.split(',')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const fieldCode = tokens[0]!;
    const dirRaw = tokens[1]?.toLowerCase();
    const direction: 'asc' | 'desc' = dirRaw === 'asc' ? 'asc' : 'desc';
    clauses.push({ fieldCode, direction });
  }
  return clauses;
};
