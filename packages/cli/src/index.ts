import { randomBytes } from 'node:crypto';
import { type BigIntStats, constants as fsConstants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import {
  exportRecordsToCsv,
  exportRecordsToJson,
  type LoadedArchiveCollection,
  migrateArchive,
  type OpenedArchive,
  type RecordSortSpec,
  verifyArchiveSource,
  ZipArchiveSource,
} from '@herita/archive-core';
import { openArchiveFromPath, openArchiveSourceFromPath } from '@herita/archive-core/node';
import {
  ARCHIVE_FORMAT_VERSION,
  type CollectionAccessScope,
  resolveFieldType,
} from '@herita/archive-format';
import { buildSampleDemoArchive } from '@herita/test-fixtures/sample';

declare const __HERITA_CLI_VERSION__: string | undefined;

export type CliIo = {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
};

const DEFAULT_IO: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

const CLI_VERSION = typeof __HERITA_CLI_VERSION__ === 'string' ? __HERITA_CLI_VERSION__ : '1.1.0';
const MAX_QUERY_LIMIT = 10_000;

const HELP_TEXT = `herita CLI v${CLI_VERSION} (format v${ARCHIVE_FORMAT_VERSION})

使い方:
  herita inspect <archive> [--json]
      アーカイブのメタデータ・収録コレクション・警告・起動時検証状態を表示する

  herita verify <archive> [--json] [--quiet]
      checksums.json に基づく全ファイルの SHA-256 整合性検証を実行する
      （正常: 終了コード 0 / 改変・欠損・未登録ファイルあり: 終了コード 1）

  herita query <archive> --collection <col> [--search <text>] [--sort <field[:asc|desc]>] [--limit <n>] [--offset <n>] [--json]
      指定コレクションのレコードを全文検索（1文字〜対応）・並べ替えして表示する
      （--sort の方向を省略した場合は降順 desc。field に "_id" を指定すると主キー順）

  herita export <archive> --collection <col> [--format <csv|json>] [--json-mode <canonical|source_raw>] [--out <file>] [--search <text>] [--no-bom] [--raw-csv]
      指定コレクションのレコードを CSV（既定 UTF-8 BOM付き・数式無害化あり）または JSON へ再出力する
      （--raw-csv を指定すると CSV の数式無害化を無効化し原値のまま出力）

  herita migrate <archive> --out <file.zip> [--allow-tampered] [--json]
      旧プロトタイプ形式（apps/ 構造）または既存アーカイブを検証のうえ現行 v${ARCHIVE_FORMAT_VERSION} 形式 ZIP へ移行・再構築する

  herita sample --out <file.zip>
      動作確認・テスト用の 3 コレクション連携サンプルアーカイブ ZIP を生成する

共通オプション:
  -h, --help      ヘルプを表示
  -v, --version   バージョンを表示
`;

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

const isStrictNonNegativeInt = (raw: string): boolean => /^\d+$/.test(raw);

/** 端末制御文字・ANSI エスケープシーケンスを無害化してテキスト出力の安全性を保つ。 */
const sanitizeTerminalText = (value: string): string => {
  let out = '';
  let i = 0;
  while (i < value.length) {
    const code = value.charCodeAt(i);
    // ESC (0x1b): CSI (\x1b[...) または OSC (\x1b]...\x07 / \x1b\\) をスキップ
    if (code === 0x1b) {
      const next = value.charCodeAt(i + 1);
      if (next === 0x5b) {
        // CSI: 0x40..0x7e で終端
        i += 2;
        while (i < value.length) {
          const c = value.charCodeAt(i++);
          if (c >= 0x40 && c <= 0x7e) break;
        }
        continue;
      }
      if (next === 0x5d) {
        // OSC: BEL (0x07) または ST (ESC \) で終端
        i += 2;
        while (i < value.length) {
          const c = value.charCodeAt(i++);
          if (c === 0x07) break;
          if (c === 0x1b && value.charCodeAt(i) === 0x5c) {
            i++;
            break;
          }
        }
        continue;
      }
      i++;
      continue;
    }
    // タブ (0x09) 以外の C0 / DEL / C1 制御文字を空白化
    if ((code < 0x20 && code !== 0x09) || (code >= 0x7f && code <= 0x9f)) {
      out += ' ';
      i++;
      continue;
    }
    out += value[i]!;
    i++;
  }
  return out;
};

const MAX_SYMLINK_DEPTH = 40;

/**
 * 出力先が未作成ファイルやダングリングシンボリックリンクであっても、
 * 実在する最も近い親ディレクトリ（およびリンク先）を辿って正規化パスを求める。
 */
const resolveCanonicalPathForCheck = async (targetPath: string): Promise<string> => {
  let current = resolve(targetPath);
  for (let depth = 0; depth < MAX_SYMLINK_DEPTH; depth++) {
    try {
      return await realpath(current);
    } catch {
      // 未作成またはダングリングリンクの場合、まず自身がシンボリックリンクか確認
    }
    const linkTarget = await lstat(current)
      .then((info) => (info.isSymbolicLink() ? readlink(current) : null))
      .catch(() => null);
    if (linkTarget !== null) {
      current = resolve(dirname(current), linkTarget);
      continue;
    }

    const trailing: string[] = [];
    let probe = current;
    let followedIntermediateLink = false;
    for (;;) {
      const parent = dirname(probe);
      if (parent === probe) {
        return resolve(probe, ...trailing);
      }
      trailing.unshift(basename(probe));
      probe = parent;
      try {
        const realAncestor = await realpath(probe);
        return resolve(realAncestor, ...trailing);
      } catch {
        // 中間ディレクトリ自体がダングリングシンボリックリンクの場合はリンク先へ展開して再探索する
        const intermediateLink = await lstat(probe)
          .then((info) => (info.isSymbolicLink() ? readlink(probe) : null))
          .catch(() => null);
        if (intermediateLink !== null) {
          current = resolve(dirname(probe), intermediateLink, ...trailing);
          followedIntermediateLink = true;
          break;
        }
      }
    }
    if (!followedIntermediateLink) {
      return current;
    }
  }
  return current;
};

/**
 * 展開形式ディレクトリ配下の全ディレクトリ inode 集合と、任意の対象ファイル inode が含まれるかを調べる。
 * `DT_UNKNOWN` を返すファイルシステム（XFS ftype=0 / NFS / FUSE 等）でも正しく判定するため `lstat` を使用する。
 */
const scanDirectoryTreeInodes = async (
  dirPath: string,
  targetFileInode: { dev: bigint; ino: bigint } | null
): Promise<{ dirInodes: Set<string>; matchesTargetFile: boolean }> => {
  const dirInodes = new Set<string>();
  const rootStat = await lstat(dirPath, { bigint: true }).catch(() => null);
  if (rootStat?.isDirectory()) {
    dirInodes.add(`${rootStat.dev}:${rootStat.ino}`);
  }
  const stack: string[] = [dirPath];
  let matchesTargetFile = false;
  while (stack.length > 0) {
    const currentDir = stack.pop()!;
    const names = await readdir(currentDir).catch(() => null);
    if (!names) continue;
    for (const name of names) {
      const fullPath = join(currentDir, name);
      const entryStat = await lstat(fullPath, { bigint: true }).catch(() => null);
      if (!entryStat) continue;
      if (entryStat.isDirectory()) {
        dirInodes.add(`${entryStat.dev}:${entryStat.ino}`);
        stack.push(fullPath);
      } else if (
        targetFileInode !== null &&
        entryStat.isFile() &&
        entryStat.dev === targetFileInode.dev &&
        entryStat.ino === targetFileInode.ino
      ) {
        matchesTargetFile = true;
      }
    }
  }
  return { dirInodes, matchesTargetFile };
};

/**
 * 出力先パスの実在する親ディレクトリおよびその祖先に、入力アーカイブのディレクトリ inode（bind mount 等を含む）と
 * 一致するディレクトリが含まれていないか調べる。
 */
const hasAncestorMatchingDirInodes = async (
  candidatePath: string,
  inputDirInodes: ReadonlySet<string>
): Promise<boolean> => {
  if (inputDirInodes.size === 0) return false;
  let probe = dirname(candidatePath);
  for (;;) {
    const probeStat = await stat(probe, { bigint: true }).catch(() => null);
    if (probeStat?.isDirectory() && inputDirInodes.has(`${probeStat.dev}:${probeStat.ino}`)) {
      return true;
    }
    const parent = dirname(probe);
    if (parent === probe) {
      return false;
    }
    probe = parent;
  }
};

const isSameOrInsidePath = (basePath: string, candidatePath: string): boolean => {
  const rel = relative(basePath, candidatePath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/**
 * 出力先が入力アーカイブ自身、または展開形式アーカイブ内のパスと重なっていないことを検証し、正規化済みパスを返す。
 */
const assertSafeOutputPath = async (
  inputArg: string,
  outArg: string
): Promise<{
  canonicalInput: string;
  canonicalOut: string;
  inStat: BigIntStats | null;
}> => {
  const inputPath = resolve(inputArg);
  const outPath = resolve(outArg);
  if (isSameOrInsidePath(inputPath, outPath)) {
    throw new CliUsageError(
      '入力アーカイブと同じパス、または入力アーカイブ内部のパスは出力先に指定できません。別の出力先を指定してください。'
    );
  }
  const [canonicalInput, canonicalOut] = await Promise.all([
    resolveCanonicalPathForCheck(inputPath),
    resolveCanonicalPathForCheck(outPath),
  ]);
  if (isSameOrInsidePath(canonicalInput, canonicalOut)) {
    throw new CliUsageError(
      '入力元と出力先が同一の実体、または入力アーカイブ内部（シンボリックリンク先を含む）を指しています。別の出力先を指定してください。'
    );
  }
  const [inStat, outStat] = await Promise.all([
    stat(canonicalInput, { bigint: true }).catch(() => null),
    stat(canonicalOut, { bigint: true }).catch(() => null),
  ]);
  if (
    inStat !== null &&
    outStat !== null &&
    inStat.dev === outStat.dev &&
    inStat.ino === outStat.ino
  ) {
    throw new CliUsageError(
      '入力元と出力先が同一のファイル実体を指しています。別の出力先を指定してください。'
    );
  }
  if (inStat?.isDirectory()) {
    const targetFileInode = outStat?.isFile() ? { dev: outStat.dev, ino: outStat.ino } : null;
    const { dirInodes, matchesTargetFile } = await scanDirectoryTreeInodes(
      canonicalInput,
      targetFileInode
    );
    if (matchesTargetFile) {
      throw new CliUsageError(
        '出力先が入力アーカイブ内部のファイルと同一の実体（ハードリンクまたはマウント先を含む）を指しています。別の出力先を指定してください。'
      );
    }
    if (await hasAncestorMatchingDirInodes(canonicalOut, dirInodes)) {
      throw new CliUsageError(
        '出力先が入力アーカイブ内部のディレクトリ（別マウント先を含む）を指しています。別の出力先を指定してください。'
      );
    }
  }
  return { canonicalInput, canonicalOut, inStat };
};

/**
 * 入力アーカイブとの重複・上書きを防ぎつつ、検証済みの出力先へ安全にファイルを書き出す。
 * 通常ファイルは同一ディレクトリの一時ファイルへ O_CREAT|O_EXCL|O_NOFOLLOW で書き出し、
 * 直前再検証のうえ rename で差し替えることで既存 inode（並行作成されたハードリンク等）の上書きを防ぐ。
 */
const writeOutputFileSafely = async (
  inputArg: string,
  outArg: string,
  data: string | Uint8Array
): Promise<string> => {
  const checked = await assertSafeOutputPath(inputArg, outArg);
  await mkdir(dirname(checked.canonicalOut), { recursive: true });
  const realParent = await realpath(dirname(checked.canonicalOut));
  const finalPath = join(realParent, basename(checked.canonicalOut));
  const rechecked = await assertSafeOutputPath(inputArg, finalPath);

  const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0;
  const existingStat = await stat(finalPath).catch(() => null);
  if (existingStat !== null && !existingStat.isFile()) {
    if (existingStat.isDirectory()) {
      throw new CliUsageError(`出力先がディレクトリを指しています: ${finalPath}`);
    }
    const fh = await open(finalPath, fsConstants.O_WRONLY | noFollowFlag);
    try {
      const fdStat = await fh.stat({ bigint: true });
      if (fdStat.isFile() || fdStat.isDirectory()) {
        throw new CliUsageError(
          '出力先の種類が検証後に変化したため書き込みを中断しました。別の出力先を指定してください。'
        );
      }
      if (
        rechecked.inStat !== null &&
        fdStat.dev === rechecked.inStat.dev &&
        fdStat.ino === rechecked.inStat.ino
      ) {
        throw new CliUsageError(
          '入力元と出力先が同一のファイル実体を指しています。別の出力先を指定してください。'
        );
      }
      await fh.writeFile(data, typeof data === 'string' ? 'utf8' : undefined);
    } finally {
      await fh.close();
    }
    return finalPath;
  }

  const tmpPath = join(
    realParent,
    `.herita-out-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.tmp`
  );
  const fh = await open(
    tmpPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag,
    0o666
  );
  let renamed = false;
  try {
    try {
      await fh.writeFile(data, typeof data === 'string' ? 'utf8' : undefined);
    } finally {
      await fh.close();
    }
    await assertSafeOutputPath(inputArg, finalPath);
    await rename(tmpPath, finalPath);
    renamed = true;
  } finally {
    if (!renamed) {
      await rm(tmpPath, { force: true }).catch(() => {});
    }
  }
  return finalPath;
};

const formatAccessScope = (scope: CollectionAccessScope): string => {
  switch (scope) {
    case 'full':
      return '全件権限';
    case 'scoped':
      return '制限付き権限';
    case 'unknown':
      return '不明';
  }
};

const resolveTargetCollection = (
  archive: OpenedArchive,
  selector: string
): LoadedArchiveCollection => {
  const collections = archive.getCollections();
  const byArchiveId = collections.find((c) => c.manifest.archiveCollectionId === selector);
  if (byArchiveId) return byArchiveId;

  const bySourceId = collections.filter((c) => c.manifest.sourceCollectionId === selector);
  if (bySourceId.length === 1) return bySourceId[0]!;
  if (bySourceId.length > 1) {
    throw new Error(
      `元コレクションID「${selector}」に複数一致しました。内部ID（例: ${bySourceId.map((c) => c.manifest.archiveCollectionId).join(', ')}）で指定してください。`
    );
  }

  const byName = collections.filter((c) => c.manifest.name === selector);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) {
    throw new Error(
      `コレクション名「${selector}」に複数一致しました。内部ID（例: ${byName.map((c) => c.manifest.archiveCollectionId).join(', ')}）で指定してください。`
    );
  }

  const available = collections
    .map(
      (c) =>
        `${c.manifest.archiveCollectionId} (#${c.manifest.sourceCollectionId}: ${c.manifest.name})`
    )
    .join(', ');
  throw new Error(
    `指定されたコレクション「${selector}」が見つかりません。収録コレクション: ${available}`
  );
};

const parseSortOption = (
  raw: string | undefined,
  collection: LoadedArchiveCollection
): RecordSortSpec | undefined => {
  if (!raw) return undefined;
  const parts = raw.split(':');
  if (parts.length > 2) {
    throw new CliUsageError(
      `--sort の形式が不正です（"fieldCode:asc" または "fieldCode:desc"）: ${raw}`
    );
  }
  const fieldCode = parts[0]?.trim();
  if (!fieldCode) {
    throw new CliUsageError(`--sort のフィールドコードが空です: ${raw}`);
  }
  const dirRaw = parts[1]?.trim().toLowerCase();
  if (dirRaw !== undefined && dirRaw !== 'asc' && dirRaw !== 'desc') {
    throw new CliUsageError(`--sort の方向は asc または desc を指定してください: ${raw}`);
  }
  const direction: 'asc' | 'desc' = dirRaw === 'asc' ? 'asc' : 'desc';
  // スキーマにないコード `_id` は主キー（records.record_id）の別名として扱う（同名の実フィールドを優先）
  const schemaField = collection.schema.fields.find((f) => f.code === fieldCode);
  const fieldType = schemaField
    ? resolveFieldType(schemaField.type)
    : fieldCode === '_id'
      ? 'record_id'
      : undefined;
  return { fieldCode, direction, fieldType };
};

const collectIntegrityAndScopeWarnings = (
  archive: OpenedArchive,
  collection: LoadedArchiveCollection
): string[] => {
  const warnings: string[] = [];
  if (archive.startupVerification.status !== 'valid') {
    warnings.push(
      `警告: アーカイブの起動時整合性チェック状態が ${archive.startupVerification.status} です（改変または未登録ファイルの可能性があります）。`
    );
  }
  if (collection.manifest.status !== 'complete_for_scope') {
    warnings.push(
      `注意: コレクション「${collection.manifest.name}」は部分取得（${collection.manifest.status}）のため、権限等による欠落データが存在する可能性があります。`
    );
  }
  return warnings;
};

const handleInspect = async (args: string[], io: CliIo): Promise<number> => {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h', default: false },
      json: { type: 'boolean', default: false },
    },
  });
  if (parsed.values.help) {
    io.stdout(HELP_TEXT);
    return 0;
  }
  const targetPath = parsed.positionals[0];
  if (!targetPath) {
    throw new CliUsageError('アーカイブのパス（ZIP または展開ディレクトリ）を指定してください。');
  }

  const archive = await openArchiveFromPath(targetPath);
  try {
    if (parsed.values.json) {
      io.stdout(
        `${JSON.stringify(
          {
            source: { kind: archive.source.kind, label: archive.source.label },
            formatVariant: archive.formatVariant,
            manifest: archive.manifest,
            relationCount: archive.relations.length,
            startupVerification: archive.startupVerification,
            warnings: archive.warnings,
          },
          null,
          2
        )}\n`
      );
      return 0;
    }

    const { manifest, startupVerification } = archive;
    const formatNote =
      archive.formatVariant === 'legacy-v1-apps'
        ? '（旧プロトタイプ形式・互換読込モード。`herita migrate` で現行形式へ変換可能）'
        : archive.formatVariant === 'legacy-v1-collections'
          ? '（旧 v1.0.0 中間形式・互換読込モード。`herita migrate` で現行形式へ変換可能）'
          : '';
    const lines: string[] = [
      `アーカイブID: ${sanitizeTerminalText(manifest.archiveId)}`,
      `形式バージョン: ${sanitizeTerminalText(manifest.formatVersion)}${formatNote}`,
      `読み込み元: ${sanitizeTerminalText(archive.source.label)} (${archive.source.kind})`,
      `作成日時: ${sanitizeTerminalText(manifest.createdAt)} (${sanitizeTerminalText(manifest.timezone)})`,
      `取得元: ${sanitizeTerminalText(manifest.source.system)} (${sanitizeTerminalText(manifest.source.origin)})`,
      `実行アカウント: ${sanitizeTerminalText(manifest.source.executedBy.name)} (${sanitizeTerminalText(manifest.source.executedBy.id)})`,
      `取得ステータス: ${manifest.status}`,
      `起動時整合性: ${startupVerification.status} (${startupVerification.verifiedCount}/${startupVerification.totalTrackedCount} 検証済み)`,
      '',
      `収録コレクション (${manifest.collections.length}):`,
    ];

    for (const col of manifest.collections) {
      const rootMark = col.isRoot ? ' [起点]' : '';
      lines.push(
        `  - ${sanitizeTerminalText(col.archiveCollectionId)} (#${sanitizeTerminalText(col.sourceCollectionId)}) ${sanitizeTerminalText(col.name)}${rootMark}: ${col.exportedRecordCount}件 / 添付 ${col.attachmentSavedCount}/${col.attachmentCount} / ${formatAccessScope(col.accessScope)} / ${col.status}`
      );
    }

    if (manifest.excludedCollections.length > 0) {
      lines.push('', `未収録の関連コレクション (${manifest.excludedCollections.length}):`);
      for (const ex of manifest.excludedCollections) {
        lines.push(
          `  - #${sanitizeTerminalText(ex.sourceCollectionId)} ${sanitizeTerminalText(ex.name ?? '(名称不明)')} (${sanitizeTerminalText(ex.reason)})`
        );
      }
    }

    const allWarnings = [...manifest.warnings, ...archive.warnings];
    if (allWarnings.length > 0) {
      lines.push('', `警告 (${allWarnings.length}):`);
      for (const w of allWarnings) {
        lines.push(`  - ${sanitizeTerminalText(w)}`);
      }
    }

    io.stdout(`${lines.join('\n')}\n`);
    return 0;
  } finally {
    await archive.closeAsync();
  }
};

