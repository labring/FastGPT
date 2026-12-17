import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import { blockPrivateDalRepoImports } from './vitestBoundary';

const isTruthyEnv = (value?: string) =>
  Boolean(value && !['0', 'false'].includes(value.trim().toLowerCase()));

export default defineConfig({
  plugins: [blockPrivateDalRepoImports()],
  resolve: {
    alias: {
      '@fastgpt': resolve('..')
    }
  },
  test: {
    globalSetup: resolve(import.meta.dirname, 'test/global-setup.ts'),
    testTimeout: 30000,
    hookTimeout: 30000,
    coverage: {
      enabled: isTruthyEnv(process.env.CI) || isTruthyEnv(process.env.FASTGPT_TEST_COVERAGE),
      reporter: isTruthyEnv(process.env.CI)
        ? ['json-summary', 'json']
        : ['text', 'text-summary', 'html', 'json-summary', 'json'],
      reportOnFailure: true,
      include: ['redis/**/*.ts', 'db/**/*.ts'],
      exclude: [
        '**/test/**',
        '**/*.test.ts',
        '**/index.ts',
        'testing/**',
        'db/testing.ts',
        'db/testing/**'
      ],
      cleanOnRerun: false
    },
    outputFile: 'test-results.json',
    include: ['test/**/*.test.ts']
  }
});
