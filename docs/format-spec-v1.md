# herita アーカイブ形式仕様 v1.1.0

本仕様書は、業務データを元のシステムから独立して長期間検索・閲覧するためのオープン・サービス非依存アーカイブ形式 **herita Archive Format v1.1.0** の正本仕様です。

- 正本実装：`packages/archive-format`（`@herita/archive-format`）
- 互換性：v1.0.0 アーカイブの完全な後方互換および v1.0.0 リーダーでの前方互換（`PRAGMA user_version = 1` 維持＋末尾任意列の動的検出）を満たします。
- パッケージ識別子：`manifest.json` の `format: "herita-archive"` / 推奨拡張子 `.herita.zip` / メディアタイプ `application/vnd.herita.archive+zip`
- JSON Schema（Draft 2020-12、読み取り・前方互換仕様）：
  - [manifest.schema.json](./schemas/v1/manifest.schema.json)
  - [relations.schema.json](./schemas/v1/relations.schema.json)
  - [schema.schema.json](./schemas/v1/schema.schema.json)
  - [layout.schema.json](./schemas/v1/layout.schema.json)
  - [views.schema.json](./schemas/v1/views.schema.json)
  - [checksums.schema.json](./schemas/v1/checksums.schema.json)
- 書き込み側検証用 Strict JSON Schema（現行バージョン定義済みの列挙値・タグのみ受理）：
  - [strict/manifest.schema.json](./schemas/v1/strict/manifest.schema.json) / [strict/relations.schema.json](./schemas/v1/strict/relations.schema.json) / [strict/schema.schema.json](./schemas/v1/strict/schema.schema.json) / [strict/layout.schema.json](./schemas/v1/strict/layout.schema.json) / [strict/views.schema.json](./schemas/v1/strict/views.schema.json) / [strict/checksums.schema.json](./schemas/v1/strict/checksums.schema.json)

---

## 1. パッケージ構造（ZIP および展開ディレクトリ共通）

ZIP（受け渡し形式）と展開済みディレクトリ（保管形式）で同一のディレクトリ階層を使用します。データ単位はサービス非依存の **コレクション（`collections/`）** として扱い、kintone のアプリ、Salesforce のオブジェクト、Airtable のテーブル、Notion のデータベース等を同一構造で格納します。

```text
archive.zip (または展開ディレクトリ)
├── manifest.json             # 必須: 取得元・取得日時・実行アカウント・収録コレクション・警告・制約
├── relations.json            # 必須: コレクション間リレーション定義（reference / lookup / relatedRecords / action）
├── checksums.json            # 必須: checksums.json 自身（および規約内外部署名）を除く全ファイルの SHA-256 とバイト長
├── signatures/               # 任意 (v1.1.0): checksums.json に対する外部署名・タイムスタンプ
│   └── checksums.json.<ext>  # 例: checksums.json.jws / .sig / .tsr（最大 16 件・各 1 MiB 上限）
├── README.md                 # 推奨: 人間向けサマリー
└── collections/
    ├── c001/                 # パッケージ内部ID（c001, c002, ... 元システムのIDとは独立）
    │   ├── schema.json       # 必須: herita 正規化フィールド定義（Canonical Field Types）
    │   ├── source-schema.json# 推奨: 元システムの無加工スキーマ定義
    │   ├── records.sqlite    # 必須: 正規化レコード・元生データ・型付き索引・添付メタ・全文検索索引
    │   ├── layout.json       # 任意: herita 正規化フォームレイアウト定義
    │   ├── views.json        # 任意: herita 正規化一覧ビュー定義
    │   ├── artifacts/        # 任意: 元システム固有の補助定義（例: app-settings.json, actions.json 等）
    │   └── attachments/
    │       └── att000001_<safe-filename>  # 1,000件以上は <bucket>/att000001_<safe-filename> へ自動分割可
    └── c002/
        └── ...
```

