import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  discoverPublishablePackages,
  extractLastJson,
  extractNpmError,
  isAlreadyPublishedError,
  isTransientError,
  isVersionPublished,
  parseCliArgs,
  publishPackagesSequentially,
  resolveWorkspaceDirs,
  sortPackagesTopologically,
} from './publish-packages.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('publish-packages discovery & ordering', () => {
  it('discovers public herita packages in topological dependency order', () => {
    const { packages } = discoverPublishablePackages(REPO_ROOT);
    const names = packages.map((pkg) => pkg.name);

    expect(names).toEqual([
      '@herita/archive-format',
      '@herita/archive-core',
      '@herita/cli',
      '@herita/relation-engine',
      '@herita/mcp',
    ]);
    expect(names).not.toContain('@herita/archive-viewer');
    expect(names).not.toContain('@herita/test-fixtures');

    for (const pkg of packages) {
      expect(pkg.access).toBe('public');
    }
  });

  it('throws on circular dependencies', () => {
    expect(() =>
      sortPackagesTopologically([
        { name: '@herita/a', dependencies: ['@herita/b'] },
        { name: '@herita/b', dependencies: ['@herita/a'] },
      ])
    ).toThrow(/Circular dependency/);
  });

  it('applies negation patterns in pnpm-workspace.yaml resolution', () => {
    const dirs = resolveWorkspaceDirs(REPO_ROOT, ['packages/*', '!packages/cli']);
    expect(dirs.some((d) => d.endsWith(path.join('packages', 'archive-core')))).toBe(true);
    expect(dirs.some((d) => d.endsWith(path.join('packages', 'cli')))).toBe(false);
  });
});

describe('publish-packages error classification', () => {
  it('extracts last JSON object after noisy lifecycle output', () => {
    const noisy = [
      'npm notice Publishing to https://registry.npmjs.org/',
      '{"stage":"prepare"}',
      'npm error code TLOG_CREATE_ENTRY_ERROR',
      JSON.stringify({
        error: {
          code: 'TLOG_CREATE_ENTRY_ERROR',
          summary: 'error creating tlog entry - (500) unexpected result from transparency log',
          detail: '',
        },
      }),
    ].join('\n');

    expect(extractLastJson(noisy)).toEqual({
      error: {
        code: 'TLOG_CREATE_ENTRY_ERROR',
        summary: 'error creating tlog entry - (500) unexpected result from transparency log',
        detail: '',
      },
    });
    expect(extractNpmError({ stderr: noisy, stdout: '' })?.code).toBe('TLOG_CREATE_ENTRY_ERROR');
  });

  it('classifies TLOG_CREATE_ENTRY_ERROR and 5xx/network errors as transient', () => {
    expect(
      isTransientError({
        stderr: JSON.stringify({
          error: {
            code: 'TLOG_CREATE_ENTRY_ERROR',
            summary: 'error creating tlog entry - (500) unexpected result from transparency log',
          },
        }),
      })
    ).toBe(true);

    expect(
      isTransientError({
        stderr: 'npm error code E503\nnpm error 503 Service Unavailable',
      })
    ).toBe(true);

    expect(
      isTransientError({
        stderr: 'request failed, reason: socket hang up',
      })
    ).toBe(true);

    expect(
      isTransientError({
        stderr: 'TypeError: fetch failed (UND_ERR_SOCKET)',
      })
    ).toBe(true);
  });

  it('does not classify auth, validation, or conflict errors as transient even if detail mentions 500', () => {
    expect(
      isTransientError({
        stderr: JSON.stringify({
          error: {
            code: 'E403',
            summary: '403 Forbidden (ref 500)',
          },
        }),
      })
    ).toBe(false);

    expect(
      isTransientError({
        stderr: 'npm error code E400\nnpm error invalid payload (500)',
      })
    ).toBe(false);

    expect(extractNpmError({ stderr: '{"error":"plain string"}', stdout: '' })).toBeNull();

    expect(
      isTransientError({
        stderr: JSON.stringify({
          error: {
            code: 'E401',
            summary: 'Unauthorized',
          },
        }),
      })
    ).toBe(false);

    expect(
      isTransientError({
        stderr: JSON.stringify({
          error: {
            code: 'EOTP',
            summary: 'One-time password required',
          },
        }),
      })
    ).toBe(false);
  });

  it('detects already-published E403 conflict', () => {
    expect(
      isAlreadyPublishedError({
        stderr: JSON.stringify({
          error: {
            code: 'E403',
            summary: 'You cannot publish over the previously published versions: 1.2.1.',
          },
        }),
      })
    ).toBe(true);
  });
});

