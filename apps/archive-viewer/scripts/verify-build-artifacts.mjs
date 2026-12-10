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

// オフライン単一 HTML 版が外部ファイル・外部URL参照ゼロで完結しているか検査
// インライン <script> / <style> 本文を除外したうえで、script[src] の禁止と link[href] の data: 限定を検証する
const offlineText = offlineBytes.toString('utf8');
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

if (
  !offlineText.includes('Apache License') ||
  !offlineText.includes('END OF TERMS AND CONDITIONS')
) {
  throw new Error(
    'オフライン単一 HTML 版に同梱サードパーティライセンス表記（Apache License 2.0）が見つかりません。'
  );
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
