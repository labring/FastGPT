import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import { getTestMaxWorkers, isTestCiEnv, isTestCoverageEnabled } from '../../test/vitestWorkers';

export default defineConfig({
  resolve: {
    alias: {
      '@fastgpt/workflow-core': resolve('../workflow-core/src'),
      '@fastgpt': resolve('..')
    }
  },
  test: {
    coverage: {
      enabled: isTestCoverageEnabled(),
      reporter: isTestCiEnv()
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