describe('isVersionPublished', () => {
  const baseCtx = {
    sleep: async () => {},
    maxAttempts: 3,
    retryDelayMs: 10,
    log: () => {},
    warn: () => {},
  };

  it('handles npm 11 empty stdout as unpublished and npm 12 array output as published', async () => {
    const unpublished = await isVersionPublished(
      { name: '@herita/relation-engine', version: '1.1.1' },
      {
        ...baseCtx,
        exec: async () => ({ code: 0, stdout: '', stderr: '' }),
      }
    );
    expect(unpublished).toBe(false);

    const publishedNpm12 = await isVersionPublished(
      { name: '@herita/archive-core', version: '1.2.1' },
      {
        ...baseCtx,
        exec: async () => ({
          code: 0,
          stdout: JSON.stringify([{ name: '@herita/archive-core', version: '1.2.1' }]),
          stderr: '',
        }),
      }
    );
    expect(publishedNpm12).toBe(true);
  });

  it('treats E404 as unpublished and retries transient E503 errors', async () => {
    const notFound = await isVersionPublished(
      { name: '@herita/new-pkg', version: '1.0.0' },
      {
        ...baseCtx,
        exec: async () => ({
          code: 1,
          stdout: '',
          stderr: JSON.stringify({ error: { code: 'E404', summary: '404 Not Found' } }),
        }),
      }
    );
    expect(notFound).toBe(false);

    let calls = 0;
    const sleeps = [];
    const retried = await isVersionPublished(
      { name: '@herita/archive-core', version: '1.2.1' },
      {
        ...baseCtx,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        exec: async () => {
          calls += 1;
          if (calls === 1) {
            return {
              code: 1,
              stdout: '',
              stderr: JSON.stringify({ error: { code: 'E503', summary: 'Service Unavailable' } }),
            };
          }
          return {
            code: 0,
            stdout: JSON.stringify({ name: '@herita/archive-core', version: '1.2.1' }),
            stderr: '',
          };
        },
      }
    );
    expect(retried).toBe(true);
    expect(calls).toBe(2);
    expect(sleeps).toEqual([10]);
  });

  it('throws on permanent registry error and malformed exit-0 output, and retries exit-0 transient JSON errors', async () => {
    let calls = 0;
    await expect(
      isVersionPublished(
        { name: '@herita/archive-core', version: '1.2.1' },
        {
          ...baseCtx,
          exec: async () => {
            calls += 1;
            return {
              code: 1,
              stdout: '',
              stderr: JSON.stringify({ error: { code: 'E403', summary: 'Forbidden' } }),
            };
          },
        }
      )
    ).rejects.toThrow(/Failed to check npm registry/);
    expect(calls).toBe(1);

    await expect(
      isVersionPublished(
        { name: '@herita/archive-core', version: '1.2.1' },
        {
          ...baseCtx,
          exec: async () => ({ code: 0, stdout: 'not-valid-json', stderr: '' }),
        }
      )
    ).rejects.toThrow(/Unexpected non-JSON npm info response/);

    let zeroErrorCalls = 0;
    const recovered = await isVersionPublished(
      { name: '@herita/archive-core', version: '1.2.1' },
      {
        ...baseCtx,
        exec: async () => {
          zeroErrorCalls += 1;
          if (zeroErrorCalls === 1) {
            return {
              code: 0,
              stdout: JSON.stringify({ error: { code: 'E503', summary: 'Service Unavailable' } }),
              stderr: '',
            };
          }
          return {
            code: 0,
            stdout: JSON.stringify({ name: '@herita/archive-core', version: '1.2.1' }),
            stderr: '',
          };
        },
      }
    );
    expect(recovered).toBe(true);
    expect(zeroErrorCalls).toBe(2);
  });
});

