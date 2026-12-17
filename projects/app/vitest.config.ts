import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import { configDefaults, defineConfig } from 'vitest/config';
import { blockPrivateDalRepoImports } from '../../packages/dal/vitestBoundary';
import { APP_UNIT_TEST_DB_EXCEPTIONS, APP_UNIT_TEST_INCLUDES } from './vitestProjectRules.mjs';

const isTruthyEnv = (value?: string) =>
  Boolean(value && !['0', 'false'].includes(value.trim().toLowerCase()));

/**
 * Keep this helper local to the app project because the app Docker build context
 * does not include the repository root `test/` directory, but Next still
 * type-checks this config during image builds.
 */
const getTestMaxWorkers = () => {
  const raw = process.env.FASTGPT_TEST_MAX_WORKERS;
  if (raw?.endsWith('%')) return raw as `${number}%`;

  const parsed = Number(raw);
  if (raw && Number.isFinite(parsed) && parsed > 0) return parsed;

  const cpuCount = availableParallelism();
  const isCI = Boolean(process.env.CI && !['0', 'false'].includes(process.env.CI.toLowerCase()));
  return Math.max(1, isCI ? cpuCount - 1 : Math.floor(cpuCount / 2));
};

const SHARED_TEST_ENV = {
  AIPROXY_API_ENDPOINT: process.env.AIPROXY_API_ENDPOINT ?? 'http://127.0.0.1:3000',
  AIPROXY_API_TOKEN: process.env.AIPROXY_API_TOKEN ?? 'test-aiproxy-token',
  FILE_TOKEN_KEY:
    process.env.FILE_TOKEN_KEY ??
    'bfd697e7e798f75deaf2d31210bc93a2e41ad4eed9e7831071d77821b7b97cff',
  AES256_SECRET_KEY: process.env.AES256_SECRET_KEY ?? 'fastgpt_test_aes256_secret_key',
  INVOKE_TOKEN_SECRET: process.env.INVOKE_TOKEN_SECRET ?? 'fastgpt_test_invoke_token_secret_32'
};

export default defineConfig({
  plugins: [blockPrivateDalRepoImports()],
  resolve: {
    alias: {
      '@': resolve('src'),
      '@fastgpt/workflow-core/test': resolve('../../packages/workflow-core/test'),
      '@fastgpt/workflow-core': resolve('../../packages/workflow-core/src'),
      '@fastgpt/cli': resolve('../../cli/src'),
      '@fastgpt-sdk/storage/access-link': resolve('../../sdk/storage/src/access-link/index.ts'),
      '@fastgpt-sdk/storage': resolve('../../sdk/storage/src/index.ts'),
      '@fastgpt-sdk/otel/logger': resolve('../../sdk/otel/src/logger-entry.ts'),
      '@fastgpt-sdk/otel/metrics': resolve('../../sdk/otel/src/metrics-entry.ts'),
      '@fastgpt-sdk/otel/tracing': resolve('../../sdk/otel/src/tracing-entry.ts'),
      '@fastgpt-sdk/otel': resolve('../../sdk/otel/src/index.ts'),
      '@fastgpt': resolve('../../packages'),
      '#fastgpt/app/test': resolve('test'),
      '@test': resolve('../../test')
    }
  },
  test: {
    env: SHARED_TEST_ENV,
    coverage: {
      enabled: isTruthyEnv(process.env.CI) || isTruthyEnv(process.env.FASTGPT_TEST_COVERAGE),
      reporter: isTruthyEnv(process.env.CI)
        ? ['json-summary', 'json']
        : ['text', 'text-summary', 'html', 'json-summary', 'json'],
      reportOnFailure: true,
      include: ['src/**/*.ts', 'src/**/*.tsx'],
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
        '**/*/*.schema.ts'
      ],
      cleanOnRerun: false
    },
    outputFile: 'test-results.json',
    fileParallelism: true,
    maxWorkers: getTestMaxWorkers(),
    maxConcurrency: 10,
    pool: 'threads',
    testTimeout: 30000,
    hookTimeout: 30000,
    reporters: ['github-actions', 'default'],
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          env: SHARED_TEST_ENV,
          setupFiles: '../../test/setup.unit.ts',
          include: APP_UNIT_TEST_INCLUDES,
          exclude: [...configDefaults.exclude, ...APP_UNIT_TEST_DB_EXCEPTIONS]
        }
      },
      {
        extends: true,
        test: {
          name: 'db',
          env: SHARED_TEST_ENV,
          setupFiles: '../../test/setup.ts',
          globalSetup: '../../test/globalSetup.ts',
          include: ['test/**/*.test.ts'],
          exclude: [...configDefaults.exclude, ...APP_UNIT_TEST_INCLUDES]
        }
      },
      {
        extends: true,
        test: {
          name: 'db-ui',
          env: SHARED_TEST_ENV,
          setupFiles: '../../test/setup.ts',
          globalSetup: '../../test/globalSetup.ts',
          include: APP_UNIT_TEST_DB_EXCEPTIONS,
          exclude: [...configDefaults.exclude]
        }
      }
    ]
  }
});
