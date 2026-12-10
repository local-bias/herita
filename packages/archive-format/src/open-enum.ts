import { z } from 'zod';

/**
 * 既知の列挙値に加え、将来のマイナーバージョンで追加される未知の文字列値も保持する型。
 * `(string & {})` により既知値の補完候補を残しつつ任意の文字列を受け付ける。
 */
export type OpenEnumValue<T extends string> = T | (string & {});

type EnumValues = readonly [string, ...string[]];

/**
 * 「保持型」の開いた列挙スキーマ。
 * 既知値以外の文字列も検証エラーにせず、元の値のまま保持する（例: フィールド型・リレーション種別）。
 * 未知値の意味付け（フォールバック）は利用側が行う。
 */
export const openEnum = <const T extends EnumValues>(values: T) =>
  z.union([z.enum(values), z.string().min(1)]) as unknown as z.ZodType<
    OpenEnumValue<T[number]>,
    string
  >;

/**
 * 「読み替え型」の開いた列挙スキーマ。
 * 既知値以外の文字列は検証エラーにせず、仕様で定めた安全側の既定値へ読み替える（例: 取得ステータス）。
 */
export const fallbackEnum = <const T extends EnumValues>(values: T, fallback: T[number]) => {
  const known = new Set<string>(values);
  return z
    .union([z.enum(values), z.string()])
    .transform((value): T[number] => (known.has(value) ? (value as T[number]) : fallback));
};