### ZIP 格納要件およびパス安全性
- 全エントリは **無圧縮（STORE, method = 0）**、エントリ名は **厳格な UTF-8（Unicode NFC 正規化推奨）** で格納することを原則とします。これにより、ビューアーは Central Directory のみを読み込んで `File.slice()` で添付ファイルや `records.sqlite` をオンデマンド取得でき、HTTP Range 読み取りにも対応できます。
- 4 GiB 超または 65,535 エントリ超では **ZIP64** を使用します。暗号化 ZIP エントリ（General Purpose Bit Flag bit 0）は禁止します。
- すべてのエントリパスは相対パスであり、`..`・`.`・先頭 `/`・バックスラッシュ `\`・制御文字・ドライブレター・パス重複を禁止します。
- Linux / macOS / Windows への安全な展開を保証するため、**単一パスセグメントは UTF-8 で 255 バイト以下**（サニタイズ出力はプレフィックス込みで十分に余裕を持つ 180 バイト上限）、**Windows 予約デバイス名（`CON`・`NUL`・`COM1` 等）の回避**、および **Unicode NFC 正規化＋大文字小文字無視でのパス重複禁止** を課します。
- 展開済みディレクトリを読み込む場合、OS が閲覧時に自動生成する補助ファイル（`.DS_Store`・`Thumbs.db`・`desktop.ini`・`__MACOSX/`・`._*`）はリーダー側でスキップし、改ざん・未登録ファイルとして誤検知しないようにします（ZIP 内には含めません）。
- リーダーの既定安全上限（ZIP 爆弾・OOM 防御）：最大エントリ数 `100,000`、Central Directory 最大 `64 MiB`、合計非圧縮サイズ最大 `16 GiB`、単一エントリ読み取り最大 `512 MiB`、DEFLATE 展開比最大 `100` 倍（1 MiB 以上）。

---

## 2. バージョン互換ポリシー（SemVer + 前方互換）

- 形式バージョンはセマンティックバージョニング 2.0（`MAJOR.MINOR.PATCH`、先頭ゼロ禁止、現行 `1.1.0`）に従います。
- リーダーは `manifest.json` の `format`（省略時は `herita-archive` 扱い、異なる値は拒否）と `formatVersion` を最優先で検証し、**メジャーバージョンが一致する（`1.x.x`）アーカイブのみを受理**します。未対応のメジャーバージョン（`2.0.0` 等）は安全に拒否します。
- すべての JSON メタデータスキーマは `additionalProperties: {}`（未知プロパティ保持）を許可しており、将来のマイナーバージョン（`1.1.0` 等）で追加された項目を `1.0.0` リーダーが安全に通過・保持できます。
- メタデータ内の日時文字列（`createdAt` / `startedAt` / `finishedAt` 等）は **RFC 3339 / ISO 8601（タイムゾーンオフセットまたは `Z` 必須）** を使用します。

### 開いた列挙（Open Enum）と前方互換

将来のマイナーバージョンで列挙値が追加されても `1.x` リーダーが読み込みに失敗しないよう、列挙値は「閉じた列挙」として扱いません。未知値の扱いは項目ごとに次のいずれかに定めます。

| 扱い | 対象 | 未知値の扱い |
| --- | --- | --- |
| **保持** | フィールド型 `fields[*].type`、リレーション種別 `relations[*].type`、ビュー種別 `views[*].kind`、未収録理由 `excludedCollections[*].reason`、変更履歴種別 `kind` | 値を文字列のまま保持します。フィールド型は `json` として、リレーション種別は `unsupported` として解釈します |
| **安全側へ読み替え** | 取得ステータス `status` → `partial`、権限スコープ `accessScope` → `unknown`、多重度 `cardinality` → `many`、参照先収録状態 `targets[*].status` → `unsupported`、エラー範囲 `errors[*].scope` → `archive`、ソート方向 `direction` → `asc`、単位位置 `unitPosition` → `after`、添付所有者 `owner_kind` → `record`、本文書式 `body_format` → `text`、コメント可視性 `visibility` → `unknown`、有向リレーション方向 `direction` → `null` | 完全性・一意性・公開性を過大に主張しない側の既知値として扱います |
| **要素ごと無視** | レイアウトセクション `sections[*].kind` | そのセクションだけを読み飛ばします |
| **評価不能ノード化** | フィルター演算子 `filter.op`、照合キー種別 `key.kind` | 内部的に `$unsupported` ノードへ変換します。それを含むリレーションは推測で評価せず `unsupported` とします |

既知の値なのに形が不正な場合（例: `kind: "field"` なのに `fieldCode` がない）は、未知値ではなく検証エラーです。

未知のリレーション種別は、構造を既知種別と共有する（`source` と 1 件以上の `targets` を持つ）場合は保持して `unsupported` として解決します。将来の種別が既知種別の必須構造を満たさない場合（`targets` を持たない等）は、`relations.json` 全体を検証エラーにせず、そのリレーションだけを読み飛ばします（`id` と `type` は必須）。

### 書き込み側の義務

読み取り側の寛容さは前方互換のためのものです。書き込み側（エクスポーター）は、自身が宣言する `formatVersion` で定義済みの値だけを出力しなければなりません。正本実装の `buildArchiveBundle()` は次の入力を出力前に拒否します（`findSchemaWriteIssues()` / `findRelationWriteIssues()`）。

- 未知のフィールド型（サブテーブル内を含む）、およびサブテーブル内の禁止型（`subtable` / `related_list` / `record_id`）
- 未知のリレーション種別、未知のフィルター演算子
- `source.fieldCode` のない `reference` / `lookup`、`source.fieldCode` なしで `source.subtableCode` を持つリレーション
- 照合キーのない `reference` / `lookup`、結合条件のない `relatedRecords`
- 参照先が複数ある `lookup` / `relatedRecords` / `action`
- 収録状態 `status` と `archiveCollectionId` の有無が矛盾する参照先
- 主キー（`recordId`）と値が食い違う `record_id` 型フィールド
- アーカイブに含まれないコレクションを指す `source.archiveCollectionId`、または `included` な参照先の `archiveCollectionId`

### 旧プロトタイプ形式（`apps/` 構造）の読み取り互換と移行

初期プロトタイプ形式（`manifest.json` に `apps` 配列を持ち、`apps/a001/`・`records.raw_json`・`attachments.file_key` 構造を持つアーカイブ）については、正本実装のリーダーが `manifest.json` の構造から自動判別して透過的に読み取り（検索・閲覧・リレーション解決・添付検証・再出力）をサポートします。新規エクスポートは常に本仕様の `collections/` 構造で行い、既存の旧形式アーカイブは CLI の `herita migrate <old.zip> --out <new.herita.zip>`（または `@herita/archive-core` の `migrateArchive()`）で現行 v1.1.0 形式へ検証付きで移行できます。

---

## 3. メタデータ JSON ファイル

| ファイル | 役割 | JSON Schema |
| --- | --- | --- |
| `manifest.json` | 形式識別子（`format: "herita-archive"`）、取得元システム（`source.system`・`sourceSystemId`・`namespace`・`executedBy`）、表示用タイムゾーン（`timezone`: IANA 名）、既定ロケール（`locale`: BCP 47・任意）、収録コレクション（`collections`、v1.1.0 ではコレクション単位 `sourceSystem` を任意指定可）、各コレクションの権限スコープ（`accessScope`: `full` / `scoped` / `unknown`）、取得条件（`sourceQuery`）、成果物マップ（`artifacts`: `layout`/`views` と `artifacts/` 配下の固有成果物を一元参照）、件数、ステータス（`complete_for_scope` / `partial` / `failed`）、未収録コレクション、警告、既知の制約を記録 | [manifest.schema.json](./schemas/v1/manifest.schema.json) |
| `relations.json` | `reference` / `lookup` / `relatedRecords` / `action` の参照定義・表示名（`name`/`label`）・参照元（`source.archiveCollectionId`・`fieldCode?`・`subtableCode?`）・参照先一覧（`targets`）・照合キー（`targets[*].key`）・結合条件（`join`）・構造化フィルター AST（`filter`: `and`/`or`/`not` および比較演算子）・元条件式メタ（`sourceFilter`）・構造化ソート（`sort`）・マッピング（`fieldMappings`）を記録 | [relations.schema.json](./schemas/v1/relations.schema.json) |
| `collections/<id>/schema.json` | サービス非依存の正規化フィールド一覧（`CanonicalFieldType`）・`sourceSystemId`（任意）・`{ value, label, index? }` 選択肢・サブテーブル構造・算出フィールド印（`computed`）・リッチテキスト書式（`format`）・通貨参照フィールド（`currencyFieldCode`）・表示名フィールド（`titleFieldCode`）・表示用番号フィールド（`displayKeyFieldCode`）・元型名（`sourceType`）・システム固有拡張（`sourceMeta`）を記録 | [schema.schema.json](./schemas/v1/schema.schema.json) |
| `collections/<id>/layout.json` | セクション単位（`row` / `group` / `subtable` / `related_list`）の正規化詳細レイアウト定義 | [layout.schema.json](./schemas/v1/layout.schema.json) |
| `collections/<id>/views.json` | ビュー種別（`list` / `board` / `calendar` / `gallery` / `timeline` / `custom`）・表示列・既定ソート・種別固有ヒント（`groupByFieldCode` / `dateFieldCode` / `endDateFieldCode` / `coverFieldCode`）・任意フィルター（`filter`）・元フィルター条件式メタ（`sourceFilter`）の正規化ビュー定義 | [views.schema.json](./schemas/v1/views.schema.json) |
| `checksums.json` | `checksums.json` 自身および規約内外部署名（`signatures/checksums.json.<ext>`）を除く全ファイルの `sha256`（小文字64桁HEX）と `bytes` を記録 | [checksums.schema.json](./schemas/v1/checksums.schema.json) |

### 取得範囲ステータス（`status`）と権限スコープ（`accessScope`）
- `accessScope`：
  - `full`：管理者権限等により、アクセス権によるレコード／フィールド欠落がないことを確認済み。
  - `scoped`：制限付き権限で実行され、権限による欠落の可能性がある。
  - `unknown`：権限の完全性を判定できない。
- `status`：
  - `complete_for_scope`：`accessScope === 'full'` かつ期待件数一致・添付失敗 0 件で対象範囲の取得が完了した状態。環境全体の完全性や法的証拠能力を保証するものではありません。
  - `partial`：`accessScope !== 'full'`、添付取得失敗、または件数不一致がある状態。
  - `failed`：致命的エラーにより対象範囲の取得を完了できなかった状態。

### 取得条件（`collections[*].sourceQuery`）
- コレクションを全件ではなく条件付きで取得した場合、その条件を `{ dialect, expression }` として記録します。全件取得の場合は `null` です。
- `dialect` は条件式の方言を表す文字列です（例: `kintone`、`soql`、`notion.filter`、`airtable.formula`）。`expression` は元システムへ指定した条件式の原文です。
- `sourceQuery` は「何を対象に取得したか」の記録であり、リーダーが再評価するものではありません。

---

## 4. 正規化フィールド型（Canonical Field Types）と値表現

`schema.json` の `fields[*].type` は以下のサービス非依存の標準型を使用します。元システムの型名は `sourceType` へ、システム固有情報は `sourceMeta` へ保持します。数式・集計・自動計算など、元システムが値を算出するフィールドには `computed: true` を付けます。リーダーは未知の型を `json` として扱います（§2）。

| 標準型 (`type`) | `records.fields_json` 内の値表現 | 備考 |
| --- | --- | --- |
| `text` / `multiline_text` / `link` | `string \| null` | テキスト・URL 等 |
| `email` / `phone` | `string \| null` | メールアドレス・電話番号（原文のまま。正規化はしない） |
| `rich_text` | `string \| null` | HTML（既定）または Markdown（`schema.json` の `format` で明示）。HTML 表示時は厳格サニタイズ必須 |
| `number` | `string \| number \| null` | 大桁精度保持のため文字列推奨（索引は IEEE 754 `REAL`、有効桁数約 15 桁）。表示属性 `scale` / `unit` / `unitPosition` |
| `currency` | `string \| number \| CurrencyValue \| null` | 単一通貨は `currencyCode`（ISO 4217）または `currencyFieldCode` で指定。レコード単位マルチ通貨は `CurrencyValue = { amount: string \| number, currency: string }` を使用 |
| `percent` | `string \| number \| null` | **百分率の数値**（`50` は 50%。`0.5` ではない） |
| `duration` | `string \| number \| null` | **経過秒数**（暦依存の ISO 8601 Duration ではない） |
| `rating` | `string \| number \| null` | 評価値。最大値は `ratingMax` |
| `boolean` | `boolean \| null` | `field_values` に `'true'/'false'` と `1/0` で索引化 |
| `date` | `string \| null` | `YYYY-MM-DD`（タイムゾーンを持たない暦日） |
| `time` | `string \| null` | `HH:MM[:SS[.fff]]`（タイムゾーンを持たない壁時計時刻） |
| `datetime` | `string \| null` | RFC 3339（オフセットまたは `Z` 必須）。下記「日時値の規則」参照 |
| `date_range` (v1.1.0) | `{ start: string \| null, end: string \| null, timeZone?: string \| null } \| string \| null` | 開始日・終了日の期間（暦日 `YYYY-MM-DD`）。索引は `start ?? end` |
| `datetime_range` (v1.1.0) | `{ start: string \| null, end: string \| null, timeZone?: string \| null } \| string \| null` | 開始・終了の期間（RFC 3339 または暦日の混在可）。索引は `start ?? end`、暦日境界 `lte`/`gt` は `YYYY-MM-DDT23:59:59.999Z` へ拡張 |
| `single_select` | `string \| null` | `options[*].value` を格納（表示名は `options[*].label`） |
| `multi_select` | `string[]` | `options[*].value` の配列 |
| `user` / `group` | `Entity \| Entity[] \| null` | `Entity = { id: string, name?: string \| null, code?: string \| null, email?: string \| null, kind?: 'user' \| 'group' \| 'organization' \| 'bot' \| string \| null }` |
| `reference` | `string \| RefValue \| Array<string \| RefValue> \| null` | `RefValue = { key: string, targetSourceCollectionId?: string \| null, targetNamespace?: string \| null, targetSourceSystemId?: string \| null, label?: string \| null, relationLabels?: string[], direction?: 'outward' \| 'inward' \| 'bidirectional' \| null, edgeMeta?: Record<string, unknown> }`。`key` は `relations.json` の照合キーと比較される値、`relationLabels` は FTS 検索対象 |
| `file` | `FileRef[]` | `FileRef = { attachmentId?: string \| null, sourceFileId?: string \| null, externalUrl?: string \| null, name: string, mimeType?: string \| null, sizeBytes?: number \| null }`。`attachmentId` は事前指定可（`^[A-Za-z0-9_-]{1,64}$`・コレクション内一意）。`externalUrl` 指定時はバイナリ非同梱（`status = 'external'`）として扱える |
| `subtable` | `SubtableRow[]` | `SubtableRow = { rowId: string, fields: Record<string, Value> }`（1 階層明細用。多段ネスト構造は `json` 型を使用） |
| `related_list` | （仮想フィールド） | `relations.json` の `relatedRecords` と対応 |
| `address` | `Address \| null` | `Address = { formatted?, street?, city?, region?, postalCode?, country? }`（いずれも `string \| null`） |
| `geo` | `{ lat: number, lng: number } \| null` | WGS84 の緯度・経度 |
| `autonumber` | `string \| number \| null` | 利用者向けの採番値（例: `APP-12`、kintone のレコード番号）。主キーではない。数値として解釈できる値は数値順、それ以外は文字列順で比較・並べ替える |
| `json` | 任意の JSON 値 | 未分類のネスト構造・拡張型・未知の将来型 |
| `record_id` | `string \| null` | 主キー。値は `records.record_id` と一致しなければならない（省略時は主キーで補って扱う） |
| `created_at` / `updated_at` / `created_by` / `updated_by` | 各システムメタ値 | `records` テーブルの専用列とも対応 |

### 主キー・表示用番号・表示名

- **`records.record_id`** は、元システムでコレクション内一意かつ**不変**の主キーです（kintone の `$id`、Salesforce の `Id`、Notion のページ ID 等）。リレーションの `{ kind: 'record_id' }` 照合はこの値で行います。
- 主キーをフィールドとして見せたい場合は、`record_id` 型のフィールドを定義します。主キーかどうかはフィールドコードの名前（`_id` や `$id` 等）ではなく**型**で判定します。`_id` という名前の業務フィールドは、通常のフィールドとして扱われます。
- 主キー同士の比較・並べ替えは、両方が全桁数字のときだけ数値順（桁数を問わず精度を失わない）とし、それ以外（UUID 等）は文字列として比較します。主キーに対する数値の範囲条件（`gt` 等）には、全桁数字の主キーだけが一致します。
- 利用者が目にする採番値（変更・再採番されうる番号）は、主キーとは別に `autonumber` 型のフィールドで持ち、`schema.json` の `displayKeyFieldCode` でそのフィールドを指します。
- レコードの表示名に使うフィールドは `titleFieldCode` で指します。省略時、リーダーは最初の値ありテキストフィールドを表示名にします。

### 日時値の規則

- `datetime`・`created_at`・`updated_at`（レコード列・コメント・履歴を含む）は、書き込み側が **RFC 3339（オフセットまたは `Z` 必須）** で出力しなければなりません。
- 索引（`field_values.date_value` 等）では、比較とソートのために UTC の `YYYY-MM-DDTHH:mm:ss.sssZ` へ正規化します。等値・範囲のどちらの絞り込みも正規化後の値で比較します。`datetime` / `created_at` / `updated_at` / `datetime_range` の範囲条件に暦日（`YYYY-MM-DD`）が指定された場合、`lte` / `gt` は同日末尾（`T23:59:59.999Z`）へ展開します。`fields_json` の値は原文のまま保持します。
- 存在しない暦日（`2026-02-30` 等）、`24:00`、閏秒 `:60`、範囲外のオフセットは、翌日などへ繰り上げずに不正値として扱います。
- オフセットのない日時や解釈できない日時は、索引上の日時値を持ちません（絞り込みやソートの対象外になり、ソートでは末尾に回ります）。ビルダーはその件数をコレクションの警告に記録します。
- `date` と `time` はタイムゾーンを持たない値として扱い、変換しません。
- 表示時のタイムゾーンは `manifest.json` の `timezone`（IANA 名、例: `Asia/Tokyo`）を既定とします。

### フィールドに属さないレコード付随データ

- **本文**（Notion のページ本文等）：`records.body_format` と `records.body` に格納します。書式は `text` / `markdown` / `html` / `json` です。`html` および `markdown` は表示時に厳格サニタイズが必須です。v1.1.0 では本文内インライン添付を `body.attachments`（`owner_kind = 'body'`）と URI 規約 `herita-attachment://<attachmentId>`（同一レコード境界・SHA-256 検証・マジックバイト検証必須、外部画像通信禁止）で参照できます。
- **コメント**：`record_comments` に格納します（返信は `parent_comment_id`、可視性区分は `visibility`: `public` / `internal` / `restricted` / `unknown`、詳細ラベルは `visibility_detail`）。
- **変更履歴**：`record_history` に格納します。`changes_json` にはフィールドごとの `{ fieldCode, before?, after? }` を入れます。
- 本文・コメント本文・エンティティの `email`/`code`・`reference` の `relationLabels` は全文検索の対象です。

