#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_RETRY_DELAY_MS = 5_000;
const DEFAULT_INTER_PACKAGE_DELAY_MS = 2_000;

const PERMANENT_ERROR_CODES = new Set([
  'E400',
  'E401',
  'E403',
  'E404',
  'E409',
  'E422',
  'EOTP',
  'ENEEDAUTH',
  'EPUBLISHCONFLICT',
  'EBADPLATFORM',
  'EINVALIDPACKAGENAME',
]);

const PERMANENT_ERROR_CODE_PATTERN = new RegExp(
  `\\b(?:${[...PERMANENT_ERROR_CODES].join('|')})\\b`
);

const TRANSIENT_ERROR_CODES = new Set([
  'TLOG_CREATE_ENTRY_ERROR',
  'E429',
  'E500',
  'E502',
  'E503',
  'E504',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'EPIPE',
  'ESOCKETTIMEDOUT',
  'ERR_SOCKET_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'FETCH_ERROR',
]);

const TRANSIENT_TEXT_PATTERNS = [
  /TLOG_CREATE_ENTRY_ERROR/i,
  /error creating tlog entry/i,
  /unexpected result from transparency log/i,
  /\b(?:E500|E502|E503|E504|E429|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ESOCKETTIMEDOUT|ERR_SOCKET_TIMEOUT|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)\b/,
  /\bHTTP\s+(?:500|502|503|504|429)\b/i,
  /\((?:500|502|503|504|429)\)/,
  /status\s*code\s*(?:500|502|503|504|429)\b/i,
  /socket hang up/i,
  /\bfetch failed\b/i,
];

/**
 * Run a command asynchronously and capture stdout/stderr without shell expansion.
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (error) => {
      reject(error);
    });
    child.on('close', (code, signal) => {
      if (code === null) {
        resolve({
          code: 1,
          stdout,
          stderr: `${stderr}${stderr ? '\n' : ''}Process terminated by signal ${signal ?? 'unknown'}`,
        });
        return;
      }
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * Extract the last valid top-level JSON object or array from command output.
 * npm/pnpm `--json` errors may appear after non-JSON lifecycle script logs.
 * @param {string} text
 * @returns {unknown}
 */
export function extractLastJson(text) {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to scanning embedded JSON spans.
  }

  /** @type {Array<{ start: number, end: number }>} */
  const spans = [];
  let inString = false;
  let escaped = false;
  /** @type {string[]} */
  const stack = [];
  let spanStart = -1;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      if (stack.length > 0) {
        inString = true;
      }
      continue;
    }

    if (ch === '{' || ch === '[') {
      if (stack.length === 0) {
        spanStart = i;
      }
      stack.push(ch === '{' ? '}' : ']');
    } else if (ch === '}' || ch === ']') {
      if (stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop();
        if (stack.length === 0 && spanStart !== -1) {
          spans.push({ start: spanStart, end: i + 1 });
          spanStart = -1;
        }
      } else {
        // Unbalanced bracket outside valid JSON; reset scanner state.
        stack.length = 0;
        spanStart = -1;
      }
    }
  }

  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const { start, end } = spans[i];
    try {
      return JSON.parse(text.slice(start, end));
    } catch {
      // Try earlier span.
    }
  }

  return null;
}

/**
 * Extract structured npm/pnpm JSON error object from stdout/stderr if present.
 * @param {{ stdout?: string, stderr?: string }} result
 * @returns {{ code?: string, summary?: string, detail?: string } | null}
 */
export function extractNpmError(result) {
  for (const raw of [result.stderr ?? '', result.stdout ?? '']) {
    const parsed = extractLastJson(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      'error' in parsed &&
      typeof parsed.error === 'object' &&
      parsed.error !== null
    ) {
      return /** @type {{ code?: string, summary?: string, detail?: string }} */ (parsed.error);
    }
  }
  return null;
}

/**
 * @param {{ stdout?: string, stderr?: string }} result
 * @returns {boolean}
 */
export function isAlreadyPublishedError(result) {
  const npmError = extractNpmError(result);
  if (npmError) {
    const summaryAndDetail = `${npmError.summary ?? ''}\n${npmError.detail ?? ''}`;
    if (
      npmError.code === 'E403' &&
      /cannot publish over the previously published version/i.test(summaryAndDetail)
    ) {
      return true;
    }
  }
  const combined = `${result.stderr ?? ''}\n${result.stdout ?? ''}`;
  return /cannot publish over the previously published version/i.test(combined);
}

