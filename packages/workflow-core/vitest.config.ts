import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const isTruthyEnv = (value?: string) =>
  Boolean(value && !['0', 'false'].includes(value.trim().toLowerCase()));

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
      enabled: isTruthyEnv(process.env.CI) || isTruthyEnv(process.env.FASTGPT_TEST_COVERAGE),
      reporter: isTruthyEnv(process.env.CI)
        ? ['json-summary']
        : ['text', 'text-summary', 'json-summary'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/type.ts', 'src/**/schema.ts', 'src/index.ts']
    }
  }
});
