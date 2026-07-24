import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['apps/**/test/**/*.acceptance.test.ts'],
    testTimeout: 20_000,
  },
});
