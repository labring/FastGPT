import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TimerIdEnum } from '@fastgpt/service/common/system/timerLock/constants';
import { startCron } from '@/service/common/system/cron';

type CronTaskStub = {
  id?: string;
  stop: () => void | Promise<void>;
  destroy: () => void | Promise<void>;
};

const createCronTaskStub = (): CronTaskStub => ({
  stop: vi.fn(),
  destroy: vi.fn().mockResolvedValue(undefined)
});

const mocks = vi.hoisted(() => ({
  setCron: vi.fn<(params: { time: string; cb: () => void | Promise<void> }) => CronTaskStub>(),
  recovery: vi.fn(),
  recoverPermissionSwitches: vi.fn(),
  enqueueDatasetPermissionSync: vi.fn(),
  scheduleTriggerLock:
    vi.fn<(params: { timerId: string; lockMinuted: number }) => Promise<boolean>>(),
  s3: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  vector: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  getScheduleTriggerApp: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  loggerError: vi.fn()
}));

vi.mock('@fastgpt/service/common/logger', () => {
  const logCategory = new Proxy({}, { get: () => logCategory });
  return {
    LogCategories: logCategory,
    getLogger: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: mocks.loggerError
    })
  };
});
vi.mock('@fastgpt/service/common/system/cron', () => ({ setCron: mocks.setCron }));
vi.mock('@fastgpt/service/common/system/timerLock/utils', () => ({
  checkTimerLock: ({ timerId, lockMinuted }: { timerId: string; lockMinuted: number }) => {
    if (timerId === TimerIdEnum.scheduleTriggerApp) {
      return mocks.scheduleTriggerLock({ timerId, lockMinuted });
    }
    return Promise.resolve(false);
  }
}));
vi.mock('@fastgpt/service/support/permission/collection/enable', () => ({
  recoverPermissionSwitches: mocks.recoverPermissionSwitches
}));
vi.mock('@fastgpt/service/core/dataset/datasetPermissionSync', () => ({
  enqueueDatasetPermissionSync: mocks.enqueueDatasetPermissionSync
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
vi.mock('@/service/core/app/utils', () => ({
  getScheduleTriggerApp: mocks.getScheduleTriggerApp
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/cron', () => ({ cronJob: vi.fn() }));
vi.mock('@fastgpt/service/support/outLink/wechat/mq', () => ({
  resumeAllWechatPolling: vi.fn()
}));
vi.mock('@fastgpt/service/common/file/utils', () => ({ clearTmpUploadFiles: vi.fn() }));

const flushAsyncTasks = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.setCron.mockImplementation(() => createCronTaskStub());
  mocks.scheduleTriggerLock.mockResolvedValue(false);
  mocks.getScheduleTriggerApp.mockResolvedValue(undefined);
  mocks.s3.mockResolvedValue(undefined);
  mocks.vector.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

it('registers one recovery loop and keeps vector cleanup independent', async () => {
  startCron();
  expect(mocks.recovery).toHaveBeenCalledExactlyOnceWith({
    scope: 'app',
    tasks: {
      s3FileDelete: mocks.s3,
      datasetRebuild: expect.any(Function),
      datasetTraining: expect.any(Function),
      datasetTrainingPause: expect.any(Function),
      modelIssueScan: expect.any(Function),
      aiproxyChannelCleanup: expect.any(Function),
      wechatPolling: expect.any(Function),
      teamDelete: expect.any(Function),
      collectionPermissions: expect.any(Function),
      collectionDelete: expect.any(Function),
      datasetDelete: expect.any(Function),
      appDelete: expect.any(Function),
      chatCleanup: expect.any(Function),
      skillCreate: expect.any(Function),
      skillDelete: expect.any(Function)
    }
  });
  const assertValid = vi.fn();
  await mocks.recovery.mock.calls[0][0].tasks.collectionPermissions(assertValid);
  expect(mocks.recoverPermissionSwitches).toHaveBeenCalledExactlyOnceWith(
    assertValid,
    mocks.enqueueDatasetPermissionSync
  );
  const ticks = mocks.setCron.mock.calls.map(([cron]) => cron);
  expect(ticks.some(({ time }) => time === '*/30 * * * *')).toBe(false);
  const ttlTick = ticks.find(({ time }) => time === '*/5 * * * *');
  expect(ttlTick).toBeDefined();
  expect(() => ttlTick!.cb()).not.toThrow();
  await flushAsyncTasks();
  await Promise.all(ticks.filter(({ time }) => time === '*/10 * * * *').map(({ cb }) => cb()));
  expect(mocks.vector).toHaveBeenCalledOnce();
  expect(mocks.s3).not.toHaveBeenCalled();
});

it('shares TimerIdEnum.scheduleTriggerApp on startup with remaining-hour TTL and skips near the hourly boundary', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date(2026, 5, 7, 10, 15, 0));
  mocks.scheduleTriggerLock.mockResolvedValueOnce(false);

  startCron();
  await flushAsyncTasks();

  // 与整点扫描及旧版本共享同一 timerId，锁时长收口到当前小时剩余分钟（58 - 15 = 43）。
  expect(mocks.scheduleTriggerLock).toHaveBeenCalledExactlyOnceWith({
    timerId: TimerIdEnum.scheduleTriggerApp,
    lockMinuted: 43
  });
  expect(mocks.getScheduleTriggerApp).not.toHaveBeenCalled();

  // 临近整点（>= 58 分）直接跳过启动补扫，避免覆盖下一分钟整点触发。
  mocks.scheduleTriggerLock.mockClear();
  vi.setSystemTime(new Date(2026, 5, 7, 10, 58, 0));
  startCron();
  await flushAsyncTasks();
  expect(mocks.scheduleTriggerLock).not.toHaveBeenCalled();
  expect(mocks.getScheduleTriggerApp).not.toHaveBeenCalled();
});

it('runs startup scheduled trigger scan once when shared lock succeeds and uses 59-minute lock on hourly ticks', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date(2026, 5, 7, 10, 20, 0));
  mocks.scheduleTriggerLock.mockResolvedValueOnce(true);

  startCron();
  await flushAsyncTasks();

  expect(mocks.scheduleTriggerLock).toHaveBeenCalledExactlyOnceWith({
    timerId: TimerIdEnum.scheduleTriggerApp,
    lockMinuted: 38
  });
  expect(mocks.getScheduleTriggerApp).toHaveBeenCalledTimes(1);

  const hourlyTick = mocks.setCron.mock.calls
    .map(([cron]) => cron)
    .find(({ time }) => time === '0 */1 * * *');
  expect(hourlyTick).toBeDefined();

  mocks.scheduleTriggerLock.mockResolvedValueOnce(false);
  await hourlyTick!.cb();
  expect(mocks.scheduleTriggerLock).toHaveBeenLastCalledWith({
    timerId: TimerIdEnum.scheduleTriggerApp,
    lockMinuted: 59
  });
  expect(mocks.getScheduleTriggerApp).toHaveBeenCalledTimes(1);

  mocks.scheduleTriggerLock.mockResolvedValueOnce(true);
  await hourlyTick!.cb();
  expect(mocks.scheduleTriggerLock).toHaveBeenLastCalledWith({
    timerId: TimerIdEnum.scheduleTriggerApp,
    lockMinuted: 59
  });
  expect(mocks.getScheduleTriggerApp).toHaveBeenCalledTimes(2);
});

it('catches timer lock and scan rejections on startup and hourly ticks without unhandled rejections', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date(2026, 5, 7, 10, 15, 0));
  const unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on('unhandledRejection', onUnhandledRejection);

  try {
    const startupLockError = new Error('startup timer lock unavailable');
    mocks.scheduleTriggerLock.mockRejectedValueOnce(startupLockError);
    startCron();
    await flushAsyncTasks();

    expect(mocks.getScheduleTriggerApp).not.toHaveBeenCalled();
    expect(mocks.loggerError).toHaveBeenCalledWith('Startup scheduled trigger app scan failed', {
      error: startupLockError
    });

    const startupScanError = new Error('startup schedule scan failed');
    mocks.scheduleTriggerLock.mockResolvedValueOnce(true);
    mocks.getScheduleTriggerApp.mockRejectedValueOnce(startupScanError);
    startCron();
    await flushAsyncTasks();

    expect(mocks.getScheduleTriggerApp).toHaveBeenCalledTimes(1);
    expect(mocks.loggerError).toHaveBeenCalledWith('Startup scheduled trigger app scan failed', {
      error: startupScanError
    });

    const hourlyTick = mocks.setCron.mock.calls
      .map(([cron]) => cron)
      .find(({ time }) => time === '0 */1 * * *');
    expect(hourlyTick).toBeDefined();

    const hourlyLockError = new Error('hourly timer lock unavailable');
    mocks.scheduleTriggerLock.mockRejectedValueOnce(hourlyLockError);
    await hourlyTick!.cb();
    expect(mocks.loggerError).toHaveBeenCalledWith('Scheduled trigger app scan failed', {
      error: hourlyLockError
    });

    const hourlyScanError = new Error('hourly schedule scan failed');
    mocks.scheduleTriggerLock.mockResolvedValueOnce(true);
    mocks.getScheduleTriggerApp.mockRejectedValueOnce(hourlyScanError);
    await hourlyTick!.cb();
    expect(mocks.loggerError).toHaveBeenCalledWith('Scheduled trigger app scan failed', {
      error: hourlyScanError
    });

    await flushAsyncTasks();
    expect(unhandledRejections).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandledRejection);
  }
});

