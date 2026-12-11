# @herita/archive-core

## 1.3.0

### Minor Changes

- kintone 変換アダプターをサブパス `@herita/archive-core/adapters/kintone` として独立公開し、`package.json` に `"sideEffects": false` を設定しました。ルート（`@herita/archive-core`）のエクスポートを明示的な名前付きエクスポートへ整理し、kintone 変換 API には v1.x 互換の `@deprecated` エイリアスを残しました。
- CSV 再エクスポートで式インジェクション無害化（`sanitizeFormulas: true`）を既定有効化しました（生出力は `sanitizeFormulas: false` で明示指定可能）。
- 全文検索（`search_text` および検索クエリ）に NFKC 正規化と旧アーカイブ後方互換照合を導入しました。
- SQLite リーダーの多層防御（`trusted_schema = OFF`、`query_only = ON`、`sqlite3_limit`、時間＋ VM ステップ数ベースの `progress_handler`、`VIEW` / 不正仮想テーブル拒否、文字列 `reference` の `num_value` 格納および `num_value IS NULL` 時の厳密十進検証）と検証継続（`unreadable` / `AbortSignal` 再送出 / 任意 JSON の `warnings` / `Object.hasOwn` 参照）を強化しました。
- 添付ファイル安全判定（`security/attachment-safety`）、`ArchiveWriteError` による入力検証統一、ZIP の UTC DOS 日時クランプ（1980〜2107）、および `node` エントリの `realpath` シンボリックリンク解決に対応しました。

### Patch Changes

- Updated dependencies
  - @herita/archive-format@1.1.1

## 1.2.1

### Patch Changes

- 移行時の `attachmentId` 事前予約・照合、元の取得期間（`startedAt` / `finishedAt`、旧 `apps/` のミリ秒未満精度含む）の引き継ぎ、必須ファイル（旧 `apps/` の `includedArtifacts` 含む）の欠落検証とマニフェスト解析不能時の既検出不一致保持、`kintone` 条件式の高精度数値リテラル保持、および SQLite `REAL` 超過数値の候補取得に対応しました。

## 1.2.0

### Minor Changes

- f1018fc: kintone のカレンダービュー（`type: "CALENDAR"`）を `kind: "calendar"` + `dateFieldCode` として正規化 `views.json` へ変換できるよう対応しました。