const handleVerify = async (args: string[], io: CliIo): Promise<number> => {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h', default: false },
      json: { type: 'boolean', default: false },
      quiet: { type: 'boolean', short: 'q', default: false },
    },
  });
  if (parsed.values.help) {
    io.stdout(HELP_TEXT);
    return 0;
  }
  const targetPath = parsed.positionals[0];
  if (!targetPath) {
    throw new CliUsageError('検証対象のアーカイブパスを指定してください。');
  }

  try {
    const source = await openArchiveSourceFromPath(targetPath);
    try {
      const report = await verifyArchiveSource(source);
      if (parsed.values.json) {
        io.stdout(`${JSON.stringify(report, null, 2)}\n`);
      } else if (!parsed.values.quiet) {
        io.stdout(
          `検証ステータス: ${report.status} (${report.verifiedCount}/${report.totalTrackedCount} ファイル一致)\n`
        );
        for (const m of report.mismatches) {
          io.stdout(
            `  [不一致] ${sanitizeTerminalText(m.path)}: ${m.reason}${m.errorMessage ? ` (${sanitizeTerminalText(m.errorMessage)})` : ''}\n`
          );
        }
        for (const u of report.unlistedPaths) {
          io.stdout(`  [未登録] ${sanitizeTerminalText(u)}\n`);
        }
        for (const s of report.signaturePaths) {
          io.stdout(`  [外部署名（SHA-256 対象外・署名未検証）] ${sanitizeTerminalText(s)}\n`);
        }
      }
      return report.status === 'valid' ? 0 : 1;
    } finally {
      await source.close?.();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (parsed.values.json) {
      io.stdout(
        `${JSON.stringify(
          {
            scope: 'full',
            status: 'error',
            error: message,
          },
          null,
          2
        )}\n`
      );
    } else if (!parsed.values.quiet) {
      io.stderr(`エラー: ${sanitizeTerminalText(message)}\n`);
    }
    return 1;
  }
};

