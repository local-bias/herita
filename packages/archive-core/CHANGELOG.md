# @herita/archive-core

## 1.2.1

### Patch Changes

- 移行時の `attachmentId` 事前予約・照合、元の取得期間（`startedAt` / `finishedAt`、旧 `apps/` のミリ秒未満精度含む）の引き継ぎ、必須ファイル（旧 `apps/` の `includedArtifacts` 含む）の欠落検証とマニフェスト解析不能時の既検出不一致保持、`kintone` 条件式の高精度数値リテラル保持、および SQLite `REAL` 超過数値の候補取得に対応しました。

## 1.2.0

### Minor Changes

- f1018fc: kintone のカレンダービュー（`type: "CALENDAR"`）を `kind: "calendar"` + `dateFieldCode` として正規化 `views.json` へ変換できるよう対応しました。
