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

ビューアー（`apps/archive-viewer`）を変更した場合は、オフライン単一 HTML 版と静的 Web 版のビルド検証も実行してください。依存パッケージを更新した場合はライセンス一覧も再生成してください。

```bash
pnpm run generate:licenses
pnpm run build:viewer
pnpm verify:build
```

公開対象パッケージ（`@herita/*`）にリリースが必要な変更を加えた場合は、Changeset を追加できます。

```bash
pnpm changeset
```

## リリース手順（メンテナー向け）

1. **npm パッケージ公開**：`main` ブランチで `Publish npm Packages` ワークフロー（`workflow_dispatch`）を実行します。検証ジョブ完了後、`npm-publish` Environment の承認を経て OIDC Trusted Publishing で順次公開され、`@herita/<pkg>@<version>` タグが付与されます。
2. **GitHub Release 配布物（単一 HTML ビューアー・サンプル ZIP）**：`main` 上のコミットに対して SemVer タグ（例：`v1.1.1`）を作成・プッシュすると、`Release Artifacts` ワークフローが祖先検証・ビルド検証・`attest-build-provenance` 付与・GitHub Release 公開を自動実行します。

## ライセンス

本リポジトリへ提出されたすべてのコントリビューションは、[MIT License](./LICENSE) の条件の下でライセンスされることに同意したものとみなします。
