import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ proUrl: 'http://pro.invalid/api', get: vi.fn() }));

vi.mock('@fastgpt/service/common/system/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/system/constants')>()),
  get FastGPTProUrl() {
    return mocks.proUrl;
  }
}));
vi.mock('@fastgpt/service/thirdProvider/fastgptPro/plusRequest', () => ({ GET: mocks.get }));

import { getSsoConfigured } from '@fastgpt/service/common/system/sso';

describe('getSsoConfigured', () => {
  let originalConfiguredHandler: typeof global.getSsoConfiguredHandler;

  beforeEach(() => {
    originalConfiguredHandler = global.getSsoConfiguredHandler;
    global.getSsoConfiguredHandler = undefined;
    mocks.proUrl = 'http://pro.invalid/api';
    mocks.get.mockReset();
  });

  afterEach(() => {
    global.getSsoConfiguredHandler = originalConfiguredHandler;
  });

  it('uses the Pro process resolver without a self request', async () => {
    global.getSsoConfiguredHandler = () => true;
    await expect(getSsoConfigured()).resolves.toBe(true);
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it('returns false in community deployments without a Pro request', async () => {
    mocks.proUrl = '';
    await expect(getSsoConfigured()).resolves.toBe(false);
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'queries Pro without includeProvider in getSsoConfigured so callers never trigger SSO probing (enabled=%s)',
    async (enabled) => {
      mocks.get.mockResolvedValueOnce({ enabled });
      await expect(getSsoConfigured()).resolves.toBe(enabled);
      expect(mocks.get).toHaveBeenCalledWith({
        url: '/common/system/sso/config',
        params: {},
        config: { timeout: 1500 }
      });
    }
  );

  it('ignores extra future fields in Pro SSO config responses while validating enabled', async () => {
    mocks.get.mockResolvedValueOnce({ enabled: true, futureProviderField: 'v420' });
    await expect(getSsoConfigured()).resolves.toBe(true);
  });

  it('hides request details and rejects unreachable, malformed, or invalid local responses', async () => {
    mocks.get.mockRejectedValueOnce(new Error('synthetic-private-pro-token'));
    const error = await getSsoConfigured().catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty('message', 'SSO configuration is unavailable');
    expect(JSON.stringify(error)).not.toContain('synthetic-private-pro-token');

    mocks.get.mockResolvedValueOnce({ enabled: 'true' });
    await expect(getSsoConfigured()).rejects.toThrow('SSO configuration is unavailable');
    Reflect.set(global, 'getSsoConfiguredHandler', () => 'true');
    await expect(getSsoConfigured()).rejects.toThrow('SSO configuration is unavailable');
  });
});
