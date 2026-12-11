import { delimiter } from 'node:path';
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ArchiveRegistry } from './archive-registry.ts';
import { createHeritaMcpServer } from './server.ts';

declare const __HERITA_MCP_VERSION__: string | undefined;
const MCP_CLI_VERSION =
  typeof __HERITA_MCP_VERSION__ === 'string' ? __HERITA_MCP_VERSION__ : '1.1.0';

const HELP_TEXT = `herita-mcp v${MCP_CLI_VERSION} — ローカル・読み取り専用・単一ユーザー MCP サーバー

使い方:
  herita-mcp [--allow-tampered] <archive-path-1> [archive-path-2 ...]
  HERITA_ARCHIVES="/path/to/a.zip:/path/to/b-dir" herita-mcp [--allow-tampered]

オプション:
  --allow-tampered  起動時チェックサム不一致のあるアーカイブも警告付きでマウントを許可する
                    （既定では改変・破損を検出したアーカイブの起動を拒否します）
  -h, --help        ヘルプを表示
  -v, --version     バージョンを表示

説明:
  手元の Herita アーカイブ（ZIP または展開ディレクトリ）を stdio MCP 経由で
  Claude Desktop / Cursor / Antigravity 等のクライアントから読み取り専用で検索・参照します。
  外部通信・書き込み操作は一切行いません。
`;

export const resolveArchivePathsFromArgsAndEnv = (
  positionals: readonly string[],
  env: Record<string, string | undefined> = process.env
): string[] => {
  if (positionals.length > 0) {
    return [...positionals];
  }
  const envVal = env.HERITA_ARCHIVES?.trim();
  if (!envVal) return [];
  return envVal
    .split(delimiter)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
};

export const runMcpCli = async (argv: readonly string[]): Promise<number> => {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
        'allow-tampered': { type: 'boolean', default: false },
      },
    });
  } catch (error) {
    process.stderr.write(`エラー: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  if (parsed.values.help) {
    process.stderr.write(HELP_TEXT);
    return 0;
  }
  if (parsed.values.version) {
    process.stderr.write(`herita-mcp ${MCP_CLI_VERSION}\n`);
    return 0;
  }

  const archivePaths = resolveArchivePathsFromArgsAndEnv(parsed.positionals);
  if (archivePaths.length === 0) {
    process.stderr.write(
      'エラー: マウントするアーカイブのパスを引数または環境変数 HERITA_ARCHIVES で 1 件以上指定してください。\n'
    );
    return 2;
  }

  let registry: ArchiveRegistry | null = null;
  try {
    registry = await ArchiveRegistry.fromPaths(archivePaths, {
      allowTampered: parsed.values['allow-tampered'] === true,
    });
    const server = createHeritaMcpServer(registry);
    const transport = new StdioServerTransport();

    let shuttingDown = false;
    const shutdown = async (exitAfter: boolean) => {
      if (shuttingDown) return;
      shuttingDown = true;
      try {
        await server.close();
      } catch {
        // ignore close error
      }
      if (registry) {
        await registry.closeAll();
      }
      if (exitAfter) {
        process.exit(0);
      }
    };

    transport.onclose = () => {
      void shutdown(false);
    };
    process.stdin.once('end', () => {
      void shutdown(false);
    });
    process.stdin.once('close', () => {
      void shutdown(false);
    });
    process.once('SIGINT', () => {
      void shutdown(true);
    });
    process.once('SIGTERM', () => {
      void shutdown(true);
    });

    await server.connect(transport);
    process.stderr.write(
      `[herita-mcp] Ready (read-only). Mounted ${registry.list().length} archive(s): ${registry
        .list()
        .map((m) => m.mountId)
        .join(', ')}\n`
    );
    return 0;
  } catch (error) {
    if (registry) {
      await registry.closeAll();
    }
    process.stderr.write(
      `[herita-mcp] 起動に失敗しました: ${error instanceof Error ? error.message : String(error)}\n`
    );
    return 1;
  }
};
