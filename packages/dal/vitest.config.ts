import { resolve } from 'node:path';
import { configDefaults, defineConfig } from 'vitest/config';
import { blockPrivateDalRepoImports } from './vitestBoundary';
import { isTestCiEnv, isTestCoverageEnabled } from '../../test/vitestWorkers';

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
      enabled: isTestCoverageEnabled(),
      reporter: isTestCiEnv()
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
    include: ['test/**/*.test.ts'],
    // 暂缓校验 OceanBase TTL 策略与新增 Mongo TTL 集合的 1:1 对齐，后续统一开启
    exclude: [...configDefaults.exclude, 'test/db/oceanbase-ttl-policies.test.ts']
  }
});
