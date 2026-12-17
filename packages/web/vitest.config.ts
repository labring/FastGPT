import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import { getTestMaxWorkers } from '../../test/vitestWorkers';

const isTruthyEnv = (value?: string) =>
  Boolean(value && !['0', 'false'].includes(value.trim().toLowerCase()));

export default defineConfig({
  resolve: {
    alias: {
      '@fastgpt/workflow-core': resolve('../workflow-core/src'),
      '@fastgpt': resolve('..')
    }
  },
  test: {
    coverage: {
      enabled: isTruthyEnv(process.env.CI) || isTruthyEnv(process.env.FASTGPT_TEST_COVERAGE),
      reporter: isTruthyEnv(process.env.CI)
        ? ['json-summary', 'json']
        : ['text', 'text-summary', 'html', 'json-summary', 'json'],
      reportOnFailure: true,
      include: ['i18n/**/*.ts'],
      exclude: [
        '**/node_modules/**',
        '**/*.d.ts',
        '**/test/**',
        '**/*.test.ts',
        '**/constants.ts',
        '**/type.ts',
        '**/types.ts'
      ],
      cleanOnRerun: false
    },
    outputFile: 'test-results.json',
    fileParallelism: true,
    maxWorkers: getTestMaxWorkers(),
    include: ['test/**/*.test.ts']
  }
});
