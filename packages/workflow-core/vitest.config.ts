import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@fastgpt': resolve('..')
    }
  },
  test: {
    isolate: false,
    include: ['test/**/*.test.ts'],
    coverage: {
      enabled: Boolean(process.env.CI || process.env.FASTGPT_TEST_COVERAGE),
      reporter: process.env.CI ? ['json-summary'] : ['text', 'text-summary', 'json-summary'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/type.ts', 'src/**/schema.ts', 'src/index.ts']
    }
  }
});