/**
 * Classify whether a failed npm/pnpm publish or lookup error is transient and safe to retry.
 * Permanent auth/validation/conflict errors return false.
 * @param {{ stdout?: string, stderr?: string }} result
 * @returns {boolean}
 */
export function isTransientError(result) {
  const npmError = extractNpmError(result);
  if (npmError?.code) {
    if (PERMANENT_ERROR_CODES.has(npmError.code)) {
      return false;
    }
    if (TRANSIENT_ERROR_CODES.has(npmError.code)) {
      return true;
    }
  }

  const combined = [
    npmError?.code ?? '',
    npmError?.summary ?? '',
    npmError?.detail ?? '',
    result.stderr ?? '',
    result.stdout ?? '',
  ].join('\n');

  if (PERMANENT_ERROR_CODE_PATTERN.test(combined)) {
    return false;
  }

  return TRANSIENT_TEXT_PATTERNS.some((pattern) => pattern.test(combined));
}

/**
 * Parse simple `packages:` globs from `pnpm-workspace.yaml` (e.g. `packages/*`, `apps/*`).
 * @param {string} rootDir
 * @returns {string[]}
 */
export function readWorkspacePatterns(rootDir) {
  const workspaceFile = path.join(rootDir, 'pnpm-workspace.yaml');
  if (!fs.existsSync(workspaceFile)) {
    return ['packages/*'];
  }
  const content = fs.readFileSync(workspaceFile, 'utf8');
  /** @type {string[]} */
  const patterns = [];
  let inPackages = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '');
    if (!line.trim()) continue;

    if (/^packages\s*:\s*$/.test(line.trim())) {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      if (/^\S/.test(line)) {
        inPackages = false;
        continue;
      }
      const match = /^\s*-\s*['"]?([^'"]+)['"]?\s*$/.exec(line);
      if (match?.[1]) {
        patterns.push(match[1].trim());
      }
    }
  }

  return patterns.length > 0 ? patterns : ['packages/*'];
}

/**
 * Resolve workspace directory patterns like `packages/*` into concrete package directories.
 * @param {string} rootDir
 * @param {string[]} patterns
 * @returns {string[]}
 */
export function resolveWorkspaceDirs(rootDir, patterns) {
  /** @type {Set<string>} */
  const dirs = new Set();

  /**
   * Expand a positive pattern (`packages/*` or `packages/foo`) into matching package dirs.
   * @param {string} pattern
   * @param {string} rawPattern
   * @returns {string[]}
   */
  function expandPattern(pattern, rawPattern) {
    /** @type {string[]} */
    const matched = [];
    if (pattern.endsWith('/*')) {
      const parentDir = path.join(rootDir, pattern.slice(0, -2));
      if (!fs.existsSync(parentDir)) return matched;
      for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const pkgDir = path.join(parentDir, entry.name);
        if (fs.existsSync(path.join(pkgDir, 'package.json'))) {
          matched.push(pkgDir);
        }
      }
      return matched;
    }
    if (!pattern.includes('*')) {
      const pkgDir = path.join(rootDir, pattern);
      if (fs.existsSync(path.join(pkgDir, 'package.json'))) {
        matched.push(pkgDir);
      }
      return matched;
    }
    throw new Error(`Unsupported pnpm-workspace.yaml pattern: ${rawPattern}`);
  }

  for (const rawPattern of patterns) {
    const trimmed = rawPattern.replace(/\/+$/, '');
    if (!trimmed) continue;

    if (trimmed.startsWith('!')) {
      const negated = trimmed.slice(1).replace(/\/+$/, '');
      if (!negated) continue;
      for (const excluded of expandPattern(negated, rawPattern)) {
        dirs.delete(excluded);
      }
      continue;
    }

    for (const included of expandPattern(trimmed, rawPattern)) {
      dirs.add(included);
    }
  }

  return [...dirs].sort((a, b) => a.localeCompare(b));
}

/**
 * Read `.changeset/config.json` and optional `.changeset/pre.json`.
 * @param {string} rootDir
 * @returns {{ access: string | undefined, ignore: Set<string>, preTag: string | undefined }}
 */
