import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.{ts,tsx}', 'packages/**/*.test.ts', 'apps/**/*.test.{ts,tsx}'],
    testTimeout: 30_000,
  },
});
