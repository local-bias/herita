import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(__dirname, '..');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const assertFile = (relPath) => {
  const fullPath = resolve(appDir, relPath);
  if (!existsSync(fullPath)) {
    throw new Error(`必須ビルド成果物が見つかりません: ${relPath}`);
  }
  const size = statSync(fullPath).size;
  if (size <= 0) {
    throw new Error(`ビルド成果物が空です: ${relPath}`);
  }
  return { fullPath, size };
};

const REQUIRED_SCHEMA_FILES = [
  'dist/schemas/v1/manifest.schema.json',
  'dist/schemas/v1/relations.schema.json',
  'dist/schemas/v1/schema.schema.json',
  'dist/schemas/v1/layout.schema.json',
  'dist/schemas/v1/views.schema.json',
  'dist/schemas/v1/checksums.schema.json',
  'dist/schemas/v1/strict/manifest.schema.json',
  'dist/schemas/v1/strict/relations.schema.json',
  'dist/schemas/v1/strict/schema.schema.json',
  'dist/schemas/v1/strict/layout.schema.json',
  'dist/schemas/v1/strict/views.schema.json',
  'dist/schemas/v1/strict/checksums.schema.json',
];

const offlineHtml = assertFile('dist-offline/herita-viewer.html');
const webIndex = assertFile('dist/index.html');
const webSw = assertFile('dist/sw.js');
const webOfflineDownload = assertFile('dist/downloads/herita-viewer.html');
const webSchemas = REQUIRED_SCHEMA_FILES.map((relPath) => ({
  relPath,
  ...assertFile(relPath),
}));

const offlineBytes = readFileSync(offlineHtml.fullPath);
const downloadBytes = readFileSync(webOfflineDownload.fullPath);

if (!offlineBytes.equals(downloadBytes)) {
  throw new Error(
    'dist-offline/herita-viewer.html と dist/downloads/herita-viewer.html の内容が一致しません。pnpm build を再実行してください。'
  );
}

// オフライン単一 HTML 版が多層防御（meta CSP + 外部参照ゼロ + 許可リストURL検証）を満たしているか検査
const offlineText = offlineBytes.toString('utf8');

const cspMatch =
  /<meta\s+http-equiv\s*=\s*(?:"Content-Security-Policy"|'Content-Security-Policy')[^>]*\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/i.exec(
    offlineText
  );
if (!cspMatch) {
  throw new Error('オフライン単一 HTML 版に Content-Security-Policy メタタグが見つかりません。');
}
const cspValue = cspMatch[1] ?? cspMatch[2] ?? '';
for (const requiredDirective of [
  "default-src 'none'",
  "connect-src 'none'",
  "worker-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
]) {
  if (!cspValue.includes(requiredDirective)) {
    throw new Error(
      `オフライン単一 HTML 版の CSP に必須ディレクティブ "${requiredDirective}" が含まれていません: ${cspValue}`
    );
  }
}

// インライン <script> / <style> 本文を除外したうえで、script[src] の禁止と link[href] の data: 限定を検証する
const htmlWithoutScripts = offlineText.replace(
  /<script\b([^>]*)>[\s\S]*?<\/script>/gi,
  (_match, attrs) => {
    if (/\bsrc\s*=/i.test(attrs)) {
      throw new Error(
        `オフライン単一 HTML 版に外部参照の <script src=...> が検出されました: <script${attrs}>`
      );
    }
    return '';
  }
);
const htmlWithoutScriptsAndStyles = htmlWithoutScripts.replace(
  /<style\b[^>]*>[\s\S]*?<\/style>/gi,
  ''
);

if (/<script\b[^>]*\bsrc\s*=/i.test(htmlWithoutScriptsAndStyles)) {
  throw new Error('オフライン単一 HTML 版に未閉鎖の <script src=...> が検出されました。');
}

for (const match of htmlWithoutScriptsAndStyles.matchAll(/<link\b([^>]*)>/gi)) {
  const attrs = match[1] ?? '';
  const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
  const href = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '';
  if (href && !/^data:/i.test(href)) {
    throw new Error(
      `オフライン単一 HTML 版に data: 以外の <link href=...> が検出されました: ${href}`
    );
  }
}