export function readChangesetConfig(rootDir) {
  const configPath = path.join(rootDir, '.changeset', 'config.json');
  let access = 'public';
  /** @type {Set<string>} */
  let ignore = new Set();

  if (fs.existsSync(configPath)) {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (typeof parsed.access === 'string' && parsed.access.length > 0) {
      access = parsed.access;
    }
    if (Array.isArray(parsed.ignore)) {
      ignore = new Set(parsed.ignore.filter((item) => typeof item === 'string'));
    }
  }

  let preTag;
  const prePath = path.join(rootDir, '.changeset', 'pre.json');
  if (fs.existsSync(prePath)) {
    const preParsed = JSON.parse(fs.readFileSync(prePath, 'utf8'));
    if (
      preParsed?.mode === 'pre' &&
      typeof preParsed.tag === 'string' &&
      preParsed.tag.length > 0
    ) {
      preTag = preParsed.tag;
    }
  }

  return { access, ignore, preTag };
}

/**
 * Discover all publishable (non-private, non-ignored) workspace packages.
 * @param {string} rootDir
 */
export function discoverPublishablePackages(rootDir) {
  const changesetConfig = readChangesetConfig(rootDir);
  const patterns = readWorkspacePatterns(rootDir);
  const dirs = resolveWorkspaceDirs(rootDir, patterns);

  /** @type {Array<{
   *   name: string,
   *   version: string,
   *   dir: string,
   *   access: string | undefined,
   *   registry: string | undefined,
   *   rawDependencies: string[],
   * }>} */
  const rawPackages = [];

  for (const dir of dirs) {
    const pkgPath = path.join(dir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (pkg.private === true) continue;
    if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string') continue;
    if (changesetConfig.ignore.has(pkg.name)) continue;

    const depNames = new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
    ]);

    const publishConfig = pkg.publishConfig ?? {};

    rawPackages.push({
      name: pkg.name,
      version: pkg.version,
      dir,
      access:
        typeof publishConfig.access === 'string' && publishConfig.access.length > 0
          ? publishConfig.access
          : changesetConfig.access,
      registry:
        typeof publishConfig.registry === 'string' && publishConfig.registry.length > 0
          ? publishConfig.registry
          : undefined,
      rawDependencies: [...depNames],
    });
  }

  const publishableNames = new Set(rawPackages.map((pkg) => pkg.name));

  const packages = rawPackages.map((pkg) => ({
    name: pkg.name,
    version: pkg.version,
    dir: pkg.dir,
    access: pkg.access,
    registry: pkg.registry,
    dependencies: pkg.rawDependencies
      .filter((dep) => dep !== pkg.name && publishableNames.has(dep))
      .sort((a, b) => a.localeCompare(b)),
  }));

  return {
    packages: sortPackagesTopologically(packages),
    changesetConfig,
  };
}

/**
 * Topologically sort packages so dependencies are always published before dependents.
 * Ties are broken deterministically by package name.
 * @template {{ name: string, dependencies: string[] }} T
 * @param {T[]} packages
 * @returns {T[]}
 */
export function sortPackagesTopologically(packages) {
  /** @type {Map<string, T>} */
  const byName = new Map();
  for (const pkg of packages) {
    if (byName.has(pkg.name)) {
      throw new Error(`Duplicate publishable package name: ${pkg.name}`);
    }
    byName.set(pkg.name, pkg);
  }

  /** @type {Map<string, number>} */
  const inDegree = new Map();
  /** @type {Map<string, string[]>} */
  const dependents = new Map();

  for (const pkg of packages) {
    inDegree.set(pkg.name, 0);
    dependents.set(pkg.name, []);
  }

  for (const pkg of packages) {
    const uniqueDeps = new Set(
      pkg.dependencies.filter((dep) => dep !== pkg.name && byName.has(dep))
    );
    inDegree.set(pkg.name, uniqueDeps.size);
    for (const dep of uniqueDeps) {
      dependents.get(dep).push(pkg.name);
    }
  }

  const ready = packages
    .filter((pkg) => (inDegree.get(pkg.name) ?? 0) === 0)
    .map((pkg) => pkg.name)
    .sort((a, b) => a.localeCompare(b));

  /** @type {T[]} */
  const ordered = [];

  while (ready.length > 0) {
    const name = ready.shift();
    ordered.push(byName.get(name));

    const nextDependents = dependents.get(name) ?? [];
    for (const dependent of nextDependents) {
      const nextDegree = (inDegree.get(dependent) ?? 1) - 1;
      inDegree.set(dependent, nextDegree);
      if (nextDegree === 0) {
        ready.push(dependent);
      }
    }
    ready.sort((a, b) => a.localeCompare(b));
  }

  if (ordered.length !== packages.length) {
    const remaining = packages
      .filter((pkg) => !ordered.some((item) => item.name === pkg.name))
      .map((pkg) => pkg.name)
      .sort((a, b) => a.localeCompare(b));
    throw new Error(
      `Circular dependency detected among publishable packages: ${remaining.join(', ')}`
    );
  }

  return ordered;
}

