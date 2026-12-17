import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const cliRoot = dirname(fileURLToPath(import.meta.url));
const isTruthyEnv = (value?: string) =>
  Boolean(value && !['0', 'false'].includes(value.trim().toLowerCase()));

export default defineConfig({
  resolve: {
    alias: {
      '@fastgpt/workflow-core': resolve(cliRoot, '../packages/workflow-core/src'),
      '@fastgpt': resolve(cliRoot, '../packages')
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
      exclude: ['src/**/types.ts', 'src/cli/cli.ts']
    }
  }
});
