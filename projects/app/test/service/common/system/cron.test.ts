import { afterEach, expect, it, vi } from 'vitest';
import { TimerIdEnum } from '@fastgpt/service/common/system/timerLock/constants';
import { startCron } from '@/service/common/system/cron';

const mocks = vi.hoisted(() => ({
  setCron: vi.fn<(params: { time: string; cb: () => void }) => void>(),
  s3Lock: vi.fn<(minutes: number) => Promise<boolean>>(),
  s3: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  vector: vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
}));

vi.mock('@fastgpt/service/common/system/cron', () => ({ setCron: mocks.setCron }));
vi.mock(import('@fastgpt/service/common/system/timerLock/utils'), () => ({
  checkTimerLock: ({ timerId, lockMinuted }) =>
    timerId === TimerIdEnum.clearExpiredMinioFiles
      ? mocks.s3Lock(lockMinuted)
      : Promise.resolve(false)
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
  wechatPollingReconcileCron: vi.fn()
}));
vi.mock('@fastgpt/service/common/file/utils', () => ({ clearTmpUploadFiles: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
});

it('shares the ten-minute cleanup tick without sharing the S3 lock or failures', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  startCron();
  const ticks = mocks.setCron.mock.calls.map(([cron]) => cron);
  expect(ticks.some(({ cb }) => cb === mocks.vector)).toBe(false);
  await vi.advanceTimersByTimeAsync(3000);
  expect(mocks.s3).toHaveBeenCalledTimes(1);
  expect(mocks.vector).not.toHaveBeenCalled();

  // S3 抢锁未结束时，同一个回调也必须已开始处理向量。
  const lock = Promise.withResolvers<boolean>();
  mocks.s3Lock.mockReturnValueOnce(lock.promise);
  const tenMinute = ticks.filter(({ time }) => time === '*/10 * * * *');
  const pending = tenMinute.map(({ cb }) => {
    const locksBefore = mocks.s3Lock.mock.calls.length;
    const vectorsBefore = mocks.vector.mock.calls.length;
    const result = cb();
    const s3Calls = mocks.s3Lock.mock.calls.length - locksBefore;
    expect(mocks.vector.mock.calls.length - vectorsBefore).toBe(s3Calls);
    return result;
  });
  lock.resolve(false);
  await Promise.all(pending);
  expect(mocks.s3Lock).toHaveBeenCalledExactlyOnceWith(9);
  expect(mocks.vector).toHaveBeenCalledTimes(1);
  expect(mocks.s3).toHaveBeenCalledTimes(1);

  mocks.s3Lock.mockResolvedValueOnce(true);
  mocks.vector.mockRejectedValueOnce(new Error('vector unavailable'));
  await Promise.all(tenMinute.map(({ cb }) => cb()));
  expect(mocks.s3).toHaveBeenCalledTimes(2);
  mocks.s3Lock.mockRejectedValueOnce(new Error('lock unavailable'));
  await Promise.all(tenMinute.map(({ cb }) => cb()));
  expect(mocks.vector).toHaveBeenCalledTimes(3);
});
