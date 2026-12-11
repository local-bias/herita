# @herita/relation-engine

## 1.1.2

### Patch Changes

- `reference(NUMBER / CALC)` に対する数値ルックアップ照合および `computeMappingDiffs` の高精度十進比較、接頭辞付き `autonumber` の自然順比較（`INV-9` < `INV-10`）、文字列型 `CALC` 参照の比較フォールバック、および非数値・不正日時に対する順序比較フォールバックの拒否を修正しました。
- Updated dependencies
  - @herita/archive-core@1.3.0
  - @herita/archive-format@1.1.1

## 1.1.1

### Patch Changes

- 任意精度十進正規化による表記非依存・`REAL` 超過対応の数値キー照合、数値・文字列混在 `autonumber` の厳密弱順序ソート、および `kintone` 数値ルックアップ（`reference` / `NUMBER`・`CALC`）の数値比較に対応しました。

- Updated dependencies
  - @herita/archive-core@1.2.1
