# @herita/cli

## 1.1.1

### Patch Changes

- `export` / `migrate` の出力先が入力アーカイブ自身や展開アーカイブ内部（シンボリックリンク・ハードリンク・別マウント・並行更新を含む）へ重なる場合の上書きを拒否し、検証済み親ディレクトリへの一時ファイル経由の安全な書き出しへ統一しました。

- Updated dependencies
  - @herita/archive-core@1.2.1