/**
 * Parse scope prefix (`@scope`) if package name is scoped.
 * @param {string} packageName
 * @returns {string | undefined}
 */
function getScope(packageName) {
  if (!packageName.startsWith('@')) return undefined;
  const slashIndex = packageName.indexOf('/');
  return slashIndex > 1 ? packageName.slice(0, slashIndex) : undefined;
}

/**
 * Check whether `<name>@<version>` is already published on npm.
 * Retries transient registry errors before giving up.
 * @param {{ name: string, version: string, registry?: string }} pkg
 * @param {{
 *   exec: typeof runCommand,
 *   sleep: (ms: number) => Promise<void>,
 *   maxAttempts: number,
 *   retryDelayMs: number,
 *   log: (msg: string) => void,
 *   warn: (msg: string) => void,
 * }} ctx
 * @returns {Promise<boolean>}
 */
export async function isVersionPublished(pkg, ctx) {
  const spec = `${pkg.name}@${pkg.version}`;
  const args = ['info', spec, '--json'];
  if (pkg.registry) {
    const scope = getScope(pkg.name);
    args.push(`--${scope ? `${scope}:` : ''}registry=${pkg.registry}`);
  }

  for (let attempt = 1; attempt <= ctx.maxAttempts; attempt += 1) {
    const result = await ctx.exec('npm', args);

    if (result.code === 0) {
      const trimmed = result.stdout.trim();
      if (!trimmed) {
        return false;
      }
      const parsed = extractLastJson(trimmed);
      if (parsed === null) {
        throw new Error(`Unexpected non-JSON npm info response for ${spec}: ${trimmed}`);
      }
      if (
        typeof parsed === 'object' &&
        'error' in parsed &&
        typeof parsed.error === 'object' &&
        parsed.error !== null
      ) {
        const errorCode = /** @type {{ code?: string }} */ (parsed.error).code;
        if (errorCode === 'E404') {
          return false;
        }
        // Fall through to transient retry / fatal error handling below.
      } else {
        const entries = Array.isArray(parsed) ? parsed : [parsed];
        for (const entry of entries) {
          if (!entry || typeof entry !== 'object') continue;
          if ('version' in entry && entry.version === pkg.version) {
            return true;
          }
          if (
            'versions' in entry &&
            Array.isArray(entry.versions) &&
            entry.versions.includes(pkg.version)
          ) {
            return true;
          }
        }
        return false;
      }
    }

    const npmError = extractNpmError(result);
    const combined = `${result.stderr}\n${result.stdout}`;
    if (
      npmError?.code === 'E404' ||
      /\bE404\b/.test(combined) ||
      /404 Not Found/i.test(combined) ||
      /No match found for version/i.test(combined)
    ) {
      return false;
    }

    if (attempt < ctx.maxAttempts && isTransientError(result)) {
      const delayMs = ctx.retryDelayMs * 2 ** (attempt - 1);
      ctx.warn(
        `Transient registry error while checking ${spec} (attempt ${attempt}/${ctx.maxAttempts}); retrying in ${delayMs}ms...`
      );
      await ctx.sleep(delayMs);
      continue;
    }

    const detail = npmError
      ? `${npmError.code ?? 'UNKNOWN'}: ${npmError.summary ?? ''}`
      : (result.stderr || result.stdout).trim();
    throw new Error(`Failed to check npm registry for ${spec}: ${detail}`);
  }

  return false;
}

/**
 * Format npm/pnpm failure output concisely for logs.
 * @param {{ stdout?: string, stderr?: string }} result
 * @returns {string}
 */
function formatPublishFailure(result) {
  const npmError = extractNpmError(result);
  if (npmError) {
    const parts = [npmError.code, npmError.summary, npmError.detail].filter(Boolean);
    if (parts.length > 0) {
      return parts.join(' - ');
    }
  }
  return (result.stderr || result.stdout || 'Unknown error').trim();
}

