import { vi } from 'vitest';

// Mock BullMQ to prevent queue connection errors
vi.mock('@fastgpt/dal/redis/bullmq/binding', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/redis/bullmq/binding')>();

  const mockQueue = {
    add: vi.fn(async () => ({ id: '1' })),
    addBulk: vi.fn(async (jobs: unknown[]) => jobs.map((_, index) => ({ id: String(index + 1) }))),
    getJob: vi.fn().mockResolvedValue(undefined),
    getDeduplicationJobId: vi.fn().mockResolvedValue(undefined),
    isPaused: vi.fn().mockResolvedValue(false),
    removeJobScheduler: vi.fn(async () => false),
    setGlobalConcurrency: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    on: vi.fn()
  };

  const mockWorker = {
    close: vi.fn().mockResolvedValue(undefined),
    pause: vi.fn().mockResolvedValue(undefined),
    off: vi.fn().mockReturnThis(),
    on: vi.fn().mockReturnThis()
  };

  // 保留 MQ service 捕获的单例，restoreAllMocks 恢复单个用例的 spy 后仍使用测试连接。
  Object.assign(actual.bullMQ, {
    getQueue: vi.fn(() => mockQueue),
    getWorker: vi.fn(() => mockWorker),
    getLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))
  });

  return actual;
});
