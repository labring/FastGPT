import { resolve } from 'path';
import { defineConfig } from 'vitest/config';
import { blockPrivateDalRepoImports } from './packages/dal/vitestBoundary';
import { getTestMaxWorkers } from './test/vitestWorkers';

const isTruthyEnv = (value?: string) =>
  Boolean(value && !['0', 'false'].includes(value.trim().toLowerCase()));

export default defineConfig({
  plugins: [blockPrivateDalRepoImports()],
  resolve: {
    alias: {
      '@': resolve('projects/app/src'),
      '@fastgpt-sdk/storage/access-link': resolve('sdk/storage/src/access-link/index.ts'),
      '@fastgpt-sdk/storage': resolve('sdk/storage/src/index.ts'),
      '@fastgpt-sdk/otel/logger': resolve('sdk/otel/src/logger-entry.ts'),
      '@fastgpt-sdk/otel/metrics': resolve('sdk/otel/src/metrics-entry.ts'),
      '@fastgpt-sdk/otel/tracing': resolve('sdk/otel/src/tracing-entry.ts'),
      '@fastgpt-sdk/otel': resolve('sdk/otel/src/index.ts'),
      '@fastgpt': resolve('packages'),
      '@test': resolve('test')
    }
  },
  test: {
    env: {
      AIPROXY_API_ENDPOINT: process.env.AIPROXY_API_ENDPOINT ?? 'http://127.0.0.1:3000',
      AIPROXY_API_TOKEN: process.env.AIPROXY_API_TOKEN ?? 'test-aiproxy-token',
      FILE_TOKEN_KEY:
        process.env.FILE_TOKEN_KEY ??
        'bfd697e7e798f75deaf2d31210bc93a2e41ad4eed9e7831071d77821b7b97cff',
      AES256_SECRET_KEY: process.env.AES256_SECRET_KEY ?? 'fastgpt_test_aes256_secret_key',
      INVOKE_TOKEN_SECRET: process.env.INVOKE_TOKEN_SECRET ?? 'fastgpt_test_invoke_token_secret_32'
    },
    coverage: {
      enabled: isTruthyEnv(process.env.CI) || isTruthyEnv(process.env.FASTGPT_TEST_COVERAGE),
      reporter: isTruthyEnv(process.env.CI)
        ? ['json-summary', 'json']
        : ['html', 'json-summary', 'json'],
      // reporter: ['text', 'text-summary', 'html', 'json-summary', 'json'],
      reportOnFailure: true,
      include: ['projects/app/**/*.ts', 'packages/**/*.ts'],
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
        'packages/global/openapi/**/*',
        'packages/global/core/workflow/template/**/*'
      ],
      cleanOnRerun: false
    },
    outputFile: 'test-results.json',
    setupFiles: 'test/setup.ts',
    globalSetup: 'test/globalSetup.ts',
    fileParallelism: true,
    maxWorkers: getTestMaxWorkers(),
    // Test-level execution within a file: parallel (up to 5 concurrent tests)
    maxConcurrency: 10,
    pool: 'threads',
    testTimeout: 20000,
    hookTimeout: 30000,
    passWithNoTests: true,
    reporters: ['github-actions', 'default'],
    include: ['test/**/*.test.ts']
  }
});
