import { describe, expect, it, vi } from 'vitest';
import {
  createTestMongoReplSet,
  hasEnoughTmpfsSpace,
  MIN_TMPFS_FREE_BYTES
} from '../../scripts/test/mongoReplSet.mjs';

describe('mongoReplSet', () => {
  it('uses /dev/shm on Linux when space is sufficient and removes tmpfs directory on stop', async () => {
    const removed: string[] = [];
    const createdOpts: Array<Record<string, unknown>> = [];
    const stopMock = vi.fn(async () => undefined);

    const managed = await createTestMongoReplSet({
      platform: 'linux',
      env: {},
      exists: () => true,
      statfs: () => ({ bavail: 1024 * 1024, bsize: 4096 }) as any,
      mkdtemp: () => '/dev/shm/fastgpt-mongoms-ok',
      rm: (target) => {
        removed.push(target);
      },
      createReplSet: async (opts) => {
        createdOpts.push(opts);
        return { getUri: () => 'mongodb://127.0.0.1:27017/', stop: stopMock };
      }
    });

    expect(managed.tmpfsDbPath).toBe('/dev/shm/fastgpt-mongoms-ok');
    expect(createdOpts).toHaveLength(1);
    expect(createdOpts[0]?.instanceOpts).toEqual([{ dbPath: '/dev/shm/fastgpt-mongoms-ok' }]);

    await managed.stop();
    expect(stopMock).toHaveBeenCalledTimes(1);
    expect(removed).toEqual(['/dev/shm/fastgpt-mongoms-ok']);
  });

  it('cleans up allocated /dev/shm directory and falls back to default dbPath when tmpfs startup fails', async () => {
    const removed: string[] = [];
    const createdOpts: Array<Record<string, unknown>> = [];
    let attempt = 0;

    const managed = await createTestMongoReplSet({
      platform: 'linux',
      env: {},
      exists: () => true,
      statfs: () => ({ bavail: 1024 * 1024, bsize: 4096 }) as any,
      mkdtemp: () => '/dev/shm/fastgpt-mongoms-fail',
      rm: (target) => {
        removed.push(target);
      },
      createReplSet: async (opts) => {
        createdOpts.push(opts);
        attempt += 1;
        if (attempt === 1) {
          throw new Error('ENOSPC: no space left on device');
        }
        return { getUri: () => 'mongodb://127.0.0.1:27018/', stop: async () => undefined };
      }
    });

    expect(removed).toEqual(['/dev/shm/fastgpt-mongoms-fail']);
    expect(managed.tmpfsDbPath).toBeUndefined();
    expect(managed.uri).toBe('mongodb://127.0.0.1:27018/');
    expect(createdOpts).toHaveLength(2);
    expect(createdOpts[1]?.instanceOpts).toBeUndefined();
  });

  it('skips /dev/shm allocation when free space is below threshold', async () => {
    const mkdtemp = vi.fn(() => '/dev/shm/should-not-create');
    const createdOpts: Array<Record<string, unknown>> = [];

    expect(
      hasEnoughTmpfsSpace({
        minFreeBytes: MIN_TMPFS_FREE_BYTES,
        statfs: () => ({ bavail: 10, bsize: 4096 }) as any
      })
    ).toBe(false);

    const managed = await createTestMongoReplSet({
      platform: 'linux',
      env: {},
      exists: () => true,
      statfs: () => ({ bavail: 10, bsize: 4096 }) as any,
      mkdtemp,
      createReplSet: async (opts) => {
        createdOpts.push(opts);
        return { getUri: () => 'mongodb://127.0.0.1:27019/', stop: async () => undefined };
      }
    });

    expect(mkdtemp).not.toHaveBeenCalled();
    expect(managed.tmpfsDbPath).toBeUndefined();
    expect(createdOpts[0]?.instanceOpts).toBeUndefined();
  });
});
