import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

describe('BullMQ dependency security compatibility', () => {
  it('resolves patched uuid >= 11.1.1 under bullmq', () => {
    const require = createRequire(import.meta.url);
    const bullmqRequire = createRequire(require.resolve('bullmq/package.json'));
    const uuidPkg = bullmqRequire('uuid/package.json') as { version: string };
    const [major, minor, patch] = uuidPkg.version.split('.').map(Number);

    expect(major > 11 || (major === 11 && (minor > 1 || (minor === 1 && patch >= 1)))).toBe(true);
  });
});