// 末尾のライセンスコメントのみをピンポイントで除去し、インライン JS/CSS 内の文字列やコードが誤除去されないようにする
const offlineBodyWithoutComments = offlineText.replace(
  /<!--\s*\r?\n# Third-Party Licenses[\s\S]*?-->\s*(?=<\/html>\s*$)/,
  ''
);
const ALLOWED_INLINE_URL_PATTERNS = [
  /^https?:\/\/www\.w3\.org\//,
  /^https?:\/\/json-schema\.org\//,
  /^https:\/\/react\.dev\/errors\//,
  /^https:\/\/tailwindcss\.com\/?$/,
  /^https:\/\/sqlite\.org\/wasm\//,
  /^https:\/\/github\.com\/local-bias\/herita(?:\/|$)/,
  /^https:\/\/herita\.konomi\.app(?:\/|$)/,
  // 組み込みデモデータ・Zod IPv6 バリデーション用リテラル
  /^https:\/\/(?:example\.com|example\.invalid|tracker\.example\.invalid|sample\.cybozu\.com)(?:\/|$)/,
  /^http:\/\/\[\$\{/,
];

const foundUrls = [
  ...new Set(offlineBodyWithoutComments.match(/https?:\/\/[^\s"'<>`\\)]+/g) ?? []),
];
const disallowedUrls = foundUrls.filter(
  (url) => !ALLOWED_INLINE_URL_PATTERNS.some((re) => re.test(url))
);
if (disallowedUrls.length > 0) {
  throw new Error(
    `オフライン単一 HTML 版に許可リスト外の外部 URL が検出されました: ${disallowedUrls.join(', ')}`
  );
}

for (const forbidden of [
  { label: 'new WebSocket(', re: /\bnew\s+WebSocket\s*\(/ },
  { label: 'new EventSource(', re: /\bnew\s+EventSource\s*\(/ },
  { label: 'navigator.sendBeacon(', re: /\bnavigator\.sendBeacon\s*\(/ },
  { label: 'navigator.serviceWorker', re: /\bnavigator\.serviceWorker\b/ },
  { label: 'new SharedWorker(', re: /\bnew\s+SharedWorker\s*\(/ },
]) {
  if (forbidden.re.test(offlineBodyWithoutComments)) {
    throw new Error(
      `オフライン単一 HTML 版に禁止された通信・バックグラウンド API (${forbidden.label}) が検出されました。`
    );
  }
}

// sqlite-wasm ランタイム内の未使用フォールバック経路以外の fetch / Worker 増加を検知する
const MAX_SQLITE_GLUE_FETCH_REFS = 4;
const MAX_SQLITE_GLUE_WORKER_REFS = 2;
const fetchCount = (offlineBodyWithoutComments.match(/\bfetch\s*\(/g) ?? []).length;
const workerCount = (offlineBodyWithoutComments.match(/\bnew\s+Worker\s*\(/g) ?? []).length;
if (fetchCount > MAX_SQLITE_GLUE_FETCH_REFS) {
  throw new Error(
    `オフライン単一 HTML 版の fetch() 参照数が上限 (${MAX_SQLITE_GLUE_FETCH_REFS}) を超えています: ${fetchCount}`
  );
}
if (workerCount > MAX_SQLITE_GLUE_WORKER_REFS) {
  throw new Error(
    `オフライン単一 HTML 版の new Worker() 参照数が上限 (${MAX_SQLITE_GLUE_WORKER_REFS}) を超えています: ${workerCount}`
  );
}

if (
  !offlineText.includes('Apache License') ||
  !offlineText.includes('END OF TERMS AND CONDITIONS')
) {
  throw new Error(
    'オフライン単一 HTML 版に同梱サードパーティライセンス表記（Apache License 2.0）が見つかりません。'
  );
}
for (const requiredNotice of ['react', 'lucide-react', 'radix-ui', 'zod', 'client-zip']) {
  if (!offlineText.includes(`### ${requiredNotice}`)) {
    throw new Error(
      `オフライン単一 HTML 版に同梱依存 "${requiredNotice}" のライセンス表記が見つかりません。`
    );
  }
}

console.log('Build artifact verification passed:');
console.log(
  `  - dist-offline/herita-viewer.html (${offlineHtml.size.toLocaleString()} bytes, sha256: ${sha256(offlineBytes).slice(0, 12)}...)`
);
console.log('  - dist/downloads/herita-viewer.html (byte-identical)');
console.log(`  - dist/index.html (${webIndex.size.toLocaleString()} bytes)`);
console.log(`  - dist/sw.js (${webSw.size.toLocaleString()} bytes)`);
for (const schema of webSchemas) {
  console.log(`  - ${schema.relPath} (${schema.size.toLocaleString()} bytes)`);
}
