import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/node.ts'],
  format: ['esm'],
  target: 'es2023',
  splitting: true,
  dts: true,
  sourcemap: true,
  clean: true,
});