const handleQuery = async (args: string[], io: CliIo): Promise<number> => {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h', default: false },
      collection: { type: 'string', short: 'c' },
      search: { type: 'string', short: 's' },
      sort: { type: 'string' },
      limit: { type: 'string', short: 'n', default: '20' },
      offset: { type: 'string', default: '0' },
      json: { type: 'boolean', default: false },
    },
  });
  if (parsed.values.help) {
    io.stdout(HELP_TEXT);
    return 0;
  }
  const targetPath = parsed.positionals[0];
  if (!targetPath) {
    throw new CliUsageError('アーカイブパスを指定してください。');
  }

  if (
    !isStrictNonNegativeInt(parsed.values.limit) ||
    !isStrictNonNegativeInt(parsed.values.offset)
  ) {
    throw new CliUsageError('--limit と --offset は非負整数で指定してください。');
  }
  const rawLimit = Number(parsed.values.limit);
  const offset = Number(parsed.values.offset);
  if (rawLimit < 1 || !Number.isSafeInteger(rawLimit) || !Number.isSafeInteger(offset)) {
    throw new CliUsageError(
      '--limit は 1 以上、--offset は 0 以上の安全な整数で指定してください。'
    );
  }
  const effectiveLimit = Math.min(rawLimit, MAX_QUERY_LIMIT);

  const archive = await openArchiveFromPath(targetPath);
  try {
    const collection = parsed.values.collection
      ? resolveTargetCollection(archive, parsed.values.collection)
      : archive.getRootCollection();
    if (!collection) {
      throw new Error('アーカイブ内に収録コレクションがありません。');
    }

    const sort = parseSortOption(parsed.values.sort, collection);
    const result = collection.reader.queryRecords({
      search: parsed.values.search,
      sort,
      limit: effectiveLimit,
      offset,
    });
    const warnings = collectIntegrityAndScopeWarnings(archive, collection);

    if (parsed.values.json) {
      io.stdout(
        `${JSON.stringify(
          {
            archiveCollectionId: collection.manifest.archiveCollectionId,
            collectionName: collection.manifest.name,
            scopeStatus: collection.manifest.status,
            startupVerificationStatus: archive.startupVerification.status,
            warnings,
            total: result.total,
            limit: effectiveLimit,
            offset,
            records: result.records.map((r) => ({
              recordId: r.recordId,
              revision: r.revision,
              fields: r.fields,
            })),
          },
          null,
          2
        )}\n`
      );
      return 0;
    }

    for (const w of warnings) {
      io.stderr(`${sanitizeTerminalText(w)}\n`);
    }

    const previewFields = collection.schema.fields
      .filter((f) => {
        const type = resolveFieldType(f.type);
        return type !== 'related_list' && type !== 'subtable' && type !== 'file';
      })
      .slice(0, 4);

    io.stdout(
      `${sanitizeTerminalText(collection.manifest.name)} (${sanitizeTerminalText(collection.manifest.archiveCollectionId)}) — 該当 ${result.total} 件中 ${result.records.length} 件表示 (offset=${offset})\n`
    );
    for (const rec of result.records) {
      const summary = previewFields
        .map((f) => {
          const val = rec.fields[f.code];
          const str =
            typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean'
              ? String(val)
              : val !== null && val !== undefined
                ? JSON.stringify(val)
                : '';
          return `${sanitizeTerminalText(f.label)}=${sanitizeTerminalText(str)}`;
        })
        .join(' | ');
      io.stdout(`  #${sanitizeTerminalText(rec.recordId)}  ${summary}\n`);
    }
    return 0;
  } finally {
    await archive.closeAsync();
  }
};

