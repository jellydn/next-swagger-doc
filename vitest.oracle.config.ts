import { defineConfig } from 'vitest/config';

// Oracle files only; `pnpm test` keeps running the regular suite.
export default defineConfig({
  test: { include: ['test/**/*.oracle.ts'] },
});
