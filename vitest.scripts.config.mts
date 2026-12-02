import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/scripts/**/*.test.ts', 'test/testRunner.test.ts', 'test/vitestWorkers.test.ts'],
    testTimeout: 30000
  }
});