const handleExport = async (args: string[], io: CliIo): Promise<number> => {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h', default: false },
      collection: { type: 'string', short: 'c' },
      format: { type: 'string', short: 'f', default: 'csv' },
      'json-mode': { type: 'string', default: 'canonical' },
      out: { type: 'string', short: 'o' },
      search: { type: 'string', short: 's' },
      'no-bom': { type: 'boolean', default: false },
      'raw-csv': { type: 'boolean', default: false },
    },
  });
  if (parsed.values.help) {
    io.stdout(HELP_TEXT);
    return 0;
  }
  const targetPath = parsed.positionals[0];
  if (!targetPath) {
    throw new CliUsageError('アーカイブパスを指定してください。');
  }

  const format = parsed.values.format.toLowerCase();
  if (format !== 'csv' && format !== 'json') {
    throw new CliUsageError('--format は csv または json を指定してください。');
  }

  const jsonMode = parsed.values['json-mode'].toLowerCase();
  if (jsonMode !== 'canonical' && jsonMode !== 'source_raw') {
    throw new CliUsageError('--json-mode は canonical または source_raw を指定してください。');
  }

  if (parsed.values.out !== undefined && parsed.values.out.trim() === '') {
    throw new CliUsageError('--out には空でない出力先ファイルパスを指定してください。');
  }

  if (parsed.values.out) {
    await assertSafeOutputPath(targetPath, parsed.values.out);
  }

  const archive = await openArchiveFromPath(targetPath);
  try {
    const collection = parsed.values.collection
      ? resolveTargetCollection(archive, parsed.values.collection)
      : archive.getRootCollection();
    if (!collection) {
      throw new Error('アーカイブ内に収録コレクションがありません。');
    }

    for (const w of collectIntegrityAndScopeWarnings(archive, collection)) {
      io.stderr(`${sanitizeTerminalText(w)}\n`);
    }

    const records = parsed.values.search
      ? collection.reader.queryAllMatchingRecords({ search: parsed.values.search })
      : collection.reader.listAllRecords();

    const output =
      format === 'csv'
        ? exportRecordsToCsv(records, collection.schema.fields, {
            includeBom: !parsed.values['no-bom'],
            sanitizeFormulas: !parsed.values['raw-csv'],
          })
        : exportRecordsToJson(records, { mode: jsonMode });

    if (parsed.values.out) {
      const outPath = await writeOutputFileSafely(targetPath, parsed.values.out, output);
      io.stderr(
        `${sanitizeTerminalText(collection.manifest.name)} から ${records.length} 件を ${sanitizeTerminalText(outPath)} へ出力しました (${format.toUpperCase()})。\n`
      );
    } else {
      io.stdout(output);
    }
    return 0;
  } finally {
    await archive.closeAsync();
  }
};