---

## 5. `records.sqlite` スキーマ仕様

単一ファイル完結および SQLite Application File Format ベストプラクティスに従い、エクスポート時に以下の PRAGMA とファイナライズを必須とします。

- `PRAGMA application_id = 0x48525431;`（ASCII `'HRT1'`）
- `PRAGMA user_version = 1;`
- `PRAGMA page_size = 4096;`
- `PRAGMA journal_mode = DELETE;`（WAL 等の補助ファイルを残さない）
- 最終処理として `ANALYZE; PRAGMA journal_mode = DELETE; VACUUM;` を実行（読み取り専用・HTTP Range 読み取り時のクエリプラン最適化のため `sqlite_stat1` を生成し連続配置する）

リーダーは読み込み時に `application_id`（0 以外かつ `0x48525431` 以外は拒否）および `user_version`（対応上限 `1` 超は拒否）を検証します。なお `meta` テーブルは `records.sqlite` 単体での自己記述性を高めるためのサマリーであり、パッケージ全体として `manifest.json` / `schema.json` と値が食い違う場合は `manifest.json` / `schema.json` を正本とします。

### テーブル構成

1. **`meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)`**
   - `format_version`, `archive_collection_id`, `source_collection_id`, `collection_name`, `created_at`, `record_count`, `attachment_count`
