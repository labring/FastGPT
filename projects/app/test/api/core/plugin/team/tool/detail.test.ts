import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Call } from '@test/utils/request';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';

const mocks = vi.hoisted(() => ({
  authCert: vi.fn(),
  getLocale: vi.fn(),
  getSystemToolDetail: vi.fn()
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
      getSystemToolDetail: mocks.getSystemToolDetail
    }))
  }
}));

import handler from '@/pages/api/core/plugin/team/tool/detail';

describe('GET /api/core/plugin/team/tool/detail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getLocale.mockReturnValue('en');
    mocks.getSystemToolDetail.mockResolvedValue({
      id: 'systemTool-weather',
      version: '1.0.0',
      status: PluginStatusEnum.Normal,
      source: 'debug:tmbId:tmb-1',
      isToolSet: false,
      avatar: 'weather.svg',
      name: 'Weather',
      intro: 'Weather debug',
      author: 'FastGPT',
      tags: [],
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      hasSystemSecret: false,
      systemSecretStatus: 'none'
    });
  });

  it('allows the owner member to inspect a debug tool detail', async () => {
    mocks.authCert.mockResolvedValueOnce({ teamId: 'team-1', tmbId: 'tmb-1' });

    const res = await Call(handler, {
      query: {
        toolId: 'systemTool-weather',
        source: 'debug:tmbId:tmb-1'
      }
    });

    expect(res.code).toBe(200);
    expect(mocks.getSystemToolDetail).toHaveBeenCalledWith({
      pluginId: 'systemTool-weather',
      lang: 'en',
      source: 'debug:tmbId:tmb-1',
      version: undefined
    });
  });

  it('rejects reading another member debug tool detail before querying SystemToolRepo', async () => {
    mocks.authCert.mockResolvedValueOnce({ teamId: 'team-attacker', tmbId: 'tmb-attacker' });

    const res = await Call(handler, {
      query: {
        toolId: 'systemTool-weather',
        source: 'debug:tmbId:tmb-victim'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBe('plugin.debug_source_forbidden');
    expect(mocks.getSystemToolDetail).not.toHaveBeenCalled();
  });
});
