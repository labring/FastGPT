import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Call } from '@test/utils/request';

const mocks = vi.hoisted(() => ({
  authCert: vi.fn(),
  getLocale: vi.fn(),
  getVersions: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  authCert: mocks.authCert
}));

vi.mock('@fastgpt/service/common/middle/i18n', () => ({
  getLocale: mocks.getLocale
}));

vi.mock('@fastgpt/service/core/app/tool/systemTool/systemTool.repo', () => ({
  SystemToolRepo: {
    getInstance: vi.fn(() => ({
      getVersions: mocks.getVersions
    }))
  }
}));

import handler from '@/pages/api/core/plugin/team/tool/versions';

describe('GET /api/core/plugin/team/tool/versions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getLocale.mockReturnValue('en');
    mocks.getVersions.mockResolvedValue([{ version: '1.0.0' }]);
  });

  it('allows the owner member to list debug tool versions', async () => {
    mocks.authCert.mockResolvedValueOnce({ teamId: 'team-1', tmbId: 'tmb-1' });

    const res = await Call(handler, {
      query: {
        toolId: 'systemTool-weather',
        source: 'debug:tmbId:tmb-1'
      }
    });

    expect(res.code).toBe(200);
    expect(res.data).toEqual([{ version: '1.0.0' }]);
    expect(mocks.getVersions).toHaveBeenCalledWith({
      pluginId: 'systemTool-weather',
      source: 'debug:tmbId:tmb-1',
      lang: 'en'
    });
  });

  it('rejects listing another member debug tool versions before querying SystemToolRepo', async () => {
    mocks.authCert.mockResolvedValueOnce({ teamId: 'team-attacker', tmbId: 'tmb-attacker' });

    const res = await Call(handler, {
      query: {
        toolId: 'systemTool-weather',
        source: 'debug:tmbId:tmb-victim'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBe('plugin.debug_source_forbidden');
    expect(mocks.getVersions).not.toHaveBeenCalled();
  });
});