2. **`records(record_id TEXT PRIMARY KEY, revision TEXT, created_at TEXT, updated_at TEXT, creator_id TEXT, creator_name TEXT, modifier_id TEXT, modifier_name TEXT, fields_json TEXT NOT NULL, body_format TEXT, body TEXT, source_raw_json TEXT, creator_json TEXT, modifier_json TEXT)`**
   - `record_id`：元システムの不変主キー（§4「主キー・表示用番号・表示名」）。
   - `created_at` / `updated_at`：UTC の RFC 3339 へ正規化した値。解釈できない値は原文のまま格納し、件数を警告に記録する。
   - `creator_json` / `modifier_json`（v1.1.0 末尾任意列）：`CanonicalEntity` JSON（`code` / `email` / `kind` を無損失保持）。v1.0.0 リーダー互換のため `PRAGMA user_version = 1` を維持し、リーダーは `PRAGMA table_info` で列の存在を動的判定する。
   - `body_format` / `body`：フィールドに属さないレコード本文（本文がなければ両方 `NULL`）。
   - `fields_json`：herita 正規化フィールド値マップ（`Record<fieldCode, CanonicalFieldValue>`）。表示および CSV / 正規化 JSON 再出力の正本とし、大桁数値精度を壊さない。
   - `source_raw_json`：元システムの無加工原レコード JSON（任意・可逆保持用）。
   - `revision`：整数だけでなく ETag・UUID 等の文字列リビジョンも格納できるよう `TEXT` 型とする。
