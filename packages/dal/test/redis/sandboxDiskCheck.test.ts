import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QueueNames, fastRetryJobOptions } from '@fastgpt/dal/redis/bullmq';
import {
  SANDBOX_DISK_CHECK_DEFAULT_CONCURRENCY,
  SANDBOX_DISK_CHECK_DELAY_MS,
  SANDBOX_DISK_CHECK_JOB_NAME,
  SANDBOX_DISK_CHECK_LOCK_DURATION_MS,
  SandboxDiskCheckMQService,
  sandboxDiskCheckMQService
} from '@fastgpt/dal/redis/bullmq/services/sandboxDiskCheck';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

const mocks = vi.hoisted(() => {
  const add = vi.fn();
  const worker = { name: 'sandboxDiskCheck' };
  return {
    add,
    worker,
    runtime: {
      getQueue: vi.fn(() => ({ add })),
      getWorker: vi.fn(() => worker)
    },
    redisRuntime: { getLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() })) }
  };
});

vi.mock('@fastgpt/dal/redis/bullmq/context', () => ({
  getRedisBullMQRuntime: () => mocks.runtime
}));
vi.mock('@fastgpt/dal/redis/runtime', () => ({ getRedisRuntime: () => mocks.redisRuntime }));

describe('SandboxDiskCheckMQService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.add.mockResolvedValue({ id: '1' });
  });

  it('enqueues 10s delayed jobs deduplicated by claimName without fixed jobId, omits undefined sourceType, and rejects blank fields', async () => {
    expect(sandboxDiskCheckMQService).toBeInstanceOf(SandboxDiskCheckMQService);

    expect(() =>
      sandboxDiskCheckMQService.addJob({ sandboxId: '   ', claimName: 'pvc-1' })
    ).toThrow('sandboxId');
    expect(() => sandboxDiskCheckMQService.addJob({ sandboxId: 'app-1', claimName: '' })).toThrow(
      'claimName'
    );
    expect(mocks.runtime.getQueue).not.toHaveBeenCalled();

    await sandboxDiskCheckMQService.addJob({
      sandboxId: ' app-1 ',
      claimName: ' vol-1 ',
      sourceType: ChatSourceTypeEnum.app
    });
    expect(mocks.runtime.getQueue).toHaveBeenCalledWith(QueueNames.sandboxDiskCheck, {
      defaultJobOptions: fastRetryJobOptions
    });
    expect(mocks.add).toHaveBeenNthCalledWith(
      1,
      SANDBOX_DISK_CHECK_JOB_NAME,
      { sandboxId: 'app-1', claimName: 'vol-1', sourceType: ChatSourceTypeEnum.app },
      { delay: SANDBOX_DISK_CHECK_DELAY_MS, deduplication: { id: 'vol-1' } }
    );
    expect(mocks.add.mock.calls[0]?.[2]).not.toHaveProperty('jobId');

    await sandboxDiskCheckMQService.addJob({ sandboxId: 'app-2', claimName: 'vol-2' });
    expect(mocks.add).toHaveBeenNthCalledWith(
      2,
      SANDBOX_DISK_CHECK_JOB_NAME,
      { sandboxId: 'app-2', claimName: 'vol-2' },
      { delay: SANDBOX_DISK_CHECK_DELAY_MS, deduplication: { id: 'vol-2' } }
    );
    expect(mocks.add.mock.calls[1]?.[1]).not.toHaveProperty('sourceType');
  });

  it('configures worker with concurrency 4, 120s lockDuration, and caller overrides through BullMQBinding', () => {
    const processor = vi.fn();

    expect(sandboxDiskCheckMQService.getWorker(processor)).toBe(mocks.worker);
    expect(mocks.runtime.getWorker).toHaveBeenNthCalledWith(
      1,
      QueueNames.sandboxDiskCheck,
      processor,
      expect.objectContaining({
        concurrency: SANDBOX_DISK_CHECK_DEFAULT_CONCURRENCY,
        lockDuration: SANDBOX_DISK_CHECK_LOCK_DURATION_MS,
        removeOnFail: { count: 10000 }
      })
    );
    sandboxDiskCheckMQService.getWorker(processor, { concurrency: 8, lockDuration: 90_000 });
    expect(mocks.runtime.getWorker).toHaveBeenNthCalledWith(
      2,
      QueueNames.sandboxDiskCheck,
      processor,
      expect.objectContaining({
        concurrency: 8,
        lockDuration: 90_000,
        removeOnFail: { count: 10000 }
      })
    );
  });
});