const handleMigrate = async (args: string[], io: CliIo): Promise<number> => {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h', default: false },
      out: { type: 'string', short: 'o' },
      'allow-tampered': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });
  if (parsed.values.help) {
    io.stdout(HELP_TEXT);
    return 0;
  }
  const inputArg = parsed.positionals[0];
  if (!inputArg) {
    throw new CliUsageError(
      '移行元のアーカイブパス（ZIP または展開ディレクトリ）を指定してください。'
    );
  }
  const outArg = parsed.values.out ?? parsed.positionals[1];
  if (!outArg || outArg.trim() === '') {
    throw new CliUsageError(
      '出力先 ZIP ファイルパス（例: --out ./migrated.herita.zip）を指定してください。'
    );
  }

  const inputPath = resolve(inputArg);
  const outPath = resolve(outArg);
  await assertSafeOutputPath(inputPath, outPath);

  const source = await openArchiveSourceFromPath(inputPath);
  let migrated: Awaited<ReturnType<typeof migrateArchive>>;
  try {
    migrated = await migrateArchive(source, {
      allowTampered: parsed.values['allow-tampered'],
      generator: { name: 'herita-cli-migrate', version: CLI_VERSION },
    });
  } finally {
    await source.close?.();
  }

  // 生成した新アーカイブの整合性を書き出し前に自己検証
  const outputSource = await ZipArchiveSource.fromBytes(migrated.bundle.zipBytes, outPath);
  const outputVerification = await verifyArchiveSource(outputSource);
  if (outputVerification.status !== 'valid') {
    throw new Error(
      `移行後アーカイブの自己検証に失敗しました (status: ${outputVerification.status})。`
    );
  }

  const writtenPath = await writeOutputFileSafely(inputPath, outPath, migrated.bundle.zipBytes);

  if (parsed.values.json) {
    io.stdout(
      `${JSON.stringify(
        {
          inputPath,
          outputPath: writtenPath,
          sourceFormatVariant: migrated.sourceFormatVariant,
          sourceVerification: migrated.sourceVerification,
          outputVerification,
          collectionIdMap: migrated.collectionIdMap,
          collectionCount: migrated.bundle.manifest.collections.length,
          bytes: migrated.bundle.zipBytes.byteLength,
        },
        null,
        2
      )}\n`
    );
    return 0;
  }

  const mapped = Object.entries(migrated.collectionIdMap)
    .map(([from, to]) => `${from}→${to}`)
    .join(', ');
  io.stdout(
    `アーカイブを現行 v${ARCHIVE_FORMAT_VERSION} 形式へ移行しました: ${writtenPath} (${migrated.bundle.manifest.collections.length}コレクション [${mapped}], ${migrated.bundle.zipBytes.byteLength} bytes, 元形式: ${migrated.sourceFormatVariant}, 検証: ${outputVerification.status})\n`
  );
  return 0;
};