3. **`field_values(id INTEGER PRIMARY KEY, record_id TEXT NOT NULL, field_code TEXT NOT NULL, subtable_code TEXT, row_id TEXT, value_type TEXT NOT NULL, text_value TEXT, num_value REAL, date_value TEXT, raw_value_json TEXT)`**
   - フィルター・ソート・リレーション結合用の派生テーブル。数値索引 `num_value` は IEEE 754 倍精度（有効約 15 桁）のため、16 桁超の数値の絞り込み・並べ替えは丸め誤差の影響を受ける（表示・再出力の正本は `fields_json`）。
   - 複合インデックス：`(field_code, subtable_code, text_value, record_id)`、`(field_code, subtable_code, num_value, record_id)`、`(field_code, subtable_code, date_value, record_id)`、`(record_id, field_code, subtable_code)`。
4. **`attachments(attachment_id TEXT PRIMARY KEY, record_id TEXT NOT NULL, owner_kind TEXT NOT NULL, owner_id TEXT, field_code TEXT, subtable_code TEXT, row_id TEXT, source_file_id TEXT, original_name TEXT NOT NULL, archive_path TEXT, mime_type TEXT, size_bytes INTEGER, sha256 TEXT, status TEXT NOT NULL, error_message TEXT, external_url TEXT)`**
   - 添付バイナリは SQLite 内に埋め込まず `collections/<id>/attachments/` に独立配置する。ビルダーの `deduplicateAttachments: true` 指定時は、同一コレクション内の同一 SHA-256 バイナリを単一 `archive_path` へ共有できる（各添付行の `attachment_id`・`original_name` 等は独立維持）。
   - `status`：`saved` / `failed` / `skipped` / `external`（v1.1.0）。`external` は元システムが外部 URL のみ保持するファイル（例: Notion `external`）を表し、`external_url` へ URL を格納する。取得失敗ではないためコレクションの `complete_for_scope` を阻害しない。ビューアーは `http:`/`https:` のみクリック専用リンクとして表示し自動通信しない。
   - `owner_kind` は添付の所有者を表す：
     - `field`：`file` 型フィールドの値（`field_code` 必須。サブテーブル内なら `subtable_code` / `row_id` も）。
     - `record`：どのフィールドにも属さず、レコードに直接紐づく（`field_code` は `NULL`）。
     - `body`（v1.1.0）：`record.body` 内のインライン添付（`field_code` は `NULL`）。
     - `comment`：コメントの添付（`owner_id` にコメント ID）。
   - 未知の `owner_kind` は `record` として扱う。
