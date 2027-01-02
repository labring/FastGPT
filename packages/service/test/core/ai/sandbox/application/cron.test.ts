import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';

const cronMocks = vi.hoisted(() => ({
  setCron: vi.fn<(params: { time: string; cb: () => Promise<void> }) => void>(),
  retryStaleSandboxActivations: vi.fn<() => Promise<void>>(),
  checkTimerLock: vi.fn<() => Promise<boolean>>(),
  stopInactiveSandboxes: vi.fn<() => Promise<void>>(),
  backfillLegacyStoppedSandboxes: vi.fn<() => Promise<void>>(),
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
    reconcileOrphanSandboxResources: 'reconcileOrphanSandboxResources',
    periodicBackupSandboxes: 'periodicBackupSandboxes'
  }
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/resource', () => ({
  retryStaleStoppingSandboxes: cronMocks.retryStaleStoppingSandboxes,
  retryStaleDeletingSandboxes: cronMocks.retryStaleDeletingSandboxes,
  reconcileOrphanSandboxResources: cronMocks.reconcileOrphanSandboxResources
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/archive', () => ({
  archiveInactiveSandboxes: cronMocks.archiveInactiveSandboxes
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/backupStop', () => ({
  stopInactiveSandboxes: cronMocks.stopInactiveSandboxes
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/backupBackfill', () => ({
  backfillLegacyStoppedSandboxes: cronMocks.backfillLegacyStoppedSandboxes
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/lifecycle/service', () => ({
  retryStaleArchivingSandboxes: cronMocks.retryStaleArchivingSandboxes,
  retryStaleSandboxActivations: cronMocks.retryStaleSandboxActivations
}));

import { cronJob } from '@fastgpt/service/core/ai/sandbox/application/cron';

describe('sandbox cron application', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.systemInstanceConfig = createDefaultInstanceConfig();
    getTestInstanceConfig().subservice.agentSandbox.enabled = true;
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.baseUrl =
      'https://opensandbox.example.com';
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.apiKey = 'opensandbox-api-key';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-24T01:00:00.000Z'));
    cronMocks.checkTimerLock.mockResolvedValue(true);
    cronMocks.stopInactiveSandboxes.mockResolvedValue(undefined);
    cronMocks.backfillLegacyStoppedSandboxes.mockResolvedValue(undefined);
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

  it('delegates inactive stop sweep under timer lock and skips when timer lock is held', async () => {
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
    expect(cronMocks.stopInactiveSandboxes).toHaveBeenCalledTimes(1);

    cronMocks.checkTimerLock.mockResolvedValueOnce(false);
    await callback();
    expect(cronMocks.stopInactiveSandboxes).toHaveBeenCalledTimes(1);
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

  it('runs legacy stopped warm-volume backfill cron under timer lock', async () => {
    await cronJob();
    const callback = cronMocks.setCron.mock.calls[4]?.[0]?.cb;
    await callback();

    expect(cronMocks.setCron).toHaveBeenCalledWith({
      time: '*/10 * * * *',
      cb: expect.any(Function)
    });
    expect(cronMocks.checkTimerLock).toHaveBeenCalledWith({
      timerId: 'periodicBackupSandboxes',
      lockMinuted: 9
    });
    expect(cronMocks.backfillLegacyStoppedSandboxes).toHaveBeenCalledTimes(1);

    cronMocks.checkTimerLock.mockResolvedValueOnce(false);
    await callback();
    expect(cronMocks.backfillLegacyStoppedSandboxes).toHaveBeenCalledTimes(1);
  });

  it('skips all sandbox cron jobs when opensandbox config is absent', async () => {
    getTestInstanceConfig().subservice.agentSandbox.enabled = false;
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.baseUrl = '';
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.apiKey = '';

    await cronJob();
    const callbacks = cronMocks.setCron.mock.calls.map((call) => call[0]?.cb);
    expect(callbacks).toHaveLength(5);

    for (const callback of callbacks) {
      await callback();
    }

    expect(cronMocks.checkTimerLock).not.toHaveBeenCalled();
  });
});
