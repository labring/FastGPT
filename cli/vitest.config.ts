import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { isTestCiEnv, isTestCoverageEnabled } from '../test/vitestWorkers';

const cliRoot = dirname(fileURLToPath(import.meta.url));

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
      enabled: isTestCoverageEnabled(),
      reporter: isTestCiEnv() ? ['json-summary'] : ['text', 'text-summary', 'json-summary'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/types.ts', 'src/cli/cli.ts']
    }
  }
});