const handleSample = async (args: string[], io: CliIo): Promise<number> => {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h', default: false },
      out: { type: 'string', short: 'o' },
    },
  });
  if (parsed.values.help) {
    io.stdout(HELP_TEXT);
    return 0;
  }
  const outArg = parsed.values.out ?? parsed.positionals[0];
  if (!outArg || outArg.trim() === '') {
    throw new CliUsageError(
      '出力先ファイルパス（例: --out ./sample-archive.zip）を指定してください。'
    );
  }

  const outPath = resolve(outArg);
  const existingOutStat = await lstat(outPath).catch(() => null);
  if (existingOutStat?.isDirectory()) {
    throw new CliUsageError(
      `出力先にはディレクトリではなくファイルパスを指定してください: ${outPath}`
    );
  }
  const built = await buildSampleDemoArchive();
  await mkdir(dirname(outPath), { recursive: true });
  const realParent = await realpath(dirname(outPath));
  const finalPath = join(realParent, basename(outPath));
  const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0;
  const tmpPath = join(
    realParent,
    `.herita-sample-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.tmp`
  );
  const fh = await open(
    tmpPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag,
    0o666
  );
  let renamed = false;
  try {
    try {
      await fh.writeFile(built.zipBytes);
    } finally {
      await fh.close();
    }
    await rename(tmpPath, finalPath);
    renamed = true;
  } finally {
    if (!renamed) {
      await rm(tmpPath, { force: true }).catch(() => {});
    }
  }
  io.stdout(
    `サンプルアーカイブを生成しました: ${finalPath} (${built.manifest.collections.length}コレクション, ${built.zipBytes.byteLength} bytes)\n`
  );
  return 0;
};

/**
 * Herita CLI のエントリポイント（テストしやすいよう終了コードを返す）。
 */
export const runCli = async (argv: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> => {
  const [command, ...rest] = argv;

  if (!command || command === '-h' || command === '--help' || command === 'help') {
    io.stdout(HELP_TEXT);
    return 0;
  }

  if (command === '-v' || command === '--version') {
    io.stdout(`herita ${CLI_VERSION} (format v${ARCHIVE_FORMAT_VERSION})\n`);
    return 0;
  }

  try {
    switch (command) {
      case 'inspect':
        return await handleInspect(rest, io);
      case 'verify':
        return await handleVerify(rest, io);
      case 'query':
        return await handleQuery(rest, io);
      case 'export':
        return await handleExport(rest, io);
      case 'migrate':
        return await handleMigrate(rest, io);
      case 'sample':
        return await handleSample(rest, io);
      default:
        io.stderr(
          `エラー: 未知のサブコマンド "${sanitizeTerminalText(command)}" です。"herita --help" を参照してください。\n`
        );
        return 2;
    }
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    const isUsage =
      error instanceof CliUsageError ||
      (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS_'));
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`エラー: ${sanitizeTerminalText(message)}\n`);
    return isUsage ? 2 : 1;
  }
};