5. **`record_comments(record_id TEXT NOT NULL, comment_id TEXT NOT NULL, parent_comment_id TEXT, author_id TEXT, author_name TEXT, created_at TEXT, updated_at TEXT, body_format TEXT NOT NULL, body TEXT NOT NULL, mentions_json TEXT, source_raw_json TEXT, author_json TEXT, visibility TEXT, visibility_detail TEXT, PRIMARY KEY (record_id, comment_id))`**
   - インデックス：`(record_id, created_at)`。`created_at` / `updated_at` は UTC の RFC 3339 へ正規化する。`mentions_json` は `Entity[]`。`author_json` / `visibility` / `visibility_detail` は v1.1.0 末尾任意列。
6. **`record_history(record_id TEXT NOT NULL, event_id TEXT NOT NULL, occurred_at TEXT, actor_id TEXT, actor_name TEXT, kind TEXT NOT NULL, summary TEXT, changes_json TEXT, source_raw_json TEXT, actor_json TEXT, PRIMARY KEY (record_id, event_id))`**
   - インデックス：`(record_id, occurred_at)`。`occurred_at` は UTC の RFC 3339 へ正規化する。`actor_json` は v1.1.0 末尾任意列。
   - `kind` の既知値：`created` / `updated` / `deleted` / `restored` / `status_changed` / `assigned` / `commented` / `other`。未知の値は保持します（§2）。