/**
 * Create local git tag `<name>@<version>` if it does not already exist and emit
 * `New tag:  <name>@<version>` (compatible with changesets/action@v1).
 * @param {{ name: string, version: string }} pkg
 * @param {{ cwd: string, exec: typeof runCommand, log: (msg: string) => void }} ctx
 */
async function createGitTagIfMissing(pkg, ctx) {
  const tag = `${pkg.name}@${pkg.version}`;
  const check = await ctx.exec('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], {
    cwd: ctx.cwd,
  });
  if (check.code === 0) {
    ctx.log(`Skipping git tag (already exists): ${tag}`);
    return;
  }
  const created = await ctx.exec('git', ['tag', tag], { cwd: ctx.cwd });
  if (created.code !== 0) {
    throw new Error(
      `Failed to create git tag ${tag}: ${(created.stderr || created.stdout).trim()}`
    );
  }
  ctx.log(`New tag:  ${tag}`);
}

/**
 * Publish unpublished packages sequentially in dependency order with retry on transient errors.
 * @param {{
 *   rootDir: string,
 *   packages: Array<{
 *     name: string,
 *     version: string,
 *     dir: string,
 *     access?: string,
 *     registry?: string,
 *     dependencies: string[],
 *   }>,
 *   tag?: string,
 *   dryRun?: boolean,
 *   gitTag?: boolean,
 *   maxAttempts?: number,
 *   retryDelayMs?: number,
 *   interPackageDelayMs?: number,
 *   exec?: typeof runCommand,
 *   sleep?: (ms: number) => Promise<void>,
 *   log?: (msg: string) => void,
 *   warn?: (msg: string) => void,
 *   error?: (msg: string) => void,
 * }} options
 */
