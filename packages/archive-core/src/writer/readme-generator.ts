import type { ArchiveManifest, CollectionAccessScope } from '@herita/archive-format';

const formatAccessScopeLabel = (scope: CollectionAccessScope): string => {
  switch (scope) {
    case 'full':
      return '全件権限';
    case 'scoped':
      return '制限付き権限';
    case 'unknown':
      return '不明';
  }
};

const escapeMdTableCell = (value: string | number): string =>
  String(value)
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\r\n|\r|\n/g, ' ');

export const generateArchiveReadme = (manifest: ArchiveManifest): string => {
  const executedBySuffix = manifest.source.executedBy.code
    ? `${manifest.source.executedBy.code} / ${manifest.source.executedBy.id}`
    : manifest.source.executedBy.id;

  const lines: string[] = [
    '# Herita アーカイブ',
    '',
    'このアーカイブは、業務システムのデータを元のシステムから独立して長期間検索・閲覧できるように保存したパッケージです。',
    '',
    '## 基本情報',
    '',
    `- 形式バージョン: ${manifest.formatVersion}`,
    `- アーカイブID: ${manifest.archiveId}`,
    `- 生成日時: ${manifest.createdAt} (${manifest.timezone})`,
    `- 生成ツール: ${manifest.generator.name} ${manifest.generator.version}`,
    `- 取得元システム: ${manifest.source.system} (${manifest.source.origin})`,
    `- 実行アカウント: ${manifest.source.executedBy.name} (${executedBySuffix})`,
    `- 取得結果ステータス: ${manifest.status}`,
    '',
    '## 収録コレクション',
    '',
    '| 内部ID | 元ID | 名称 | 権限スコープ | 取得件数 | 添付保存/全体 | ステータス |',
    '| --- | --- | --- | --- | ---: | ---: | --- |',
  ];

  for (const col of manifest.collections) {
    lines.push(
      `| ${escapeMdTableCell(col.archiveCollectionId)} | ${escapeMdTableCell(col.sourceCollectionId)} | ${escapeMdTableCell(col.name)} | ${escapeMdTableCell(formatAccessScopeLabel(col.accessScope))} | ${col.exportedRecordCount} | ${col.attachmentSavedCount}/${col.attachmentCount} | ${escapeMdTableCell(col.status)} |`
    );
  }

  if (manifest.excludedCollections.length > 0) {
    lines.push('', '## 未収録の関連コレクション', '');
    for (const ex of manifest.excludedCollections) {
      lines.push(
        `- ${ex.name ?? `コレクション #${ex.sourceCollectionId}`} (ID: ${ex.sourceCollectionId}) — 理由: ${ex.reason}`
      );
    }
  }

  if (manifest.warnings.length > 0) {
    lines.push('', '## 警告', '');
    for (const warning of manifest.warnings) {
      lines.push(`- ${warning}`);
    }
  }

  if (manifest.knownLimitations.length > 0) {
    lines.push('', '## 既知の制約', '');
    for (const limitation of manifest.knownLimitations) {
      lines.push(`- ${limitation}`);
    }
  }

  lines.push('');
  return lines.join('\n');
};
