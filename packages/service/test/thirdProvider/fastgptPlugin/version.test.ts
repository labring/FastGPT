import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const envState = vi.hoisted(() => ({
  PLUGIN_BASE_URL: 'http://plugin-server:3000'
}));

const pluginClientMocks = vi.hoisted(() => ({
  getPluginServiceFeatures: vi.fn()
}));

vi.mock('@fastgpt/service/env', () => ({
  serviceEnv: envState
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/index', () => ({
  pluginClient: pluginClientMocks
}));

type GetPluginServerVersion =
  typeof import('@fastgpt/service/thirdProvider/fastgptPlugin/version').getPluginServerVersion;

describe('getPluginServerVersion', () => {
  let getPluginServerVersion: GetPluginServerVersion;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    envState.PLUGIN_BASE_URL = 'http://plugin-server:3000';
    pluginClientMocks.getPluginServiceFeatures.mockReset();
    vi.resetModules();
    ({ getPluginServerVersion } = await import(
      '@fastgpt/service/thirdProvider/fastgptPlugin/version'
    ));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fetches, normalizes, deduplicates concurrent calls, and caches for 60s', async () => {
    pluginClientMocks.getPluginServiceFeatures.mockResolvedValue({
      remoteDebug: false,
      version: 'v1.4.0-beta1'
    });

    const [v1, v2] = await Promise.all([getPluginServerVersion(), getPluginServerVersion()]);
    expect(v1).toBe('1.4.0-beta1');
    expect(v2).toBe('1.4.0-beta1');
    expect(pluginClientMocks.getPluginServiceFeatures).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(59_000);
    await expect(getPluginServerVersion()).resolves.toBe('1.4.0-beta1');
    expect(pluginClientMocks.getPluginServiceFeatures).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2_000);
    pluginClientMocks.getPluginServiceFeatures.mockResolvedValueOnce({
      remoteDebug: false,
      version: '1.5.0'
    });
    await expect(getPluginServerVersion()).resolves.toBe('1.5.0');
    expect(pluginClientMocks.getPluginServiceFeatures).toHaveBeenCalledTimes(2);
  });

  it('caches failures and missing versions for 10s', async () => {
    pluginClientMocks.getPluginServiceFeatures.mockRejectedValueOnce(new Error('timeout'));

    await expect(getPluginServerVersion()).resolves.toBeUndefined();
    expect(pluginClientMocks.getPluginServiceFeatures).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(9_000);
    await expect(getPluginServerVersion()).resolves.toBeUndefined();
    expect(pluginClientMocks.getPluginServiceFeatures).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2_000);
    pluginClientMocks.getPluginServiceFeatures.mockResolvedValueOnce({
      remoteDebug: false,
      version: '1.4.0'
    });
    await expect(getPluginServerVersion()).resolves.toBe('1.4.0');
    expect(pluginClientMocks.getPluginServiceFeatures).toHaveBeenCalledTimes(2);
  });

  it('invalidates cache immediately when PLUGIN_BASE_URL changes', async () => {
    pluginClientMocks.getPluginServiceFeatures.mockResolvedValueOnce({
      remoteDebug: false,
      version: '1.4.0'
    });
    await expect(getPluginServerVersion()).resolves.toBe('1.4.0');

    envState.PLUGIN_BASE_URL = 'http://plugin-server-v2:3000';
    pluginClientMocks.getPluginServiceFeatures.mockResolvedValueOnce({
      remoteDebug: false,
      version: '1.5.0'
    });
    await expect(getPluginServerVersion()).resolves.toBe('1.5.0');
    expect(pluginClientMocks.getPluginServiceFeatures).toHaveBeenCalledTimes(2);
  });
});

describe('isInstalledPluginCompatible', () => {
  it('evaluates SemVer compatibility and conservatively allows missing engines or unknown serverVersion', async () => {
    const { isInstalledPluginCompatible } = await import(
      '@fastgpt/service/thirdProvider/fastgptPlugin/version'
    );

    expect(
      isInstalledPluginCompatible({
        engines: { pluginServer: '>=1.4.0' },
        serverVersion: '1.3.2'
      })
    ).toBe(false);
    expect(
      isInstalledPluginCompatible({
        engines: { pluginServer: '>=1.4.0' },
        serverVersion: '1.4.0'
      })
    ).toBe(true);
    expect(
      isInstalledPluginCompatible({
        engines: undefined,
        serverVersion: '1.3.2'
      })
    ).toBe(true);
    expect(
      isInstalledPluginCompatible({
        engines: { pluginServer: '>=1.4.0' },
        serverVersion: undefined
      })
    ).toBe(true);
  });
});
