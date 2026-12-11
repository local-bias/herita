# @herita/cli

## 1.2.0

### Minor Changes

- `export` コマンドに CSV 式無害化を無効化する `--raw-csv` オプションを追加しました（既定では式インジェクション対策が有効）。
- `inspect --json` 出力に `warnings` を含めるようにしました。
- 標準出力・標準エラー出力の端末制御文字サニタイズ、`EPIPE` の正常終了処理、`sample` の原子的書き込み、`O_NOFOLLOW`・`BigIntStats` inode 比較・`--out ''` / ディレクトリ検証などの堅牢性を強化しました。

### Patch Changes

- Updated dependencies
  - @herita/archive-core@1.3.0
  - @herita/archive-format@1.1.1

## 1.1.1

### Patch Changes

- `export` / `migrate` の出力先が入力アーカイブ自身や展開アーカイブ内部（シンボリックリンク・ハードリンク・別マウント・並行更新を含む）へ重なる場合の上書きを拒否し、検証済み親ディレクトリへの一時ファイル経由の安全な書き出しへ統一しました。

- Updated dependencies
  - @herita/archive-core@1.2.1
