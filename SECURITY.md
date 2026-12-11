# Security Policy

## Supported Versions

以下のバージョンに対してセキュリティ修正を提供します。

| Version | Supported |
| --- | :---: |
| `1.x` | Yes |
| `< 1.0` | No |

## Reporting a Vulnerability

セキュリティ上の脆弱性を発見した場合は、公開 Issue や Pull Request には投稿せず、以下のいずれかの方法で非公開に報告してください。

1. **GitHub Security Advisories（推奨）**
   - 本リポジトリの **Security → Advisories → Report a vulnerability** から報告してください。
2. 可能な範囲で以下を含めていただけると調査が迅速に進みます。
   - 影響を受けるパッケージ名・バージョン（例：`@herita/archive-core@1.1.0`、`herita-viewer.html`）
   - 再現手順または最小の検証用アーカイブ／PoC
   - 想定される影響範囲

受領後、原則として 7 営業日以内に一次確認の連絡を行い、修正および公開スケジュールを調整します。

## Security Model & Scope

herita は**完全オフライン・ローカル処理**を前提としたアーカイブ形式・ライブラリ・ビューアーです。以下を重要なセキュリティ境界として設計・検証しています。

- **外部通信ゼロ**：ライブラリ・CLI・MCP サーバー・ビューアーはアーカイブデータを外部へ送信しません（オフライン単一 HTML 版には `default-src 'none'; connect-src 'none'; worker-src 'none'` を含む `<meta http-equiv="Content-Security-Policy">` を注入し、ビルド検証で外部 `<script src>` / `<link href>`・許可リスト外の URL・禁止 API を拒否します）。
- **アーカイブ入力の防御**：
  - ZIP Slip（`..`・絶対パス・ドライブレター・バックスラッシュ・制御文字・NUL）の拒否
  - ZIP 爆弾対策（エントリ数・単一サイズ・総展開サイズ上限）
  - 信頼できない `records.sqlite` に対する防御（必須オブジェクトの `type = 'table'` 限定、`PRAGMA trusted_schema = OFF`、`sqlite3_limit`・`sqlite3_progress_handler` による実行制限）
  - ローカルディレクトリ読込時のシンボリックリンク拒否（POSIX 環境では `lstat` + `O_NOFOLLOW` を併用。Windows では `O_NOFOLLOW` が利用できないため `lstat` による検証のみとなり、走査後の差し替え（TOCTOU）保護は OS 制約上 POSIX 環境に限られます）
- **安全な閲覧・再出力・サニタイズ**：
  - `rich_text` フィールドの厳格な HTML サニタイズ（スクリプト・イベントハンドラ・外部画像等の遮断）
  - HTML / SVG 等の能動的コンテンツ添付のインライン表示禁止およびマジックバイト検証
  - CSV 再出力では既定で先頭 `=`, `+`, `-`, `@` 等に `'` を前置して数式インジェクションを無害化（原値出力は明示オプション）
  - MCP サーバー（`@herita/mcp`）は完全読み取り専用（`readOnlyHint: true`）・既定でチェックサム不一致アーカイブの起動を拒否（`--allow-tampered` で明示許可）・アーカイブ由来データへの非信頼データ注記付与・テキスト添付読取のサイズ・種別制限あり
- **整合性検証と真正性の境界**：
  - `checksums.json`（SHA-256）による起動時・オンデマンド・全件チェックサム検証は、**アーカイブ内部に記録されたハッシュと各ファイル内容の一致（破損・単純な改変の検出）**のみを検証します。
  - アーカイブと `checksums.json` を同時に書き換えた攻撃に対する**真正性・作成者証明・改ざん防止の保証には、外部の暗号署名やタイムスタンプ（`signatures/checksums.json.<ext>` 等の予約パスを利用）と外部検証ツールが別途必要です**。

### 対象外（利用者側の責務）

- 元の業務システムのアクセス権限はアーカイブへ自動継承されません。アーカイブファイル自体の保管・暗号化・アクセス制御は利用者側で管理してください。
- 電子帳簿保存法等の法定保存要件（タイムスタンプ・真正性証明等）は本ソフトウェア単体では保証しません。
