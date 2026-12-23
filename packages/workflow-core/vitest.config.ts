import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import { isTestCiEnv, isTestCoverageEnabled } from '../../test/vitestWorkers';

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
      enabled: isTestCoverageEnabled(),
      reporter: isTestCiEnv() ? ['json-summary'] : ['text', 'text-summary', 'json-summary'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/type.ts', 'src/**/schema.ts', 'src/index.ts']
    }
  }
});
