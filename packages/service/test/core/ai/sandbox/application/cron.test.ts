import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SandboxInstanceDTO,
  SandboxInstanceRepository
} from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';

const sandboxRepoOverrides = vi.hoisted(
  (): Partial<Pick<SandboxInstanceRepository, 'findInactiveRunning'>> => ({})
);

const cronMocks = vi.hoisted(() => ({
  setCron: vi.fn<(params: { time: string; cb: () => Promise<void> }) => void>(),
  retryStaleSandboxActivations: vi.fn<() => Promise<void>>(),
  checkTimerLock: vi.fn<() => Promise<boolean>>(),
  findInactiveRunning: vi.fn<SandboxInstanceRepository['findInactiveRunning']>(),
  stopSandboxResources: vi.fn<() => Promise<void>>(),
  retryStaleStoppingSandboxes: vi.fn<() => Promise<void>>(),
  retryStaleDeletingSandboxes: vi.fn<() => Promise<void>>(),
  reconcileOrphanSandboxResources: vi.fn<() => Promise<void>>(),
  archiveInactiveSandboxes: vi.fn<() => Promise<void>>(),
  retryStaleArchivingSandboxes: vi.fn<() => Promise<void>>()
}));

vi.mock('@fastgpt/service/common/system/cron', () => ({
  setCron: cronMocks.setCron
}));

vi.mock('@fastgpt/service/common/system/timerLock/utils', () => ({
  checkTimerLock: cronMocks.checkTimerLock
}));

vi.mock('@fastgpt/service/common/system/timerLock/constants', () => ({
  TimerIdEnum: {
    stopInactiveSandboxes: 'stopInactiveSandboxes',
    archiveInactiveSandboxes: 'archiveInactiveSandboxes',
    recoverStaleSandboxOperations: 'recoverStaleSandboxOperations',
    reconcileOrphanSandboxResources: 'reconcileOrphanSandboxResources'
  }
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'SandboxInstanceRepository',
    overrides: sandboxRepoOverrides
  });
});

vi.mock('@fastgpt/service/core/ai/sandbox/application/resource', () => ({
  stopSandboxResources: cronMocks.stopSandboxResources,
  retryStaleStoppingSandboxes: cronMocks.retryStaleStoppingSandboxes,
  retryStaleDeletingSandboxes: cronMocks.retryStaleDeletingSandboxes,
  reconcileOrphanSandboxResources: cronMocks.reconcileOrphanSandboxResources
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/archive', () => ({
  archiveInactiveSandboxes: cronMocks.archiveInactiveSandboxes
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/lifecycle/service', () => ({
  retryStaleArchivingSandboxes: cronMocks.retryStaleArchivingSandboxes,
  retryStaleSandboxActivations: cronMocks.retryStaleSandboxActivations
}));

import { cronJob } from '@fastgpt/service/core/ai/sandbox/application/cron';

