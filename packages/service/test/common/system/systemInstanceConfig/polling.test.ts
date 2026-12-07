import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import type {
  SystemInstanceConfigRepository,
  SystemInstanceConfigScopeVersionDTO
} from '@fastgpt/dal/db/repos/systemInstanceConfig/repo.type';
import {
  clearSystemInstanceConfigCollection,
  createSystemInstanceConfigContainerMock,
  findOneSystemInstanceConfigDoc,
  getSystemInstanceConfigCollection,
  seedSystemInstanceConfigDocs
} from '@test/utils/systemInstanceConfigFixture';

const pollingMocks = vi.hoisted(() => ({
  findScopeVersions: undefined as SystemInstanceConfigRepository['findScopeVersions'] | undefined
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return createSystemInstanceConfigContainerMock(actual, {
    mockHandlers: {
      findScopeVersions: (...args) =>
        pollingMocks.findScopeVersions
          ? pollingMocks.findScopeVersions(...args)
          : actual.injectRepo(SystemInstanceConfigRepoToken).findScopeVersions(...args)
    }
  });
});

import {
  readSystemConfigScopeVersions,
  startSystemConfigPolling
} from '../../../../common/system/systemInstanceConfig/polling';

describe('readSystemConfigScopeVersions', () => {
  it('reads only primary version metadata and includes document identity', async () => {
    await clearSystemInstanceConfigCollection();
    await seedSystemInstanceConfigDocs({
      domain: 'site',
      revision: 3,
      overrides: { name: 'Config' }
    });
    const doc = await findOneSystemInstanceConfigDoc({ domain: 'site' });
    // 开发期残留 scope 不能再触发系统配置刷新。
    await getSystemInstanceConfigCollection().insertOne({
      domain: 'langfuse',
      overrides: {},
      revision: 99,
      schemaVersion: 1
    });
    const find = vi.spyOn(Object.getPrototypeOf(getSystemInstanceConfigCollection()), 'find');
    try {
      expect(await readSystemConfigScopeVersions()).toEqual({ site: `${String(doc?._id)}:3` });
      const instanceConfigCalls = find.mock.calls.filter(
        (call) => typeof call[0] === 'object' && call[0] !== null && 'domain' in call[0]
      );
      expect(instanceConfigCalls.length).toBeGreaterThan(0);
      const options = instanceConfigCalls[0][1];
      expect(options?.projection).toEqual({ _id: 1, domain: 1, revision: 1 });
      const preference = options?.readPreference;
      expect(typeof preference === 'string' ? preference : preference?.mode).toBe('primary');
    } finally {
      find.mockRestore();
    }
  });
});

describe('startSystemConfigPolling', () => {
  const read = vi.fn<() => Promise<SystemInstanceConfigScopeVersionDTO[]>>();
  const refresh =
    vi.fn<(params: { changedScopes: string[]; initialLoad: boolean }) => Promise<void>>();
  let stop: (() => Promise<void>) | undefined;
  let stopPro: (() => Promise<void>) | undefined;
  const row = (
    domain: SystemInstanceConfigScopeVersionDTO['domain'],
    revision: number,
    _id: string = domain
  ): SystemInstanceConfigScopeVersionDTO => ({ domain, revision, _id });

  beforeEach(() => {
    vi.useFakeTimers();
    read.mockReset().mockResolvedValue([row('site', 1)]);
    refresh.mockReset().mockResolvedValue(undefined);
    pollingMocks.findScopeVersions = async () => read();
  });
  afterEach(async () => {
    pollingMocks.findScopeVersions = undefined;
    await stop?.();
    await stopPro?.();
    stop = undefined;
    stopPro = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('loads initially, then polls once per second without reloading unchanged scopes', async () => {
    stop = startSystemConfigPolling({ key: 'app', refresh });
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledWith({ changedScopes: ['site'], initialLoad: true });
    await vi.advanceTimersByTimeAsync(999);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenCalledTimes(1);
    read.mockResolvedValue([row('site', 2), row('proEnv', 1)]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenLastCalledWith({
      changedScopes: ['site', 'proEnv'],
      initialLoad: false
    });
    await stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('detects deletion and recreation with the same revision', async () => {
    stop = startSystemConfigPolling({ key: 'app', refresh });
    await vi.advanceTimersByTimeAsync(0);
    read.mockResolvedValue([row('site', 1, 'replacement')]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledTimes(2);
    read.mockResolvedValue([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenLastCalledWith({ changedScopes: ['site'], initialLoad: false });
  });

  it('retries failed reads and refreshes without confirming the failed version', async () => {
    read.mockRejectedValueOnce(new Error('read failed'));
    refresh.mockRejectedValueOnce(new Error('refresh failed'));
    stop = startSystemConfigPolling({ key: 'app', refresh });
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('detects auxiliary changes without blocking config refresh when metadata is unavailable', async () => {
    const metadata = vi.fn().mockResolvedValue({ 'migration:license-config': 'pending' });
    stop = startSystemConfigPolling({ key: 'pro', refresh, readAuxiliaryVersions: metadata });
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledWith({
      changedScopes: ['site', 'migration:license-config'],
      initialLoad: true
    });

    metadata.mockRejectedValueOnce(new Error('temporary metadata failure'));
    read.mockResolvedValue([row('site', 2)]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenLastCalledWith({ changedScopes: ['site'], initialLoad: false });

    metadata.mockResolvedValue({ 'migration:license-config': 'succeeded' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenLastCalledWith({
      changedScopes: ['migration:license-config'],
      initialLoad: false
    });
  });

  it('waits one second after a slow refresh and catches writes made during that refresh', async () => {
    let finish: () => void = () => {};
    refresh.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    stop = startSystemConfigPolling({ key: 'app', refresh });
    await vi.advanceTimersByTimeAsync(0);
    read.mockResolvedValue([row('site', 2)]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(read).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(999);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenLastCalledWith({ changedScopes: ['site'], initialLoad: false });
  });

  it('keeps waiting for readiness even if no further database writes occur', async () => {
    const ready = vi.fn().mockResolvedValue(false);
    stop = startSystemConfigPolling({ key: 'pro', refresh, isReady: ready });
    await vi.advanceTimersByTimeAsync(2000);
    expect(read).not.toHaveBeenCalled();
    ready.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('deduplicates registration per role and allows a stopped role to register again', async () => {
    stop = startSystemConfigPolling({ key: 'app', refresh });
    const unused = vi.fn();
    expect(startSystemConfigPolling({ key: 'app', refresh: unused })).toBe(stop);
    stopPro = startSystemConfigPolling({ key: 'pro', refresh: unused });
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledOnce();
    expect(unused).toHaveBeenCalledOnce();
    await stop();
    stop = startSystemConfigPolling({ key: 'app', refresh });
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('does not publish a query that completes after stopping', async () => {
    let finish: (value: unknown[]) => void = () => {};
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    stop = startSystemConfigPolling({ key: 'app', refresh });
    const stopped = stop();
    finish([row('site', 1)]);
    await stopped;
    expect(refresh).not.toHaveBeenCalled();
  });

  it('does not start a database read if stopped while waiting for readiness', async () => {
    let finish: (ready: boolean) => void = () => {};
    const ready = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    stop = startSystemConfigPolling({ key: 'pro', refresh, isReady: () => ready });
    const stopped = stop();
    finish(true);
    await stopped;
    expect(read).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });
});
