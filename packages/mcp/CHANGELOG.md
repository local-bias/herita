# @herita/mcp

## 1.2.0

### Minor Changes

- `fromPaths` の既定挙動をチェックサム不一致時に拒否（`throwOnChecksumMismatch: true`）へ強化し、明示的なオプトイン用 CLI フラグ `--allow-tampered` を追加しました。
- ツール応答への `dataTrust: 'untrusted_archive_data'` 付与、256 KiB の段階的トリミング上限および MCP Resources サイズ上限、`loadWarnings` の公開、リレーション単位のエラー分離、不明なフィルタ／ソートフィールドの拒否、および正規化パス由来の `mountId` 導出を実装しました。

### Patch Changes

- Updated dependencies
  - @herita/archive-core@1.3.0
  - @herita/archive-format@1.1.1
  - @herita/relation-engine@1.1.2
