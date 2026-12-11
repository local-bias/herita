/**
 * ブランド定数（サービス名・公開URL等を一元管理）。
 */
export const BRAND = {
  name: 'herita',
} as const;

/**
 * ビューアーUIの文言集（将来の多言語対応を見据えて一元管理）。
 */
export const MESSAGES = {
  appName: BRAND.name,
  defaultTitle: 'herita — 業務データアーカイブビューアー',
  conceptLead:
    '使わなくなった業務システムをやめても、過去のデータや添付ファイルを、つながりごと手元に残して見返せます。',
  offlineBadge: 'オフライン版で動作中',
  downloadOfflineHtml: 'オフライン版をダウンロード',
  openZip: 'ZIPアーカイブを開く',
  openFolder: '展開フォルダを開く',
  trySample: 'サンプルアーカイブで試す',
  downloadSampleZip: 'サンプルZIPを保存',
  dropHint: 'ここに herita アーカイブ（.zip）をドロップ',
  privacyNotice:
    '業務データはブラウザ内のみで処理され、外部サーバーへ一切送信されません。元の業務システムとの契約がなくても閲覧できます。',
  legalNotice:
    '注意：本ツールおよびアーカイブ形式は、電子帳簿保存法などの法定保存要件（タイムスタンプ・真正性証明等）を単独で満たすものではありません。',
  verification: {
    valid: '記録済みハッシュと一致',
    tampered: '改変・破損を検出',
    incomplete: '一部未登録ファイルあり',
    runFullCheck: '全件整合性チェックを実行',
  },
  scopeStatus: {
    complete_for_scope: '取得完了（指定範囲）',
    partial: '部分取得（欠落可能性あり）',
    failed: '取得失敗',
  },
  accessScope: {
    full: '全件権限',
    scoped: '制限付き権限（欠落可能性あり）',
    unknown: '権限不明',
  },
  relationStatus: {
    resolved: '解決済み',
    not_included: '収録対象外',
    inaccessible: '権限不足等で取得不可',
    unsupported: '評価未対応',
    not_found: '一致なし',
    ambiguous: '複数一致（一意特定不可）',
    partial: '部分取得（不完全の可能性）',
  },
} as const;

export type ViewerTitleState =
  | { kind: 'launcher' }
  | { kind: 'overview'; archiveLabel: string }
  | { kind: 'list'; collectionName: string }
  | { kind: 'detail'; collectionName: string; recordId: string };

/**
 * SPA画面遷移に合わせてブラウザタブ・スクリーンリーダー向けの <title> を生成する。
 */
export const buildDocumentTitle = (state: ViewerTitleState): string => {
  switch (state.kind) {
    case 'launcher':
      return MESSAGES.defaultTitle;
    case 'overview':
      return `概要・検証 — ${state.archiveLabel} | ${BRAND.name}`;
    case 'list':
      return `${state.collectionName} | ${BRAND.name}`;
    case 'detail':
      return `レコード #${state.recordId} — ${state.collectionName} | ${BRAND.name}`;
  }
};