describe('publishPackagesSequentially', () => {
  const samplePackages = [
    {
      name: '@herita/archive-format',
      version: '1.1.0',
      dir: '/repo/packages/archive-format',
      access: 'public',
      dependencies: [],
    },
    {
      name: '@herita/archive-core',
      version: '1.2.1',
      dir: '/repo/packages/archive-core',
      access: 'public',
      dependencies: ['@herita/archive-format'],
    },
    {
      name: '@herita/relation-engine',
      version: '1.1.1',
      dir: '/repo/packages/relation-engine',
      access: 'public',
      dependencies: ['@herita/archive-format', '@herita/archive-core'],
    },
  ];

  it('publishes strictly sequentially, retries TLOG_CREATE_ENTRY_ERROR, and creates missing git tags without duplicating existing ones', async () => {
    let activePublishes = 0;
    let maxConcurrency = 0;
    const publishSequence = [];
    const sleeps = [];
    const logs = [];
    const createdTags = [];
    let relationAttempts = 0;

    const summary = await publishPackagesSequentially({
      rootDir: '/repo',
      packages: samplePackages,
      maxAttempts: 4,
      retryDelayMs: 100,
      interPackageDelayMs: 50,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      log: (msg) => logs.push(msg),
      warn: () => {},
      error: () => {},
      exec: async (cmd, args, opts) => {
        if (cmd === 'npm' && args[0] === 'info') {
          if (args[1] === '@herita/archive-format@1.1.0') {
            return {
              code: 0,
              stdout: JSON.stringify({ name: '@herita/archive-format', version: '1.1.0' }),
              stderr: '',
            };
          }
          return { code: 0, stdout: '', stderr: '' };
        }

        if (cmd === 'pnpm' && args[0] === 'publish') {
          activePublishes += 1;
          maxConcurrency = Math.max(maxConcurrency, activePublishes);
          publishSequence.push(opts?.cwd);
          await Promise.resolve();
          activePublishes -= 1;

          if (opts?.cwd === '/repo/packages/relation-engine') {
            relationAttempts += 1;
            if (relationAttempts === 1) {
              return {
                code: 1,
                stdout: '',
                stderr: JSON.stringify({
                  error: {
                    code: 'TLOG_CREATE_ENTRY_ERROR',
                    summary:
                      'error creating tlog entry - (500) unexpected result from transparency log',
                  },
                }),
              };
            }
          }
          return { code: 0, stdout: '{}', stderr: '' };
        }

        if (cmd === 'git' && args[0] === 'rev-parse') {
          // 既に公開済みの archive-format@1.1.0 はタグ作成済み、新規2件は未作成として振る舞う
          if (args.includes('refs/tags/@herita/archive-format@1.1.0')) {
            return { code: 0, stdout: 'deadbeef\n', stderr: '' };
          }
          return { code: 1, stdout: '', stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'tag') {
          createdTags.push(args[1]);
          return { code: 0, stdout: '', stderr: '' };
        }

        throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
      },
    });

    expect(maxConcurrency).toBe(1);
    expect(publishSequence).toEqual([
      '/repo/packages/archive-core',
      '/repo/packages/relation-engine',
      '/repo/packages/relation-engine',
    ]);
    // 50ms inter-package delay before relation-engine, then 100ms retry backoff after TLOG 500
    expect(sleeps).toEqual([50, 100]);
    expect(summary.published.map((p) => `${p.name}@${p.version}`)).toEqual([
      '@herita/archive-core@1.2.1',
      '@herita/relation-engine@1.1.1',
    ]);
    expect(summary.skipped.map((p) => `${p.name}@${p.version}`)).toEqual([
      '@herita/archive-format@1.1.0',
    ]);
    expect(summary.failed).toEqual([]);
    expect(createdTags).toEqual(['@herita/archive-core@1.2.1', '@herita/relation-engine@1.1.1']);
    expect(logs).toContain('New tag:  @herita/archive-core@1.2.1');
    expect(logs).toContain('New tag:  @herita/relation-engine@1.1.1');
  });

  it('backfills missing git tags for skipped (already published on npm) packages on rerun', async () => {
    const createdTags = [];
    const summary = await publishPackagesSequentially({
      rootDir: '/repo',
      packages: [samplePackages[0]],
      interPackageDelayMs: 0,
      sleep: async () => {},
      log: () => {},
      warn: () => {},
      error: () => {},
      exec: async (cmd, args) => {
        if (cmd === 'npm' && args[0] === 'info') {
          return {
            code: 0,
            stdout: JSON.stringify({ name: '@herita/archive-format', version: '1.1.0' }),
            stderr: '',
          };
        }
        if (cmd === 'git' && args[0] === 'rev-parse') {
          return { code: 1, stdout: '', stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'tag') {
          createdTags.push(args[1]);
          return { code: 0, stdout: '', stderr: '' };
        }
        throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
      },
    });

    expect(summary.published).toEqual([]);
    expect(summary.skipped.map((p) => `${p.name}@${p.version}`)).toEqual([
      '@herita/archive-format@1.1.0',
    ]);
    expect(createdTags).toEqual(['@herita/archive-format@1.1.0']);
  });

  it('detects package that landed on npm after a transient error and skips redundant republish', async () => {
    let publishCalls = 0;
    let infoCalls = 0;

    const summary = await publishPackagesSequentially({
      rootDir: '/repo',
      packages: [samplePackages[2]],
      maxAttempts: 3,
      retryDelayMs: 50,
      interPackageDelayMs: 0,
      gitTag: false,
      sleep: async () => {},
      log: () => {},
      warn: () => {},
      error: () => {},
      exec: async (cmd, args) => {
        if (cmd === 'npm' && args[0] === 'info') {
          infoCalls += 1;
          if (infoCalls === 1) {
            return { code: 0, stdout: '', stderr: '' };
          }
          return {
            code: 0,
            stdout: JSON.stringify({ name: '@herita/relation-engine', version: '1.1.1' }),
            stderr: '',
          };
        }
        if (cmd === 'pnpm' && args[0] === 'publish') {
          publishCalls += 1;
          return {
            code: 1,
            stdout: '',
            stderr: JSON.stringify({
              error: {
                code: 'TLOG_CREATE_ENTRY_ERROR',
                summary:
                  'error creating tlog entry - (500) unexpected result from transparency log',
              },
            }),
          };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
    });

    expect(publishCalls).toBe(1);
    expect(infoCalls).toBe(2);
    expect(summary.published).toHaveLength(1);
    expect(summary.failed).toHaveLength(0);
  });

  it('treats E403 already-published on retry attempt >= 2 as published and emits git tag', async () => {
    let publishCalls = 0;
    const createdTags = [];
    const logs = [];

    const summary = await publishPackagesSequentially({
      rootDir: '/repo',
      packages: [samplePackages[2]],
      maxAttempts: 3,
      retryDelayMs: 10,
      interPackageDelayMs: 0,
      sleep: async () => {},
      log: (msg) => logs.push(msg),
      warn: () => {},
      error: () => {},
      exec: async (cmd, args) => {
        if (cmd === 'npm' && args[0] === 'info') {
          // Stale read cache returns unpublished both before attempt 1 and before attempt 2.
          return { code: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'pnpm' && args[0] === 'publish') {
          publishCalls += 1;
          if (publishCalls === 1) {
            return {
              code: 1,
              stdout: '',
              stderr: JSON.stringify({
                error: {
                  code: 'TLOG_CREATE_ENTRY_ERROR',
                  summary:
                    'error creating tlog entry - (500) unexpected result from transparency log',
                },
              }),
            };
          }
          return {
            code: 1,
            stdout: '',
            stderr: JSON.stringify({
              error: {
                code: 'E403',
                summary: 'You cannot publish over the previously published versions: 1.1.1.',
              },
            }),
          };
        }
        if (cmd === 'git' && args[0] === 'rev-parse') {
          // 既に公開済みの archive-format@1.1.0 はタグ作成済み、新規2件は未作成として振る舞う
          if (args.includes('refs/tags/@herita/archive-format@1.1.0')) {
            return { code: 0, stdout: 'deadbeef\n', stderr: '' };
          }
          return { code: 1, stdout: '', stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'tag') {
          createdTags.push(args[1]);
          return { code: 0, stdout: '', stderr: '' };
        }
        throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
      },
    });

    expect(publishCalls).toBe(2);
    expect(summary.published.map((p) => `${p.name}@${p.version}`)).toEqual([
      '@herita/relation-engine@1.1.1',
    ]);
    expect(summary.skipped).toEqual([]);
    expect(summary.failed).toEqual([]);
    expect(createdTags).toEqual(['@herita/relation-engine@1.1.1']);
    expect(logs).toContain('New tag:  @herita/relation-engine@1.1.1');
  });

  it('does not retry permanent errors and skips dependents of failed packages', async () => {
    const publishedDirs = [];

    const summary = await publishPackagesSequentially({
      rootDir: '/repo',
      packages: samplePackages,
      maxAttempts: 3,
      retryDelayMs: 50,
      interPackageDelayMs: 0,
      gitTag: false,
      sleep: async () => {},
      log: () => {},
      warn: () => {},
      error: () => {},
      exec: async (cmd, args, opts) => {
        if (cmd === 'npm' && args[0] === 'info') {
          if (args[1] === '@herita/archive-format@1.1.0') {
            return {
              code: 0,
              stdout: JSON.stringify({ name: '@herita/archive-format', version: '1.1.0' }),
              stderr: '',
            };
          }
          return { code: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'pnpm' && args[0] === 'publish') {
          publishedDirs.push(opts?.cwd);
          return {
            code: 1,
            stdout: '',
            stderr: JSON.stringify({
              error: {
                code: 'E401',
                summary: 'OIDC token rejected',
              },
            }),
          };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
    });

    expect(publishedDirs).toEqual(['/repo/packages/archive-core']);
    expect(summary.failed.map((f) => f.name)).toEqual([
      '@herita/archive-core',
      '@herita/relation-engine',
    ]);
    expect(summary.failed[1].reason).toContain('@herita/archive-core');
  });

  it('passes --dry-run and skips git tags in dry-run mode', async () => {
    const receivedArgs = [];
    let gitCalled = false;

    const summary = await publishPackagesSequentially({
      rootDir: '/repo',
      packages: [samplePackages[0]],
      dryRun: true,
      interPackageDelayMs: 0,
      sleep: async () => {},
      log: () => {},
      warn: () => {},
      error: () => {},
      exec: async (cmd, args) => {
        if (cmd === 'npm' && args[0] === 'info') {
          return { code: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'pnpm' && args[0] === 'publish') {
          receivedArgs.push(args);
          return { code: 0, stdout: '{}', stderr: '' };
        }
        if (cmd === 'git') {
          gitCalled = true;
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
    });

    expect(summary.published).toHaveLength(1);
    expect(receivedArgs[0]).toContain('--dry-run');
    expect(gitCalled).toBe(false);
  });
});

describe('parseCliArgs', () => {
  it('parses flags and env defaults', () => {
    expect(
      parseCliArgs(['--', '--dry-run', '--no-git-tag', '--tag=next', '--max-attempts', '5'], {
        HERITA_PUBLISH_RETRY_DELAY_MS: '1000',
        HERITA_PUBLISH_PACKAGE_DELAY_MS: '0',
      })
    ).toEqual({
      dryRun: true,
      gitTag: false,
      tag: 'next',
      maxAttempts: 5,
      retryDelayMs: 1000,
      interPackageDelayMs: 0,
    });
  });

  it('rejects unknown or invalid flags', () => {
    expect(() => parseCliArgs(['--unknown'])).toThrow(/Unknown option/);
    expect(() => parseCliArgs(['--max-attempts', '0'])).toThrow(/positive integer/);
    expect(() => parseCliArgs(['--tag'])).toThrow(/Missing value/);
  });
});
