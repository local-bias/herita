import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

const THIRD_PARTY_LICENSES_TEXT = readFileSync(
  resolve(__dirname, '../../THIRD_PARTY_LICENSES.md'),
  'utf8'
).replace(/--+/g, (match) => match.split('').join(' '));

const INLINE_FAVICON_DATA_URI =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%23ffffff'/%3E%3Ccircle cx='22' cy='22' r='11' fill='none' stroke='%230a5dd2' stroke-width='6'/%3E%3Ccircle cx='42' cy='22' r='11' fill='none' stroke='%230a5dd2' stroke-width='6'/%3E%3Crect x='26' y='37' width='12' height='18' fill='%2316202b'/%3E%3C/svg%3E";

const OFFLINE_CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; img-src blob: data:; media-src blob: data:; object-src blob:; frame-src blob:; worker-src 'none'; connect-src 'none'; font-src data:; base-uri 'none'; form-action 'none';";

/**
 * 単一HTMLファイル（ダブルクリック / file:// でオフライン動作）向けビルド設定。
 * 外部リンク（manifest・外部 favicon）を除去しインライン favicon と厳格な CSP を埋め込むことで、
 * 1 ファイル単体・外部参照ゼロで完結させる。
 */
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    viteSingleFile({
      removeViteModuleLoader: true,
    }),
    {
      name: 'inline-favicon-csp-and-strip-external-links',
      transformIndexHtml(html) {
        const stripped = html
          .replace(/<link rel="manifest"[^>]*>\s*/gi, '')
          .replace(/<link rel="icon"[^>]*>\s*/gi, '')
          .replace(/<link rel="apple-touch-icon"[^>]*>\s*/gi, '');
        return stripped
          .replace(
            '<head>',
            `<head>\n    <meta http-equiv="Content-Security-Policy" content="${OFFLINE_CSP}" />`
          )
          .replace(
            '</head>',
            `    <link rel="icon" href="${INLINE_FAVICON_DATA_URI}" />\n  </head>`
          )
          .replace('</html>', () => `<!--\n${THIRD_PARTY_LICENSES_TEXT}\n-->\n</html>`);
      },
    },
  ],
  resolve: {
    // 書体は単一 HTML に埋め込まず（数 MB 増えるため）、フォールバック書体で表示する
    alias: [
      {
        find: '@/styles/fonts.css',
        replacement: resolve(__dirname, 'src/styles/fonts.offline.css'),
      },
      { find: '@', replacement: resolve(__dirname, 'src') },
    ],
  },
  define: {
    __HERITA_BUILD_MODE__: JSON.stringify('offline'),
  },
  publicDir: false,
  build: {
    outDir: 'dist-offline',
    target: 'es2022',
    sourcemap: false,
    cssCodeSplit: false,
    assetsInlineLimit: 100_000_000,
  },
});
