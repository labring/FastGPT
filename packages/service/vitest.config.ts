import { resolve } from 'node:path';
import { configDefaults, defineConfig } from 'vitest/config';
import { blockPrivateDalRepoImports } from '../dal/vitestBoundary';
import { getTestMaxWorkers } from '../../test/vitestWorkers';

const UNIT_TEST_INCLUDES = [
  'test/**/*.unit.test.ts',
  'test/worker/**/*.test.ts',
  'test/thirdProvider/**/*.test.ts',
  'test/env.test.ts',
  'test/env.util.test.ts',
  'test/support/outLink/**/*.test.ts',
  'test/common/api/**/*.test.ts',
  'test/common/langfuse/**/*.test.ts',
  'test/common/parentFolder/**/*.test.ts',
  'test/common/response/**/*.test.ts',
  'test/common/security/**/*.test.ts',
  'test/common/string/**/*.test.ts',
  'test/common/file/**/*.test.ts',
  'test/core/ai/llm/**/*.test.ts',
  'test/core/workflow/**/*.test.ts'
];

const UNIT_TEST_DB_EXCEPTIONS = [
  'test/worker/function.test.ts',
  'test/worker/function.production.test.ts',
  'test/common/file/image/controller.test.ts',
  'test/common/file/read/utils.test.ts',
  'test/support/outLink/tools.test.ts',
  'test/core/ai/llm/agentLoop/**/*.test.ts',
  'test/core/ai/llm/request/createLLMResponse.test.ts',
  'test/core/ai/llm/request/createLLMResponse.contract.test.ts',
  'test/core/workflow/dispatch/**/*.test.ts',
  'test/core/workflow/resource/service.test.ts'
];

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
      '@': resolve('../../projects/app/src'),
      '@fastgpt-sdk/storage/access-link': resolve('../../sdk/storage/src/access-link/index.ts'),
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
    env: SHARED_TEST_ENV,
    coverage: {
      enabled: Boolean(process.env.CI || process.env.FASTGPT_TEST_COVERAGE),
      reporter: process.env.CI ? ['json-summary', 'json'] : ['html', 'json-summary', 'json'],
      reportOnFailure: true,
      include: ['common/**/*.ts', 'core/**/*.ts', 'support/**/*.ts', 'worker/**/*.ts'],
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
    testTimeout: 20000,
    hookTimeout: 30000,
    reporters: ['github-actions', 'default'],
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          env: SHARED_TEST_ENV,
          setupFiles: '../../test/setup.unit.ts',
          include: UNIT_TEST_INCLUDES,
          exclude: [
            ...configDefaults.exclude,
            'test/integrations/**/*.test.ts',
            ...UNIT_TEST_DB_EXCEPTIONS
          ]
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
          exclude: [
            ...configDefaults.exclude,
            'test/integrations/**/*.test.ts',
            ...UNIT_TEST_INCLUDES
          ]
        }
      },
      {
        extends: true,
        test: {
          name: 'db-overrides',
          env: SHARED_TEST_ENV,
          setupFiles: '../../test/setup.ts',
          globalSetup: '../../test/globalSetup.ts',
          include: UNIT_TEST_DB_EXCEPTIONS,
          exclude: [...configDefaults.exclude, 'test/integrations/**/*.test.ts']
        }
      }
    ]
  }
});
