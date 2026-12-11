import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};

export default defineConfig({
  entry: ['src/index.ts', 'src/node.ts'],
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
