import { afterEach, expect, it, vi } from 'vitest';
import { startCron } from '@/service/common/system/cron';

const mocks = vi.hoisted(() => ({
  setCron: vi.fn<(params: { time: string; cb: () => void }) => void>(),
  recovery: vi.fn(),
  s3: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  vector: vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
}));

vi.mock('@fastgpt/service/common/system/cron', () => ({ setCron: mocks.setCron }));
vi.mock('@fastgpt/service/common/system/timerLock/utils', () => ({
  checkTimerLock: vi.fn().mockResolvedValue(false)
}));
vi.mock('@fastgpt/service/common/system/mqRecovery', async (original) => ({
  ...(await original<typeof import('@fastgpt/service/common/system/mqRecovery')>()),
  startMqRecovery: mocks.recovery
}));
vi.mock(import('@fastgpt/service/common/s3/lifecycle/cleanup'), async (original) => ({
  ...(await original()),
  clearExpiredMinioFiles: mocks.s3
}));
vi.mock('@fastgpt/service/core/dataset/vectorTask/service', () => ({
  processVectorTasks: mocks.vector
}));
vi.mock('@/service/core/app/utils', () => ({ getScheduleTriggerApp: vi.fn() }));
vi.mock('@fastgpt/service/core/ai/sandbox/application/cron', () => ({ cronJob: vi.fn() }));
vi.mock('@fastgpt/service/support/outLink/wechat/mq', () => ({
  resumeAllWechatPolling: vi.fn()
}));
vi.mock('@fastgpt/service/common/file/utils', () => ({ clearTmpUploadFiles: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
});

it('registers one recovery loop and keeps vector cleanup independent', async () => {
  startCron();
  expect(mocks.recovery).toHaveBeenCalledExactlyOnceWith({
    scope: 'app',
    tasks: {
      modelChannel: expect.any(Function),
      s3FileDelete: mocks.s3,
      datasetTraining: expect.any(Function),
      modelIssueScan: expect.any(Function),
      wechatPolling: expect.any(Function),
      teamDelete: expect.any(Function),
      datasetDelete: expect.any(Function),
      appDelete: expect.any(Function),
      skillCreate: expect.any(Function),
      skillDelete: expect.any(Function)
    }
  });
  const ticks = mocks.setCron.mock.calls.map(([cron]) => cron);
  expect(ticks.some(({ time }) => time === '*/30 * * * *')).toBe(false);
  await Promise.all(ticks.filter(({ time }) => time === '*/10 * * * *').map(({ cb }) => cb()));
  expect(mocks.vector).toHaveBeenCalledOnce();
  expect(mocks.s3).not.toHaveBeenCalled();
});
