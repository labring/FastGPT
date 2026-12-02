import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/eslint/**/*.test.ts'],
    testTimeout: 30000
  }
});