export async function publishPackagesSequentially(options) {
  const {
    rootDir,
    packages,
    tag = 'latest',
    dryRun = false,
    gitTag = true,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    interPackageDelayMs = DEFAULT_INTER_PACKAGE_DELAY_MS,
    exec = runCommand,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log = (msg) => console.log(msg),
    warn = (msg) => console.warn(msg),
    error = (msg) => console.error(msg),
  } = options;

  const ctx = { exec, sleep, maxAttempts, retryDelayMs, log, warn };
  /** @type {Array<{ name: string, version: string, status: 'published' | 'skipped' | 'failed', attempts: number, reason?: string }>} */
  const results = [];
  /** @type {Set<string>} */
  const failedPackages = new Set();
  let publishedAttemptCount = 0;

  for (const pkg of packages) {
    const spec = `${pkg.name}@${pkg.version}`;

    const failedDep = pkg.dependencies.find((dep) => failedPackages.has(dep));
    if (failedDep) {
      const reason = `Dependency ${failedDep} failed to publish earlier in this run`;
      error(`Skipping ${spec}: ${reason}`);
      failedPackages.add(pkg.name);
      results.push({ name: pkg.name, version: pkg.version, status: 'failed', attempts: 0, reason });
      continue;
    }

    let alreadyPublished = false;
    try {
      alreadyPublished = await isVersionPublished(pkg, ctx);
    } catch (lookupError) {
      const reason = lookupError instanceof Error ? lookupError.message : String(lookupError);
      error(reason);
      failedPackages.add(pkg.name);
      results.push({ name: pkg.name, version: pkg.version, status: 'failed', attempts: 0, reason });
      continue;
    }

    if (alreadyPublished) {
      warn(
        `${pkg.name} is not being published because version ${pkg.version} is already published on npm`
      );
      results.push({
        name: pkg.name,
        version: pkg.version,
        status: 'skipped',
        attempts: 0,
        reason: 'already-published',
      });
      continue;
    }

    if (publishedAttemptCount > 0 && interPackageDelayMs > 0) {
      log(`Waiting ${interPackageDelayMs}ms before publishing ${spec}...`);
      await sleep(interPackageDelayMs);
    }
    publishedAttemptCount += 1;

    const publishArgs = ['publish'];
    if (pkg.access) {
      publishArgs.push('--access', pkg.access);
    }
    publishArgs.push('--tag', tag, '--no-git-checks', '--json');
    if (dryRun) {
      publishArgs.push('--dry-run');
    }

    /** @type {NodeJS.ProcessEnv} */
    const env = { ...process.env };
    if (pkg.registry) {
      const scope = getScope(pkg.name);
      env[scope ? `npm_config_${scope}:registry` : 'npm_config_registry'] = pkg.registry;
    }

    log(`Publishing "${pkg.name}" at "${pkg.version}"${dryRun ? ' (dry-run)' : ''}...`);

    let finalStatus = /** @type {'published' | 'skipped' | 'failed'} */ ('failed');
    let failureReason = '';
    let attemptsUsed = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attemptsUsed = attempt;
      const result = await exec('pnpm', publishArgs, {
        cwd: pkg.dir,
        env,
      });

      if (result.code === 0) {
        finalStatus = 'published';
        break;
      }

      if (isAlreadyPublishedError(result)) {
        if (attempt > 1) {
          log(
            `${spec} was already published by an earlier attempt in this run; treating publish as succeeded.`
          );
          finalStatus = 'published';
          failureReason = '';
        } else {
          warn(`${spec} is already published on npm; skipping.`);
          finalStatus = 'skipped';
          failureReason = 'already-published';
        }
        break;
      }

      const detail = formatPublishFailure(result);
      failureReason = detail;

      if (!dryRun && attempt < maxAttempts && isTransientError(result)) {
        const delayMs = retryDelayMs * 2 ** (attempt - 1);
        warn(
          `Transient error publishing ${spec} (attempt ${attempt}/${maxAttempts}): ${detail}\nWaiting ${delayMs}ms before verifying registry and retrying...`
        );
        await sleep(delayMs);

        try {
          const landedOnRegistry = await isVersionPublished(pkg, ctx);
          if (landedOnRegistry) {
            log(
              `${spec} is now present on npm after transient error; treating publish as succeeded.`
            );
            finalStatus = 'published';
            failureReason = '';
            break;
          }
        } catch (recheckError) {
          warn(
            `Registry re-check failed before retry for ${spec}: ${
              recheckError instanceof Error ? recheckError.message : String(recheckError)
            }`
          );
        }
        continue;
      }

      error(`Failed to publish ${spec} (attempt ${attempt}/${maxAttempts}): ${detail}`);
      finalStatus = 'failed';
      break;
    }

    if (finalStatus === 'failed') {
      failedPackages.add(pkg.name);
    }

    results.push({
      name: pkg.name,
      version: pkg.version,
      status: finalStatus,
      attempts: attemptsUsed,
      reason: failureReason || undefined,
    });
  }

  const published = results.filter((r) => r.status === 'published');
  const skipped = results.filter((r) => r.status === 'skipped');
  const failed = results.filter((r) => r.status === 'failed');

  if (published.length > 0) {
    log(dryRun ? 'Dry-run publish succeeded for:' : 'packages published successfully:');
    for (const item of published) {
      log(`${item.name}@${item.version}`);
    }
  } else if (failed.length === 0) {
    warn('No unpublished projects to publish');
  }

  // 部分公開後の再実行で skipped 扱いになった公開済みパッケージにも、欠落タグがあれば補完作成する
  const tagTargets = [...published, ...skipped];
  if (!dryRun && gitTag && tagTargets.length > 0) {
    log(`Creating git tag${tagTargets.length > 1 ? 's' : ''} if missing...`);
    for (const item of tagTargets) {
      await createGitTagIfMissing(item, { cwd: rootDir, exec, log });
    }
  }

  if (failed.length > 0) {
    error('packages failed to publish:');
    for (const item of failed) {
      error(`${item.name}@${item.version}${item.reason ? ` (${item.reason})` : ''}`);
    }
  }

  return { results, published, skipped, failed };
}