it('destroys replaced OceanBase TTL cron tasks across repeated startCron() calls in node-cron getTasks()', async () => {
  const nodeCronEntry = path.resolve(
    import.meta.dirname,
    '../../../../../../packages/service/node_modules/node-cron/dist/node-cron.js'
  );
  const realNodeCron = (await import(pathToFileURL(nodeCronEntry).href)).default as {
    schedule: (
      time: string,
      cb: () => void
    ) => { id: string; stop: () => void | Promise<void>; destroy: () => void | Promise<void> };
    getTasks: () => Map<string, unknown>;
  };

  const ttlTasks: Array<{
    id: string;
    stop: () => void | Promise<void>;
    destroy: () => void | Promise<void>;
  }> = [];
  mocks.setCron.mockImplementation(({ time, cb }) => {
    if (time === '*/5 * * * *') {
      const task = realNodeCron.schedule(time, () => {
        void cb();
      });
      ttlTasks.push(task);
      return task;
    }
    return createCronTaskStub();
  });

  try {
    startCron();
    expect(ttlTasks).toHaveLength(1);
    const task1Id = ttlTasks[0]!.id;
    expect(realNodeCron.getTasks().has(task1Id)).toBe(true);

    startCron();
    expect(ttlTasks).toHaveLength(2);
    const task2Id = ttlTasks[1]!.id;
    expect(task2Id).not.toBe(task1Id);
    expect(realNodeCron.getTasks().has(task1Id)).toBe(false);
    expect(realNodeCron.getTasks().has(task2Id)).toBe(true);

    startCron();
    expect(ttlTasks).toHaveLength(3);
    const task3Id = ttlTasks[2]!.id;
    expect(realNodeCron.getTasks().has(task2Id)).toBe(false);
    expect(realNodeCron.getTasks().has(task3Id)).toBe(true);
  } finally {
    mocks.setCron.mockReset();
    for (const task of ttlTasks) {
      await Promise.resolve(task.destroy()).catch(() => undefined);
    }
  }
});
