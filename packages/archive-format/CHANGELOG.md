# @herita/archive-format

## 1.1.1

### Patch Changes

- 西暦 `0001`〜`0099` の日時正規化（`setUTCFullYear` 使用・5 桁以上の年号拒否）および `datetime` / `created_at` / `updated_at` に対する `YYYY-MM-DD` カレンダー日付範囲の境界展開を修正しました。
