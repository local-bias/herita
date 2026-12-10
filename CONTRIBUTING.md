# Contributing to herita

herita への貢献ありがとうございます。本リポジトリは **herita Archive Format（v1）の唯一の正本** および関連 OSS ライブラリ・CLI・ローカル MCP サーバー・オフラインビューアーを管理しています。

## 変更前の相談について

- **バグ修正・ドキュメント改善・テスト追加**：そのまま Pull Request を作成していただけます。
- **アーカイブ形式仕様の変更・新機能追加**：後方互換・前方互換（v1.x 互換性）に影響するため、実装前に Issue で提案・合意形成を行ってください。
- **セキュリティ脆弱性の報告**：公開 Issue や PR には投稿せず、[SECURITY.md](./SECURITY.md) の手順に従って非公開にご報告ください。

## 開発と検証

前提：Node.js 22.18+（推奨 24+）、`pnpm@10.29.3`

```bash
pnpm install
pnpm run build:packages
pnpm lint
pnpm check-types
pnpm test
```

スキーマ定義（`packages/archive-format`）を変更した場合は、公式 JSON Schema を再生成して差分をコミットに含めてください。

```bash
pnpm emit:schemas
```

ビューアー（`apps/archive-viewer`）を変更した場合は、オフライン単一 HTML 版と静的 Web 版のビルド検証も実行してください。

```bash
pnpm run build:viewer
pnpm verify:build
```

公開対象パッケージ（`@herita/*`）にリリースが必要な変更を加えた場合は、Changeset を追加できます。

```bash
pnpm changeset
```

## ライセンス

本リポジトリへ提出されたすべてのコントリビューションは、[MIT License](./LICENSE) の条件の下でライセンスされることに同意したものとみなします。
