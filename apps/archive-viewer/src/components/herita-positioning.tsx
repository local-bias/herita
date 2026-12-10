import { Archive, ArrowRightLeft, CalendarClock } from 'lucide-react';
import { useId } from 'react';
import { Badge } from '@/components/ui/badge.tsx';

const COMPARISON_COLUMNS = {
  backup: 'バックアップ・リストア製品',
  herita: 'herita（業務データアーカイブ）',
} as const;

const COMPARISON_ROWS = [
  {
    item: '主目的',
    backup: '稼働中のシステムを復旧する',
    herita: '元システムから独立してデータを利用する',
  },
  {
    item: '主な利用時点',
    backup: '障害・誤操作の発生時',
    herita: '廃止・移行・過年度切り出し・任意の保全時',
  },
  {
    item: '保存内容',
    backup: '復旧に必要なデータ',
    herita: 'レコード・スキーマ・添付・アプリ間の関係性・取得証跡',
  },
  {
    item: '利用方法',
    backup: '元のシステムへの復元',
    herita: '読み取り専用ビューアー・CSV/JSON再出力・CLI・ローカルMCP',
  },
  {
    item: '解約・終了後',
    backup: '元システムや製品仕様に依存',
    herita: '手元ストレージと独立ビューアーで閲覧を継続',
  },
] as const;

const USE_CASES = [
  {
    title: 'アプリの廃止・統廃合',
    description:
      '使わなくなった業務アプリを整理しつつ、過去の取引データ・添付ファイル・関連アプリとのつながりを手元に残せます。',
    icon: Archive,
  },
  {
    title: '他サービスへの移行・解約',
    description:
      'システムの乗り換えや契約終了によって旧環境を維持できなくなっても、必要な過去履歴だけを独立して検索・閲覧し続けられます。',
    icon: ArrowRightLeft,
  },
  {
    title: '過年度データの分離保管',
    description:
      '現行の業務環境から過年度分を切り出して軽く保ちながら、原本を変更しない読み取り専用形式で参照性を確保できます。',
    icon: CalendarClock,
  },
] as const;

const LIFECYCLE_STEPS = [
  {
    step: 'STEP 01',
    title: '業務システムから書き出す',
    description:
      'エクスポーターでレコード・フィールド定義・添付ファイル・アプリ間参照を取得し、SHA-256 チェックサム付きで出力します。',
    isCurrent: false,
  },
  {
    step: 'STEP 02',
    title: '手元のストレージに保管する',
    description:
      'ZIP または展開フォルダ（JSON・SQLite・独立添付ファイル）として PC や自社ストレージに保管します。業務データを外部サーバーへは預けません。',
    isCurrent: false,
  },
  {
    step: 'STEP 03',
    title: 'ビューアー等で開いて活用する',
    description:
      'この読み取り専用ビューアー（Web / 単一 HTML オフライン版）で検索・関連参照・整合性検証・CSV/JSON 再出力ができるほか、CLI やローカル MCP にも対応します。',
    isCurrent: true,
  },
] as const;

export const HeritaPositioning = () => {
  const comparisonHeadingId = useId();

  return (
    <>
      <section className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <h2 id={comparisonHeadingId} className="text-heading-2 text-foreground">
            herita の位置づけ — バックアップとの違い
          </h2>
          <p className="max-w-[44em] text-body-sm text-muted-foreground">
            稼働中システムの復旧を目的とするバックアップ・リストア製品とは役割が異なります。
            システムを手放したあとも、業務データを独立したかたちで読み取り・活用し続けるためのアーカイブです。
          </p>
        </div>

        <section
          tabIndex={0}
          aria-labelledby={comparisonHeadingId}
          className="hr-table-wrap hr-table-wrap--stacked"
        >
          <table className="hr-table hr-table--comparison">
            <caption className="sr-only">バックアップ・リストア製品と herita の比較</caption>
            <thead>
              <tr>
                <th scope="col">項目</th>
                <th scope="col">{COMPARISON_COLUMNS.backup}</th>
                <th scope="col" className="hr-table__col-herita">
                  {COMPARISON_COLUMNS.herita}
                </th>
              </tr>
            </thead>
            <tbody>
              {COMPARISON_ROWS.map((row) => (
                <tr key={row.item}>
                  <th scope="row">{row.item}</th>
                  <td data-label={COMPARISON_COLUMNS.backup} className="text-muted-foreground">
                    {row.backup}
                  </td>
                  <td data-label={COMPARISON_COLUMNS.herita} className="hr-table__col-herita">
                    {row.herita}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </section>

      <section className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <h2 className="text-heading-2 text-foreground">主な利用場面</h2>
          <p className="max-w-[44em] text-body-sm text-muted-foreground">
            「ソフトは入れ替わっても、過去の業務データと文脈は残す」ことが求められる場面を想定しています。
          </p>
        </div>

        <ul className="grid gap-4 md:grid-cols-3">
          {USE_CASES.map((useCase) => {
            const Icon = useCase.icon;
            return (
              <li
                key={useCase.title}
                className="flex flex-col gap-2 rounded-lg border border-border bg-card p-5"
              >
                <Icon className="size-5 text-primary" aria-hidden="true" />
                <h3 className="text-heading-3 text-foreground">{useCase.title}</h3>
                <p className="text-body-sm text-muted-foreground">{useCase.description}</p>
              </li>
            );
          })}
        </ul>
      </section>

      <section className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <h2 className="text-heading-2 text-foreground">
            アーカイブのしくみとこのビューアーの役割
          </h2>
          <p className="max-w-[44em] text-body-sm text-muted-foreground">
            業務データを提供者のサーバーに預けず、利用者の手元で完結する設計です。まずは kintone
            から対応し、アーカイブ形式は特定製品に縛られないオープン仕様（v1）を採用しています。
          </p>
        </div>

        <ol className="grid gap-4 md:grid-cols-3">
          {LIFECYCLE_STEPS.map((item) => (
            <li
              key={item.step}
              className="flex flex-col gap-2 rounded-lg border border-border bg-card p-5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-meta text-muted-foreground">{item.step}</span>
                {item.isCurrent ? <Badge variant="info">この画面</Badge> : null}
              </div>
              <h3 className="text-heading-3 text-foreground">{item.title}</h3>
              <p className="text-body-sm text-muted-foreground">{item.description}</p>
            </li>
          ))}
        </ol>
      </section>
    </>
  );
};
