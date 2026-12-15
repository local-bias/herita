# herita

**herita** は、業務システムのデータを元のソフトウェアから独立させ、長期間オフラインで検索・閲覧・検証できる状態にするオープンソースのアーカイブ形式仕様・コアライブラリ・CLI・ローカル MCP サーバー・読み取り専用ビューアーです。

- 公開サイト・公式スキーマ：`https://herita.dev`
- アーカイブ形式仕様：[docs/format-spec-v1.md](./docs/format-spec-v1.md)（現行 **v1.1.0**）
- 貢献ガイド：[CONTRIBUTING.md](./CONTRIBUTING.md)
- セキュリティポリシー：[SECURITY.md](./SECURITY.md)
- ライセンス：[MIT](./LICENSE)（同梱サードパーティ：[THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md)）

---

## kintone のデータを herita 形式で残す

kintone アプリのレコード・添付ファイル・コメント・アプリ間のつながりは、無料の **データアーカイブプラグイン**（MIT）で herita 形式の ZIP として書き出せます。kintone を止めたあとも、書き出した ZIP をブラウザで検索・閲覧できます。

1. **kintone で書き出す**：[データアーカイブプラグイン](https://ribbit.konomi.app/kintone-plugin/data-archive/)をアプリに入れ、ZIP を書き出します（ソースコード：[local-bias/ribbit-kintone-plugins](https://github.com/local-bias/ribbit-kintone-plugins/tree/HEAD/apps/data-archive)）。
2. **開く**：書き出した ZIP を [herita.dev](https://herita.dev) か単一 HTML オフライン版（`herita-viewer.html`）で開きます。業務データは外部に送信されません。

Notion のデータベースは CLI エクスポーター（β）で同じ形式に書き出せます。

---

## 特長と設計原則

- **外部送信ゼロ・完全ローカル処理**：アーカイブの読み込み・検証・検索・閲覧・CSV/JSON 再出力はすべてローカル（ブラウザまたは Node.js）で完結し、業務データを外部サーバーへ送信しません。外部 CDN・Web フォント・解析タグも使用しません。
- **2つのビューアー利用形態**：
  - **単一 HTML オフライン版（`herita-viewer.html`）**：JS・CSS・SQLite WASM を 1 ファイルに同梱。ダブルクリック（`file://`）でインターネット接続なしに動作します。
  - **静的 Web / PWA 版**：Service Worker によるオフラインキャッシュと公式 JSON Schema（`/schemas/v1/`）を同梱した静的ビルドを生成できます。
- **ポータブルなオープン形式（v1.1.0）**：無圧縮（STORE）ZIP または展開フォルダ＋JSON メタデータ＋SQLite（FTS5 trigram）＋独立添付ファイルで構成。外部署名予約パス（`signatures/`）、添付シャーディング、コメント可視性、外部参照添付などの v1.1.0 拡張を備え、v1.0.0 との後方互換を維持しています。
- **整合性検証と安全な閲覧**：SHA-256 による起動時・オンデマンド・全件チェックサム検証（記録済みハッシュとの一致確認）、ZIP Slip / ZIP 爆弾・シンボリックリンク防御、オフライン単一 HTML への厳格な CSP 注入、`rich_text` の厳格サニタイズ、HTML/SVG 添付の実行遮断とマジックバイト検証を備えています。
- **リレーションの誠実な解決**：ルックアップのコピー済み原値を上書きせず保持しつつマスタ差分を通知し、関連レコード一覧の `TODAY()` / `LOGINUSER()` 等の動的関数は無視せず「評価未対応」と明示します。

> **注意（法定保存要件について）**
> 本ツールおよびアーカイブ形式は、電子帳簿保存法などの法定保存要件（タイムスタンプ・真正性証明等）を単独で満たすものではありません。また、元の業務システムのアクセス権はアーカイブへ自動継承されないため、保管先の権限管理は利用者側で行ってください。

---

## 公開パッケージ（`@herita/*`）

| パッケージ | 役割 |
| --- | --- |
| [`@herita/archive-format`](./packages/archive-format) | 正本仕様（v1.1.0）：Zod スキーマ・JSON Schema 生成・SQLite DDL・パス安全性ルール |
| [`@herita/archive-core`](./packages/archive-core) | 読取（ZIP / フォルダ / Node 直読）・書込・移行・SHA-256 検証・SQLite 検索・CSV/JSON 再出力（kintone 変換は `@herita/archive-core/adapters/kintone`） |
| [`@herita/relation-engine`](./packages/relation-engine) | 汎用参照・ルックアップ照合・構造化フィルター AST 評価器 |
| [`@herita/cli`](./packages/cli) | オフライン検証・概要表示・検索・再出力・移行・サンプル生成 CLI（`herita`） |
| [`@herita/mcp`](./packages/mcp) | ローカル・読み取り専用・単一ユーザー MCP サーバー（`herita-mcp`） |

### バージョニング方針（Versioning）

- **アーカイブ形式仕様バージョン**（現在 `v1.1.0`）：`manifest.json` の `formatVersion` に記録されるデータ形式の仕様版数です。`1.x` 系列では後方互換・前方互換を維持します。
- **npm パッケージバージョン**：各 `@herita/*` パッケージは Changesets により独立して SemVer 管理されます（例：`@herita/archive-format` が `1.1.x`、`@herita/archive-core` が `1.2.x` など、形式版数とは一致しない場合があります）。
- **GitHub Release タグ（`vX.Y.Z`）**：オフライン単一 HTML ビューアーおよびサンプルアーカイブ配布物に対するリリース版数です。npm パッケージのタグは `@herita/<pkg>@<version>` 形式で付与されます。

---

## リポジトリ構成

```text
herita/
├── packages/
│   ├── archive-format/     # @herita/archive-format（公開）
│   ├── archive-core/       # @herita/archive-core（公開）
│   ├── relation-engine/    # @herita/relation-engine（公開）
│   ├── cli/                # @herita/cli（公開）
│   ├── mcp/                # @herita/mcp（公開）
│   └── test-fixtures/      # 合成データ・受入テスト基盤（非公開）
├── apps/
│   └── archive-viewer/     # 無料オフライン／Web ビューアー（単一 HTML & 静的 Web/PWA）
└── docs/
    ├── format-spec-v1.md   # アーカイブ形式仕様書 v1.1.0（正本）
    └── schemas/v1/         # 自動生成された公式 JSON Schema
```

---

## CLI（検証・検索・再出力・移行）

Node.js 22.18+ で動作します。

```bash
# npm 公開パッケージから直接実行
npx @herita/cli --help

# サンプルアーカイブ ZIP の生成
npx @herita/cli sample --out ./sample.zip

# 概要・メタデータ表示
npx @herita/cli inspect ./sample.zip

# 全ファイル SHA-256 整合性検証（正常: 終了コード 0 / 異常: 1）
npx @herita/cli verify ./sample.zip

# 全文検索（1文字から対応）
npx @herita/cli query ./sample.zip --collection 案件管理 --search 佐藤

# CSV（UTF-8 BOM付き）または正規化/原レコード JSON への再出力
npx @herita/cli export ./sample.zip --collection 案件管理 --format csv --out ./projects.csv

# 旧形式アーカイブから現行 v1.1.0 形式 ZIP への移行
npx @herita/cli migrate ./legacy.zip --out ./migrated.zip
```

---

## ローカル MCP サーバー（読み取り専用・単一ユーザー）

手元のアーカイブを外部送信なし・読み取り専用で MCP クライアント（Claude Desktop / Cursor / Antigravity 等）から検索・参照できます。

```json
{
  "mcpServers": {
    "herita": {
      "command": "npx",
      "args": ["-y", "@herita/mcp", "/path/to/archive.zip"]
    }
  }
}
```

環境変数 `HERITA_ARCHIVES` で複数指定することも可能です（POSIX は `:` 区切り、Windows は `;` 区切り）。起動時にチェックサム不一致が検出されたアーカイブは既定で拒否されます（警告付きで強制マウントする場合は `--allow-tampered` を明示指定してください）。

提供ツール（すべて `readOnlyHint: true` / 書き込み操作なし）：
- `list_archives`：マウント済みアーカイブ一覧・整合性ステータス
- `get_archive_overview`：マニフェスト詳細・リレーション概要・任意で全件 SHA-256 検証
- `get_collection_schema`：コレクションの正規化フィールド定義とリレーション定義
- `search_records`：全文検索（1文字〜対応）・フィールドフィルター・ソート・ページング
- `get_record`：レコード詳細・参照／ルックアップ解決（原値保持＆差分検出）・関連レコード評価・添付一覧
- `read_text_attachment`：プレーンテキスト添付の SHA-256 検証付き安全読取（最大 64 KB、HTML/SVG/バイナリ拒否）

---

## 開発・ビルド

前提：Node.js 22.18+（推奨 24+）、`pnpm@10.29.3`

```bash
# 依存関係のインストール
pnpm install

# 全公開パッケージのビルド（dist/ と .d.ts 生成）
pnpm run build:packages

# ビューアー開発サーバー起動
pnpm dev

# テスト・型チェック・lint
pnpm test
pnpm check-types
pnpm lint

# 全ビルド（パッケージ + 単一 HTML 版 dist-offline/herita-viewer.html + 静的 Web/PWA 版 dist/）
pnpm build
pnpm verify:build

# 公式 JSON Schema の再生成（docs/schemas/v1/）
pnpm emit:schemas

# リポジトリ内からの CLI / MCP 実行（build:packages 実行後）
pnpm cli --help
pnpm mcp --help
```

`@sqlite.org/sqlite-wasm` を更新した場合は、インライン同梱バイナリを再生成してください。

```bash
pnpm embed:wasm
```
