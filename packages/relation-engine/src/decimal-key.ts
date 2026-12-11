const DECIMAL_LITERAL_RE = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;

export type ParsedDecimalKey = {
  readonly negative: boolean;
  /** 正規化済み仮数部（ゼロのとき `'0'`、それ以外は先頭・末尾の 0 を除いた数字列） */
  readonly sig: string;
  /** 先頭桁の 10 のべき指数（ゼロのとき `0n`） */
  readonly exp: bigint;
  /** 同値判定用の一意な正規化文字列表現 */
  readonly canonical: string;
};

/**
 * 十進数値表記を精度を保ったまま正規化する。
 * - `"1"`, `"1.0"`, `"01.00"`, `"+1e0"` はすべて同一の表現になる
 * - `"-0"`, `"0.0"` はともに `"0"` になる
 * - `9007199254740992` と `9007199254740993` など 53bit を超える整数・小数も丸めずに区別する
 * - 16進表記 (`0x10`) や `NaN` / `Infinity` / 空文字など十進数以外は `null` を返す
 */
export const parseDecimalKey = (raw: string | number): ParsedDecimalKey | null => {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    raw = String(raw);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const match = DECIMAL_LITERAL_RE.exec(trimmed);
  if (!match) return null;

  const sign = match[1];
  const intPart = match[2] ?? '';
  const fracPart = match[3] ?? match[4] ?? '';
  const expStr = match[5];
  const rawExp = expStr !== undefined ? BigInt(expStr) : 0n;

  const allDigits = intPart + fracPart;
  let firstNonZero = -1;
  for (let i = 0; i < allDigits.length; i++) {
    if (allDigits[i] !== '0') {
      firstNonZero = i;
      break;
    }
  }
  if (firstNonZero === -1) {
    return { negative: false, sig: '0', exp: 0n, canonical: '0' };
  }

  let lastNonZero = allDigits.length - 1;
  while (lastNonZero > firstNonZero && allDigits[lastNonZero] === '0') {
    lastNonZero--;
  }

  const sig = allDigits.slice(firstNonZero, lastNonZero + 1);
  const exp = BigInt(intPart.length - 1 - firstNonZero) + rawExp;
  const negative = sign === '-';
  const canonical = `${negative ? '-' : ''}${sig}e${exp.toString()}`;
  return { negative, sig, exp, canonical };
};

/**
 * 数値キーを任意精度の正規化十進表現へ変換する。十進数として解釈不能な値は `null`。
 */
export const normalizeDecimalKey = (raw: string | number): string | null =>
  parseDecimalKey(raw)?.canonical ?? null;

/**
 * 2 つの正規化済み十進数を任意精度で大小比較する（`-1 | 0 | 1`）。
 */
export const compareParsedDecimalKeys = (a: ParsedDecimalKey, b: ParsedDecimalKey): number => {
  const aZero = a.sig === '0';
  const bZero = b.sig === '0';
  if (aZero && bZero) return 0;
  if (aZero) return b.negative ? 1 : -1;
  if (bZero) return a.negative ? -1 : 1;
  if (a.negative !== b.negative) return a.negative ? -1 : 1;

  let magCmp: number;
  if (a.exp !== b.exp) {
    magCmp = a.exp < b.exp ? -1 : 1;
  } else if (a.sig === b.sig) {
    magCmp = 0;
  } else {
    magCmp = a.sig < b.sig ? -1 : 1;
  }
  return a.negative ? -magCmp : magCmp;
};
