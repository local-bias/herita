import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/**
 * ビルド成果物の JS/CSS 一覧をプリキャッシュ対象へ埋め込んだ Service Worker (`dist/sw.js`) を生成する。
 * - 初回ロード直後にオフラインへ切り替えてもアセット欠落で起動不能にならないようにする
 * - HTML ナビゲーションは Network-First（オフライン時キャッシュフォールバック）で更新反映を保証する
 * - `/downloads/` 配下は SW キャッシュ対象から除外し、常に最新のオフライン配布版を落とせるようにする
 */
const generateOfflineServiceWorkerPlugin = (): Plugin => ({
  name: 'generate-herita-sw',
  apply: 'build',
  writeBundle(options, bundle) {
    const outDir = options.dir ? resolve(options.dir) : resolve(__dirname, 'dist');
    const hash = createHash('sha256');
    for (const [fileName, output] of Object.entries(bundle).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    )) {
      hash.update(fileName);
      if (output.type === 'chunk') {
        hash.update(output.code);
      } else {
        hash.update(typeof output.source === 'string' ? output.source : Buffer.from(output.source));
      }
    }
    const buildId = `herita-viewer-${hash.digest('hex').slice(0, 12)}`;
    const precacheUrls = new Set<string>([
      './',
      './index.html',
      './manifest.webmanifest',
      './favicon.ico',
      './favicon-16.png',
      './favicon-32.png',
      './apple-touch-icon.png',
      './icon-192.png',
      './icon-512.png',
    ]);

    for (const fileName of Object.keys(bundle)) {
      if (fileName.endsWith('.js') || fileName.endsWith('.css')) {
        precacheUrls.add(`./${fileName}`);
      }
    }

    const swSource = `const CACHE_NAME = ${JSON.stringify(buildId)};
const PRECACHE_URLS = ${JSON.stringify([...precacheUrls], null, 2)};

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes('/downloads/')) return;

  // HTML ナビゲーションはスコープルートのみ Network-First で ./index.html を更新し、それ以外は素通りさせる
  if (req.mode === 'navigate') {
    const scopePath = new URL(self.registration.scope).pathname;
    const isScopeRoot =
      url.pathname === scopePath ||
      url.pathname === \`\${scopePath}index.html\`;
    if (!isScopeRoot) return;
    event.respondWith(
      fetch(req)
        .then((res) => {
          const contentType = (res.headers.get('content-type') || '').toLowerCase();
          if (res.status === 200 && res.type === 'basic' && contentType.includes('text/html')) {
            const clone = res.clone();
            event.waitUntil(
              caches
                .open(CACHE_NAME)
                .then((cache) => cache.put('./index.html', clone))
                .catch(() => {})
            );
          }
          return res;
        })
        .catch(() => caches.match('./index.html').then((cached) => cached || caches.match('./')))
    );
    return;
  }

  // ハッシュ付き静的アセットは Cache-First（200 basic レスポンスのみキャッシュ）
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res.status === 200 && res.type === 'basic') {
          const clone = res.clone();
          event.waitUntil(
            caches
              .open(CACHE_NAME)
              .then((cache) => cache.put(req, clone))
              .catch(() => {})
          );
        }
        return res;
      });
    })
  );
});
`;
    writeFileSync(resolve(outDir, 'sw.js'), swSource, 'utf8');

    // 公式 JSON Schema を /schemas/v1/（strict/ 含む）に同梱し、$id URL への直接アクセスで JSON を返せるようにする
    const copySchemasDir = (srcDir: string, destDir: string) => {
      if (!existsSync(srcDir)) return;
      mkdirSync(destDir, { recursive: true });
      for (const file of readdirSync(srcDir)) {
        if (file.endsWith('.json')) {
          copyFileSync(resolve(srcDir, file), resolve(destDir, file));
        }
      }
    };
    const schemasSrcDir = resolve(__dirname, '../../docs/schemas/v1');
    copySchemasDir(schemasSrcDir, resolve(outDir, 'schemas/v1'));
    copySchemasDir(resolve(schemasSrcDir, 'strict'), resolve(outDir, 'schemas/v1/strict'));
  },
});

export default defineConfig({
  plugins: [react(), tailwindcss(), generateOfflineServiceWorkerPlugin()],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
  define: {
    __HERITA_BUILD_MODE__: JSON.stringify('web'),
  },
  build: {
    outDir: 'dist',
    target: 'es2022',
    sourcemap: false,
    // 書体のサブセットは小さくても base64 で CSS に埋め込まず別ファイルにする
    // （埋め込むと表示に不要な文字範囲まで初回 CSS に載り、描画開始が遅れる）
    assetsInlineLimit: (filePath) => (/\.woff2?$/.test(filePath) ? false : undefined),
  },
});