7. **`records_fts USING fts5(record_id UNINDEXED, search_text, tokenize = 'trigram')`**（推奨・任意索引）
   - 日本語部分一致向け全文検索索引（3文字未満の検索語はリーダー側で `LIKE` フォールバックする）。新規作成時は `search_text` を Unicode NFKC 正規化＋小文字化して格納し、リーダーはクエリ側も NFKC 正規化（NFKC 未適用の旧アーカイブとの互換のため原文との OR 照合）で検索する。超大容量コレクション等で本テーブルが省略されている場合、リーダーは `records` / `record_comments` に対する `LIKE` 検索へ安全にフォールバックする。
   - 索引対象は主キー・作成者／更新者名・フィールド値（ユーザーの `email` 等を含む）・本文・コメント本文・コメント投稿者名・履歴の要約です。

---

## 6. リレーションモデルと解決状態の語彙

### リレーション種別（`relations[*].type`）
- `reference`：一般的な外部キー・レコード ID 参照（`cardinality: 'one' | 'many'`）。参照先（`targets`）を複数持てます（多態参照）。
- `lookup`：キー照合と値のスナップショットコピーを伴う参照（`fieldMappings` によりコピー済み原値を変更せずマスタ現在値との差分を通知）。参照先は 1 つです。
- `relatedRecords`：結合条件（`join`）・構造化フィルター AST（`filter`）・構造化ソート（`sort`）に基づく関連レコード一覧。動的関数や未対応方言を含む条件式は `sourceFilter.evaluable = false` として保存し、評価側で黙殺せず `unsupported` を返す。参照先は 1 つです。
- `action`：システム間の転記・連携アクション定義の参照情報（読み取り専用のため実行再現は行わない）。参照先は 1 つです。

### 照合キー（`RelationKeyRef`）

照合に使うキーは、名前から推測せず明示します。

