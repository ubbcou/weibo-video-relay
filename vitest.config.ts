import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    exclude: ['apps/**/test/**/*.acceptance.test.ts'],
    include: ['apps/**/test/**/*.test.ts'],
  },
});
