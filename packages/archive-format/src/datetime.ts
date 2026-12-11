/**
 * 日付・時刻・日時値の正規化規則（仕様 §4「日時値の規則」の正本実装）。
 * - `datetime` / `created_at` / `updated_at`: RFC 3339（タイムゾーンオフセットまたは `Z` 必須）。
 *   索引・比較用には UTC の `YYYY-MM-DDTHH:mm:ss.sssZ` へ正規化する。
 * - `date`: `YYYY-MM-DD`（タイムゾーンを持たない暦日）。
 * - `time`: `HH:MM[:SS[.fff]]`（タイムゾーンを持たない壁時計時刻）。索引用には `HH:MM:SS[.fff]` へ正規化する。
 * 書き込み側は RFC 3339 で出力しなければならない。読み取り・索引側は区切りの空白や
 * コロンなしオフセット（`+0900`）も寛容に受け付ける。
 */

const DATETIME_RE =
  /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?([Zz]|([+-])(\d{2}):?(\d{2}))$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?$/;

const MAX_HOUR = 23;
const MAX_MINUTE_OR_SECOND = 59;

const isValidClock = (hour: number, minute: number, second: number): boolean =>
  hour <= MAX_HOUR && minute <= MAX_MINUTE_OR_SECOND && second <= MAX_MINUTE_OR_SECOND;

/**
 * RFC 3339 日時文字列を UTC ISO 8601 文字列へ正規化する。オフセットのない値・不正な値は `null`。
 * 存在しない暦日（`02-30` 等）・`24:00`・閏秒 `:60`・範囲外のオフセットは繰り上げずに不正値として扱う。
 */
export const normalizeDateTimeForIndex = (value: string): string | null => {
  const match = DATETIME_RE.exec(value.trim());
  if (!match) return null;
  const [, datePart, hh, mm, ss, fraction, offsetRaw, sign, offHh, offMm] = match;
  if (normalizeDateForIndex(datePart!) === null) return null;
  if (!isValidClock(Number(hh), Number(mm), ss !== undefined ? Number(ss) : 0)) return null;
  let offset = 'Z';
  if (sign !== undefined) {
    if (!isValidClock(Number(offHh), Number(offMm), 0)) return null;
    offset = `${sign}${offHh}:${offMm}`;
  } else if (offsetRaw !== 'Z' && offsetRaw !== 'z') {
    return null;
  }
  const parsed = new Date(`${datePart}T${hh}:${mm}:${ss ?? '00'}${fraction ?? ''}${offset}`);
  if (Number.isNaN(parsed.getTime())) return null;
  const utcYear = parsed.getUTCFullYear();
  if (utcYear < 0 || utcYear > 9999) return null;
  const iso = parsed.toISOString();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(iso)) return null;
  return iso;
};

/**
 * `YYYY-MM-DD` 形式の暦日を検証する。不正な値は `null`。
 */
export const normalizeDateForIndex = (value: string): string | null => {
  const trimmed = value.trim();
  const match = DATE_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  probe.setUTCHours(0, 0, 0, 0);
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return trimmed;
};

/**
 * `HH:MM[:SS[.fff]]` 形式の時刻を `HH:MM:SS[.fff]` へ正規化する。不正な値は `null`。
 */
export const normalizeTimeForIndex = (value: string): string | null => {
  const match = TIME_RE.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = match[3] !== undefined ? Number(match[3]) : 0;
  if (!isValidClock(hour, minute, second)) return null;
  return `${match[1]}:${match[2]}:${match[3] ?? '00'}${match[4] ?? ''}`;
};

/**
 * RFC 3339 日時または暦日（`YYYY-MM-DD`）のいずれかを正規化する（`datetime_range` の混在データ用）。
 */
export const normalizeDateTimeOrDateForIndex = (
  value: string
): { normalized: string; isCalendarDate: boolean } | null => {
  const dt = normalizeDateTimeForIndex(value);
  if (dt !== null) return { normalized: dt, isCalendarDate: false };
  const date = normalizeDateForIndex(value);
  if (date !== null) return { normalized: date, isCalendarDate: true };
  return null;
};

/**
 * `date_range` / `datetime_range` 値の開始点（省略時は終了点）を索引用文字列へ正規化する。
 * 値がオブジェクト `{ start, end, timeZone? }` または単一文字列のいずれにも対応する。
 */
export const normalizeTemporalRangeForIndex = (
  type: 'date_range' | 'datetime_range',
  value: unknown
): string | null => {
  let point: string | null = null;
  if (typeof value === 'string') {
    point = value.trim() || null;
  } else if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as { start?: unknown; end?: unknown };
    const start = typeof obj.start === 'string' && obj.start.trim().length > 0 ? obj.start : null;
    const end = typeof obj.end === 'string' && obj.end.trim().length > 0 ? obj.end : null;
    point = start ?? end;
  }
  if (!point) return null;
  if (type === 'date_range') {
    return normalizeDateForIndex(point);
  }
  return normalizeDateTimeOrDateForIndex(point)?.normalized ?? null;
};

/**
 * 日時系・期間系フィルターの比較境界値を索引と同じ正規形へ揃える。
 * `datetime` / `created_at` / `updated_at` / `datetime_range` で暦日（`YYYY-MM-DD`）を
 * 比較値に指定した場合、`lte` / `gt` は同日末尾 `YYYY-MM-DDT23:59:59.999Z` へ拡張する。
 * `gte` / `lt` は `datetime_range` では暦日文字列のまま、それ以外の日時型では同日先頭
 * `YYYY-MM-DDT00:00:00.000Z` へ揃える。
 */
export const normalizeTemporalFilterBound = (
  type: string,
  operator: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte',
  value: string
): string => {
  if (
    type === 'datetime' ||
    type === 'created_at' ||
    type === 'updated_at' ||
    type === 'datetime_range'
  ) {
    const parsed = normalizeDateTimeOrDateForIndex(value);
    if (!parsed) return value;
    if (parsed.isCalendarDate) {
      if (operator === 'lte' || operator === 'gt') {
        return `${parsed.normalized}T23:59:59.999Z`;
      }
      if (type !== 'datetime_range' && (operator === 'gte' || operator === 'lt')) {
        return `${parsed.normalized}T00:00:00.000Z`;
      }
    }
    return parsed.normalized;
  }
  if (type === 'date_range') {
    return normalizeDateForIndex(value) ?? value;
  }
  return normalizeTemporalValueForIndex(type, value) ?? value;
};

/**
 * 標準型に応じて日時系の値を索引用に正規化する。日時系以外の型は `undefined`。
 */
export const normalizeTemporalValueForIndex = (
  type: string,
  value: string
): string | null | undefined => {
  switch (type) {
    case 'datetime':
    case 'created_at':
    case 'updated_at':
      return normalizeDateTimeForIndex(value);
    case 'date':
    case 'date_range':
      return normalizeDateForIndex(value);
    case 'datetime_range':
      return normalizeDateTimeOrDateForIndex(value)?.normalized ?? null;
    case 'time':
      return normalizeTimeForIndex(value);
    default:
      return undefined;
  }
};