describe('sandbox cron application', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(sandboxRepoOverrides);
    sandboxRepoOverrides.findInactiveRunning = cronMocks.findInactiveRunning;
    global.systemInstanceConfig = createDefaultInstanceConfig();
    getTestInstanceConfig().subservice.agentSandbox.enabled = true;
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.baseUrl =
      'https://opensandbox.example.com';
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.apiKey = 'opensandbox-api-key';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-24T01:00:00.000Z'));
    cronMocks.checkTimerLock.mockResolvedValue(true);
    cronMocks.archiveInactiveSandboxes.mockResolvedValue(undefined);
    cronMocks.retryStaleArchivingSandboxes.mockResolvedValue(undefined);
    cronMocks.retryStaleStoppingSandboxes.mockResolvedValue(undefined);
    cronMocks.retryStaleDeletingSandboxes.mockResolvedValue(undefined);
    cronMocks.reconcileOrphanSandboxResources.mockResolvedValue(undefined);
    cronMocks.retryStaleSandboxActivations.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stops inactive running sandbox resources', async () => {
    const resources: SandboxInstanceDTO[] = [
      {
        _id: '68ad85a7463006c963799a01',
        provider: 'opensandbox',
        sandboxId: 'sandbox-1',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        userId: 'user-1',
        status: 'running',
        lastActiveAt: new Date('2026-06-24T00:00:00.000Z')
      }
    ];
    cronMocks.findInactiveRunning.mockResolvedValueOnce(resources);

    await cronJob();
    const callback = cronMocks.setCron.mock.calls[0]?.[0]?.cb;
    await callback();

    expect(cronMocks.setCron).toHaveBeenCalledWith({
      time: '*/10 * * * *',
      cb: expect.any(Function)
    });
    expect(cronMocks.checkTimerLock).toHaveBeenCalledWith({
      timerId: 'stopInactiveSandboxes',
      lockMinuted: 9
    });
    expect(cronMocks.findInactiveRunning).toHaveBeenCalledWith({
      inactiveBefore: new Date('2026-06-24T00:00:00.000Z')
    });
    expect(cronMocks.stopSandboxResources).toHaveBeenCalledWith(resources);

    // 同一个已注册回调应在下一轮读取新快照，不保留注册时的闲置阈值。
    getTestInstanceConfig().subservice.agentSandbox.common.suspendMinutes = 30;
    cronMocks.findInactiveRunning.mockResolvedValueOnce(resources);
    await callback();
    expect(cronMocks.findInactiveRunning).toHaveBeenLastCalledWith({
      inactiveBefore: new Date('2026-06-24T00:30:00.000Z')
    });
  });

  it('does not query resources when the scheduler timer lock is held', async () => {
    cronMocks.checkTimerLock.mockResolvedValueOnce(false);

    await cronJob();
    const callback = cronMocks.setCron.mock.calls[0]?.[0]?.cb;
    await callback();

    expect(cronMocks.findInactiveRunning).not.toHaveBeenCalled();
    expect(cronMocks.stopSandboxResources).not.toHaveBeenCalled();
  });

  it('runs archive cron under timer lock', async () => {
    await cronJob();
    const callback = cronMocks.setCron.mock.calls[1]?.[0]?.cb;
    await callback();

    expect(cronMocks.setCron).toHaveBeenCalledWith({
      time: '0 */1 * * *',
      cb: expect.any(Function)
    });
    expect(cronMocks.checkTimerLock).toHaveBeenCalledWith({
      timerId: 'archiveInactiveSandboxes',
      lockMinuted: 55
    });
    expect(cronMocks.archiveInactiveSandboxes).toHaveBeenCalledTimes(1);

    cronMocks.checkTimerLock.mockResolvedValueOnce(false);
    await callback();
    expect(cronMocks.archiveInactiveSandboxes).toHaveBeenCalledTimes(1);
  });

  it('runs stale archiving cleanup cron under timer lock', async () => {
    await cronJob();
    const callback = cronMocks.setCron.mock.calls[2]?.[0]?.cb;
    await callback();

    expect(cronMocks.setCron).toHaveBeenCalledWith({
      time: '*/10 * * * *',
      cb: expect.any(Function)
    });
    expect(cronMocks.checkTimerLock).toHaveBeenCalledWith({
      timerId: 'recoverStaleSandboxOperations',
      lockMinuted: 9
    });
    expect(cronMocks.retryStaleArchivingSandboxes).toHaveBeenCalledTimes(1);
    expect(cronMocks.retryStaleStoppingSandboxes).toHaveBeenCalledTimes(1);
    expect(cronMocks.retryStaleDeletingSandboxes).toHaveBeenCalledTimes(1);
    expect(cronMocks.retryStaleSandboxActivations).toHaveBeenCalledTimes(1);
  });

  it('runs orphan sandbox reconciliation cron under timer lock', async () => {
    await cronJob();
    const callback = cronMocks.setCron.mock.calls[3]?.[0]?.cb;
    await callback();

    expect(cronMocks.setCron).toHaveBeenCalledWith({
      time: '*/30 * * * *',
      cb: expect.any(Function)
    });
    expect(cronMocks.checkTimerLock).toHaveBeenCalledWith({
      timerId: 'reconcileOrphanSandboxResources',
      lockMinuted: 25
    });
    expect(cronMocks.reconcileOrphanSandboxResources).toHaveBeenCalledTimes(1);
  });

  it('skips all sandbox cron jobs when opensandbox config is absent', async () => {
    getTestInstanceConfig().subservice.agentSandbox.enabled = false;
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.baseUrl = '';
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.apiKey = '';

    await cronJob();
    const callbacks = cronMocks.setCron.mock.calls.map((call) => call[0]?.cb);
    expect(callbacks).toHaveLength(4);

    for (const callback of callbacks) {
      await callback();
    }

    expect(cronMocks.checkTimerLock).not.toHaveBeenCalled();
  });
});
