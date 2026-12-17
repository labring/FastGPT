import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import { getTestMaxWorkers } from '../../test/vitestWorkers';

const isTruthyEnv = (value?: string) =>
  Boolean(value && !['0', 'false'].includes(value.trim().toLowerCase()));

export default defineConfig({
  resolve: {
    alias: {
      '@': resolve('..'),
      '@fastgpt-sdk/storage': resolve('../../sdk/storage/src/index.ts'),
      '@fastgpt-sdk/otel/logger': resolve('../../sdk/otel/src/logger-entry.ts'),
      '@fastgpt-sdk/otel/metrics': resolve('../../sdk/otel/src/metrics-entry.ts'),
      '@fastgpt-sdk/otel/tracing': resolve('../../sdk/otel/src/tracing-entry.ts'),
      '@fastgpt-sdk/otel': resolve('../../sdk/otel/src/index.ts'),
      '@fastgpt': resolve('..'),
      '@test': resolve('../../test')
    }
  },
  test: {
    isolate: false,
    coverage: {
      enabled: isTruthyEnv(process.env.CI) || isTruthyEnv(process.env.FASTGPT_TEST_COVERAGE),
      reporter: isTruthyEnv(process.env.CI)
        ? ['json-summary', 'json']
        : ['text', 'text-summary', 'html', 'json-summary', 'json'],
      reportOnFailure: true,
      include: ['common/**/*.ts', 'core/**/*.ts', 'support/**/*.ts', 'openapi/**/*.ts'],
      exclude: [
        '**/node_modules/**',
        '**/*.spec.ts',
        '**/*/*.d.ts',
        '**/test/**',
        '**/*.test.ts',
        '**/*/constants.ts',
        '**/*/*.const.ts',
        '**/*/type.ts',
        '**/*/types.ts',
        '**/*/type/*',
        '**/*/schema.ts',
        '**/*/*.schema.ts',
        'openapi/**/*',
        'core/workflow/template/**/*'
      ],
      cleanOnRerun: false
    },
    outputFile: 'test-results.json',
    fileParallelism: true,
    maxWorkers: getTestMaxWorkers(),
    include: ['test/**/*.test.ts']
  }
});