- `{ "kind": "record_id" }`：`records.record_id`（主キー）で照合します。
- `{ "kind": "field", "fieldCode": "<code>", "subtableCode?": "<subtable>" }`：指定フィールドの値で照合します。同一コレクション内の複数サブテーブルでフィールドコードが衝突するシステムでは `subtableCode` を明示して区別します（フィルター AST の各条件でも同様に `subtableCode` を指定可能）。`reference` / `lookup` の参照先キーはトップレベルのフィールドだけを、`relatedRecords` の `targetKey` はサブテーブル内のフィールドも対象にします。文字列キーの照合は **Unicode 正規化を行わず原値一致**（業務コードの全角・半角や表記揺れを暗黙に同一視しない）とし、数値系フィールド（数値系の `sourceType` を持つ `reference` を含む）のみ `"1"` と `1.0` を任意精度十進正規化で同一視します。

### 参照先（`targets[*]`）

```json
{
  "sourceSystem": "kintone",
  "sourceSystemId": "example.cybozu.com",
  "sourceCollectionId": "102",
  "namespace": null,
  "archiveCollectionId": "c002",
  "status": "included",
  "key": { "kind": "field", "fieldCode": "customer_code" }
}
```

- `status` が `included` のときだけ `archiveCollectionId` を持ちます（それ以外は `null`）。
- `reference` / `lookup` では `source.fieldCode` と `targets[*].key` が必須です。参照元フィールドの値（`reference` 型の `key`、または文字列）を、この参照先キーと照合します。`relatedRecords` / `action` では親コレクション側に仮想フィールドが存在しないシステムもあるため `source.fieldCode` を省略でき、表示名は `label` / `name` で指定します。
- **多態参照**：`reference` が複数の参照先を持つ場合、値の `targetSourceCollectionId`（および指定時は `targetNamespace`・`targetSourceSystemId`）と一致する参照先だけで照合します。値が参照先を示さない場合は、全参照先で照合します。
- 主キー以外のキーで照合した結果は、アーカイブ内での推定リンクとして区別されます（`isInferredByKey`）。

### 結合条件（`join`、`relatedRecords` 用）

```json
"join": [
  { "sourceKey": { "kind": "field", "fieldCode": "project_code" }, "targetKey": { "kind": "field", "fieldCode": "project_code" } },
  { "sourceKey": { "kind": "record_id" }, "targetKey": { "kind": "field", "fieldCode": "parent_id" } }
]
```

- 複数の条件はすべて AND で評価します（複合キー結合）。
- 参照元側のキー値が空の条件があると、関連レコードは 0 件です。

### 解決状態（`RelationResolutionStatus`）

| 状態 | 意味 |
| --- | --- |
| `resolved` | 参照先が一意に解決（`lookup` / 単一 `reference`）、複数参照が全件解決、または静的条件の評価が正常完了（`relatedRecords`） |
| `not_included` | 参照先コレクションが本アーカイブに収録されていない |
| `inaccessible` | 取得時に権限不足・削除済み等で参照先へアクセスできなかった |
| `unsupported` | `sourceFilter.evaluable === false`（動的関数・未対応演算子等）、未知のリレーション種別・照合キー種別・フィルター演算子、または定義不足により静的評価できない |
| `not_found` | 完全取得済み参照先に対して一致レコードが 0 件 |
| `ambiguous` | 単一参照／ルックアップで複数レコードが一致し、一意に紐付けられない |
| `partial` | 参照先が部分取得、または複数参照の一部キーが見つからず欠落の可能性がある |

---

## 7. セキュリティおよび保全上の前提

- 元システムのレコード・フィールド単位のアクセス権はアーカイブへ自動継承されません。保管先と共有範囲は利用者が管理します。
- `checksums.json` は破損・改変の検出を支援しますが、同梱ハッシュ単体では真正性や法定保存要件（電子帳簿保存法等）を満たしません。v1.1.0 では `signatures/checksums.json.<ext>`（例: `.jws` / `.sig` / `.tsr`、最大 16 ファイル・各 1 MiB 以下・サブディレクトリ禁止）を `checksums.json` への外部署名・タイムスタンプ配置用の予約領域として定義します。規約に合致するファイルは `unlistedPaths` ではなく `signaturePaths` として分離報告され、規約外の `signatures/` 配下ファイルは未登録ファイルとして検知されます。
- ビューアーはアーカイブ内の HTML / SVG / 実行可能ファイルを実行せず、外部ネットワーク通信を一切発生させません（インライン添付 `herita-attachment://<id>` も inert な `DOMParser` 経由のプレースホルダー変換・同一レコード境界検証・SHA-256 検証・マジックバイト検証を経てのみ描画します）。ZIP Slip・ZIP 爆弾・NFC/NFD および大文字小文字パス衝突・異常な SQLite・XSS を前提にすべての入力を検証します。