/**
 * Parse CLI arguments for publish-packages.mjs.
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 */
export function parseCliArgs(argv, env = process.env) {
  /** @type {{
   *   dryRun: boolean,
   *   gitTag: boolean,
   *   tag: string | undefined,
   *   maxAttempts: number,
   *   retryDelayMs: number,
   *   interPackageDelayMs: number,
   * }} */
  const parsed = {
    dryRun: false,
    gitTag: true,
    tag: undefined,
    maxAttempts: parsePositiveIntEnv(
      env.HERITA_PUBLISH_MAX_ATTEMPTS,
      DEFAULT_MAX_ATTEMPTS,
      'HERITA_PUBLISH_MAX_ATTEMPTS'
    ),
    retryDelayMs: parseNonNegativeIntEnv(
      env.HERITA_PUBLISH_RETRY_DELAY_MS,
      DEFAULT_RETRY_DELAY_MS,
      'HERITA_PUBLISH_RETRY_DELAY_MS'
    ),
    interPackageDelayMs: parseNonNegativeIntEnv(
      env.HERITA_PUBLISH_PACKAGE_DELAY_MS,
      DEFAULT_INTER_PACKAGE_DELAY_MS,
      'HERITA_PUBLISH_PACKAGE_DELAY_MS'
    ),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      continue;
    }
    if (arg === '--dry-run') {
      parsed.dryRun = true;
    } else if (arg === '--no-git-tag') {
      parsed.gitTag = false;
    } else if (arg === '--tag') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --tag');
      }
      parsed.tag = value;
    } else if (arg.startsWith('--tag=')) {
      const value = arg.slice('--tag='.length);
      if (!value) throw new Error('Missing value for --tag');
      parsed.tag = value;
    } else if (arg === '--max-attempts') {
      parsed.maxAttempts = parsePositiveInt(argv[++i], '--max-attempts');
    } else if (arg.startsWith('--max-attempts=')) {
      parsed.maxAttempts = parsePositiveInt(arg.slice('--max-attempts='.length), '--max-attempts');
    } else if (arg === '--retry-delay-ms') {
      parsed.retryDelayMs = parseNonNegativeInt(argv[++i], '--retry-delay-ms');
    } else if (arg.startsWith('--retry-delay-ms=')) {
      parsed.retryDelayMs = parseNonNegativeInt(
        arg.slice('--retry-delay-ms='.length),
        '--retry-delay-ms'
      );
    } else if (arg === '--package-delay-ms') {
      parsed.interPackageDelayMs = parseNonNegativeInt(argv[++i], '--package-delay-ms');
    } else if (arg.startsWith('--package-delay-ms=')) {
      parsed.interPackageDelayMs = parseNonNegativeInt(
        arg.slice('--package-delay-ms='.length),
        '--package-delay-ms'
      );
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return parsed;
}

/**
 * @param {string | undefined} raw
 * @param {string} label
 */
function parsePositiveInt(raw, label) {
  if (!raw || !/^\d+$/.test(raw)) {
    throw new Error(`Expected positive integer for ${label}, got: ${raw ?? ''}`);
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new Error(`Expected positive integer for ${label}, got: ${raw}`);
  }
  return num;
}

/**
 * @param {string | undefined} raw
 * @param {string} label
 */
function parseNonNegativeInt(raw, label) {
  if (!raw || !/^\d+$/.test(raw)) {
    throw new Error(`Expected non-negative integer for ${label}, got: ${raw ?? ''}`);
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new Error(`Expected non-negative integer for ${label}, got: ${raw}`);
  }
  return num;
}

/**
 * @param {string | undefined} raw
 * @param {number} fallback
 * @param {string} label
 */
function parsePositiveIntEnv(raw, fallback, label) {
  return raw === undefined || raw === '' ? fallback : parsePositiveInt(raw, label);
}

/**
 * @param {string | undefined} raw
 * @param {number} fallback
 * @param {string} label
 */
function parseNonNegativeIntEnv(raw, fallback, label) {
  return raw === undefined || raw === '' ? fallback : parseNonNegativeInt(raw, label);
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const rootDir = path.resolve(scriptDir, '..');
  const { packages, changesetConfig } = discoverPublishablePackages(rootDir);

  if (cli.tag && changesetConfig.preTag) {
    throw new Error(
      'Releasing under a custom --tag is not allowed while in Changesets prerelease mode (.changeset/pre.json)'
    );
  }

  const effectiveTag = cli.tag ?? changesetConfig.preTag ?? 'latest';
  console.log(
    `Publish order (${packages.length} public packages): ${packages.map((pkg) => `${pkg.name}@${pkg.version}`).join(' -> ')}`
  );

  const summary = await publishPackagesSequentially({
    rootDir,
    packages,
    tag: effectiveTag,
    dryRun: cli.dryRun,
    gitTag: cli.gitTag,
    maxAttempts: cli.maxAttempts,
    retryDelayMs: cli.retryDelayMs,
    interPackageDelayMs: cli.interPackageDelayMs,
  });

  if (summary.failed.length > 0) {
    process.exitCode = 1;
  }
}

const isMainModule =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
