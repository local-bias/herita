import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    node: 'src/node.ts',
    'adapters/kintone': 'src/adapters/kintone.ts',
  },
  format: ['esm'],
  target: 'es2023',
  splitting: true,
  dts: true,
  sourcemap: true,
  clean: true,
  define: {
    __HERITA_ARCHIVE_CORE_VERSION__: JSON.stringify(pkg.version),
  },
});
