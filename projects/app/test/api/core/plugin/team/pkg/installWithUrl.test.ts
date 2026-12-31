import crypto from 'node:crypto';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Call } from '@test/utils/request';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UserError } from '@fastgpt/global/common/error/utils';
import { formatPluginInstallFailureReasons } from '@fastgpt/global/core/plugin/utils';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { getZodParseErrorInputSource } from '@fastgpt/service/common/zod/requestParseError';
import enApp from '@fastgpt/web/i18n/en/app.json';
import zhCNApp from '@fastgpt/web/i18n/zh-CN/app.json';
import zhHantApp from '@fastgpt/web/i18n/zh-Hant/app.json';
import koKRApp from '@fastgpt/web/i18n/ko-KR/app.json';
import trTRApp from '@fastgpt/web/i18n/tr-TR/app.json';
import arApp from '@fastgpt/web/i18n/ar/app.json';

const mocks = vi.hoisted(() => ({
  authUserPer: vi.fn(),
  assertTeamPluginInstallEnabled: vi.fn(),
  assertTeamPluginSourceReady: vi.fn(),
  upsertTeamInstalledPluginPolicy: vi.fn(),
  addAuditLogs: vi.fn(),
  installPlugins: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authUserPer: mocks.authUserPer
}));

vi.mock('@fastgpt/service/core/plugin/teamPluginPolicy', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/plugin/teamPluginPolicy')>();
  return {
    assertTeamPluginInstallEnabled: () => {
      actual.assertTeamPluginInstallEnabled();
      mocks.assertTeamPluginInstallEnabled();
    },
    assertTeamPluginSourceReady: mocks.assertTeamPluginSourceReady,
    getRawPluginIdFromSystemToolId: (toolId: string) =>
      toolId.replace(/^systemTool-/, '').split('/')[0],
    upsertTeamInstalledPluginPolicy: mocks.upsertTeamInstalledPluginPolicy
  };
});

vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  addAuditLogs: mocks.addAuditLogs
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin', () => ({
  pluginClient: {
    installPlugins: mocks.installPlugins
  }
}));

import handler from '@/pages/api/core/plugin/team/pkg/installWithUrl';

const plugin = {
  pluginId: 'weather',
  version: '1.0.0',
  etag: 'etag-weather',
  permission: ['userInfo:read']
};

describe('install team plugin from URL handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.systemInstanceConfig = createDefaultInstanceConfig();
    getTestInstanceConfig().feature.enableTeamPluginUpload = true;
    mocks.assertTeamPluginInstallEnabled.mockImplementation(() => undefined);
    mocks.authUserPer.mockResolvedValue({ teamId: 'team-1', tmbId: 'tmb-1' });
    mocks.installPlugins.mockResolvedValue({ failed: [] });
    mocks.assertTeamPluginSourceReady.mockResolvedValue(undefined);
    mocks.upsertTeamInstalledPluginPolicy.mockResolvedValue(undefined);
    mocks.addAuditLogs.mockResolvedValue(undefined);
  });

  it('checks the feature gate before installing marketplace plugins', async () => {
    const res = await Call(handler, {
      body: {
        downloadUrls: ['https://marketplace.fastgpt.io/plugin/weather.pkg'],
        plugins: [plugin]
      }
    });

    expect(res.code).toBe(200);
    expect(mocks.assertTeamPluginInstallEnabled).toHaveBeenCalledOnce();
    expect(mocks.installPlugins).toHaveBeenCalledWith(
      ['https://marketplace.fastgpt.io/plugin/weather.pkg'],
      { source: 'teamId:team-1' }
    );

    getTestInstanceConfig().feature.enableTeamPluginUpload = false;
    const disabled = await Call(handler, {
      body: {
        downloadUrls: ['https://marketplace.fastgpt.io/plugin/weather.pkg'],
        plugins: [plugin]
      }
    });
    expect(disabled.error).toBe(TeamErrEnum.teamPluginInstallDisabled);
    expect(mocks.installPlugins).toHaveBeenCalledOnce();
  });

  it('does not call the plugin service when team installation is disabled', async () => {
    getTestInstanceConfig().feature.enableTeamPluginUpload = false;

    const res = await Call(handler, {
      body: {
        downloadUrls: ['https://marketplace.fastgpt.io/plugin/weather.pkg'],
        plugins: [plugin]
      }
    });

    expect(res.code).not.toBe(200);
    expect(res.error).toBe(TeamErrEnum.teamPluginInstallDisabled);
    expect(mocks.authUserPer).not.toHaveBeenCalled();
    expect(mocks.installPlugins).not.toHaveBeenCalled();
  });

  it('returns 500 UserError with localized message when all plugins fail', async () => {
    const failedUrl = 'https://marketplace.fastgpt.io/plugin/weather.pkg';
    mocks.installPlugins.mockResolvedValueOnce({
      failed: [
        {
          url: failedUrl,
          reason: { en: 'Download failed', 'zh-CN': '下载失败' }
        }
      ]
    });

    const res = await Call(handler, {
      headers: { cookie: 'NEXT_LOCALE=zh-CN' },
      body: {
        downloadUrls: [failedUrl],
        plugins: [plugin]
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeInstanceOf(UserError);
    expect(res.error?.message).toBe('下载失败');
    expect(res.error?.displayMessage).toBe('下载失败');
    expect(mocks.upsertTeamInstalledPluginPolicy).not.toHaveBeenCalled();
  });

  it('returns 200 with failed list on partial success and writes policy only for succeeded plugins', async () => {
    const okUrl = 'https://marketplace.fastgpt.io/plugin/weather.pkg';
    const failUrl = 'https://marketplace.fastgpt.io/plugin/search.pkg';
    const searchPlugin = {
      pluginId: 'search',
      version: '1.0.0',
      etag: 'etag-search',
      permission: []
    };
    const failed = [
      {
        url: failUrl,
        reason: { en: 'Checksum mismatch', 'zh-CN': '校验失败' }
      }
    ];
    mocks.installPlugins.mockResolvedValueOnce({
      failed: [
        {
          ...failed[0],
          extraField: 'should-be-stripped-by-schema'
        }
      ]
    });

    const res = await Call(handler, {
      body: {
        downloadUrls: [okUrl, failUrl],
        plugins: [plugin, searchPlugin]
      }
    });

    expect(res.code).toBe(200);
    expect(res.data).toEqual({ failed });
    expect(mocks.upsertTeamInstalledPluginPolicy).toHaveBeenCalledTimes(1);
    expect(mocks.upsertTeamInstalledPluginPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: 'weather'
      })
    );
  });

  it('installs multiple plugins from a single .zip bundle URL and writes policies only for installed items on partial success', async () => {
    const zipUrl =
      'https://marketplace.fastgpt.io/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=weather,search';
    const searchPlugin = {
      pluginId: 'search',
      version: '1.0.0',
      etag: 'etag-search',
      permission: []
    };
    const failed = [
      {
        url: zipUrl,
        reason: { en: 'Invalid pkg', 'zh-CN': '插件包无效' }
      }
    ];
    mocks.installPlugins.mockResolvedValueOnce({
      installed: [{ pluginId: 'weather', version: '1.0.0', etag: 'etag-weather' }],
      failed
    });

    const res = await Call(handler, {
      body: {
        downloadUrls: [zipUrl],
        plugins: [plugin, searchPlugin]
      }
    });

    expect(res.code).toBe(200);
    expect(res.data).toEqual({
      installed: [{ pluginId: 'weather', version: '1.0.0', etag: 'etag-weather' }],
      failed
    });
    expect(mocks.upsertTeamInstalledPluginPolicy).toHaveBeenCalledTimes(1);
    expect(mocks.upsertTeamInstalledPluginPolicy).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: 'weather' })
    );
  });

  it('writes policies for all plugins on full .zip bundle success and rejects full failure without writing policies', async () => {
    const zipUrl =
      'https://marketplace.fastgpt.io/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=weather,search';
    const searchPlugin = {
      pluginId: 'search',
      version: '1.0.0',
      etag: 'etag-search',
      permission: []
    };
    mocks.installPlugins.mockResolvedValueOnce({
      installed: [
        { pluginId: 'weather', version: '1.0.0', etag: 'etag-weather' },
        { pluginId: 'search', version: '1.0.0', etag: 'etag-search' }
      ]
    });

    const okRes = await Call(handler, {
      body: {
        downloadUrls: [zipUrl],
        plugins: [plugin, searchPlugin]
      }
    });
    expect(okRes.code).toBe(200);
    expect(mocks.upsertTeamInstalledPluginPolicy).toHaveBeenCalledTimes(2);

    mocks.upsertTeamInstalledPluginPolicy.mockClear();
    mocks.installPlugins.mockResolvedValueOnce({
      installed: [],
      failed: [{ url: zipUrl, reason: { en: 'Download failed', 'zh-CN': '下载失败' } }]
    });
    const failRes = await Call(handler, {
      headers: { cookie: 'NEXT_LOCALE=zh-CN' },
      body: {
        downloadUrls: [zipUrl],
        plugins: [plugin, searchPlugin]
      }
    });
    expect(failRes.code).toBe(500);
    expect(failRes.error).toBeInstanceOf(UserError);
    expect(mocks.upsertTeamInstalledPluginPolicy).not.toHaveBeenCalled();
  });

  it('rejects mismatched downloadUrls and plugins lengths when URLs are not .zip bundles', async () => {
    const res = await Call(handler, {
      body: {
        downloadUrls: ['https://marketplace.fastgpt.io/plugin/weather.pkg'],
        plugins: [plugin, { ...plugin, pluginId: 'search' }]
      }
    });

    // 测试态 mock NextAPI 会返回 { code: 500, error }；真实入口通过 inputSource: 'body' 映射为 HTTP 400。
    expect(getZodParseErrorInputSource(res.error)).toEqual({ inputSource: 'body' });
    expect(mocks.installPlugins).not.toHaveBeenCalled();
  });

  it('rejects requests exceeding 100 plugins or 100 downloadUrls', async () => {
    const tooManyPlugins = Array.from({ length: 101 }, (_, index) => ({
      ...plugin,
      pluginId: `tool-${index}`
    }));
    const zipUrl =
      'https://marketplace.fastgpt.io/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=tool-0';

    const resPlugins = await Call(handler, {
      body: {
        downloadUrls: [zipUrl],
        plugins: tooManyPlugins
      }
    });
    expect(getZodParseErrorInputSource(resPlugins.error)).toEqual({ inputSource: 'body' });

    const tooManyUrls = Array.from(
      { length: 101 },
      (_, index) =>
        `https://marketplace.fastgpt.io/api/tool/batchDownload/part-${index}.zip?toolIds=tool-${index}`
    );
    const resUrls = await Call(handler, {
      body: {
        downloadUrls: tooManyUrls,
        plugins: [plugin]
      }
    });
    expect(getZodParseErrorInputSource(resUrls.error)).toEqual({ inputSource: 'body' });
    expect(mocks.installPlugins).not.toHaveBeenCalled();
  });

  it('uses actual installed version/etag for readback and ledger on same-version republish', async () => {
    const zipUrl =
      'https://marketplace.fastgpt.io/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=weather';
    mocks.installPlugins.mockResolvedValueOnce({
      installed: [{ pluginId: 'weather', version: '1.0.1', etag: 'etag-republished' }],
      failed: []
    });

    const res = await Call(handler, {
      body: {
        downloadUrls: [zipUrl],
        plugins: [
          {
            ...plugin,
            version: '1.0.0',
            etag: 'etag-stale',
            marketplaceSource: 'official'
          }
        ]
      }
    });

    expect(res.code).toBe(200);
    expect(mocks.assertTeamPluginSourceReady).toHaveBeenCalledWith({
      teamId: 'team-1',
      tools: [{ pluginId: 'weather', version: '1.0.1' }]
    });
    expect(mocks.upsertTeamInstalledPluginPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: 'weather',
        version: '1.0.1',
        etag: 'etag-republished',
        packageSource: expect.objectContaining({
          downloadUrlHash: crypto.createHash('sha256').update(zipUrl).digest('hex')
        })
      })
    );
    expect(mocks.addAuditLogs).toHaveBeenCalledWith([
      {
        teamId: 'team-1',
        tmbId: 'tmb-1',
        event: AuditEventEnum.INSTALL_TEAM_PLUGIN,
        params: {
          pluginId: 'weather',
          version: '1.0.1'
        }
      }
    ]);
  });

  it('attributes downloadUrlHash to the exact chunk URL across multiple .zip bundles', async () => {
    const chunk1Url =
      'https://marketplace.fastgpt.io/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=weather';
    const chunk2Url =
      'https://marketplace.fastgpt.io/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=search';
    const searchPlugin = {
      pluginId: 'search',
      version: '2.0.0',
      etag: 'etag-search',
      permission: []
    };
    mocks.installPlugins.mockResolvedValueOnce({
      installed: [
        { pluginId: 'weather', version: '1.0.0', etag: 'etag-weather' },
        { pluginId: 'search', version: '2.0.0', etag: 'etag-search' }
      ],
      failed: []
    });

    const res = await Call(handler, {
      body: {
        downloadUrls: [chunk1Url, chunk2Url],
        plugins: [plugin, searchPlugin]
      }
    });

    expect(res.code).toBe(200);
    expect(mocks.upsertTeamInstalledPluginPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: 'weather',
        packageSource: expect.objectContaining({
          downloadUrlHash: crypto.createHash('sha256').update(chunk1Url).digest('hex')
        })
      })
    );
    expect(mocks.upsertTeamInstalledPluginPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: 'search',
        packageSource: expect.objectContaining({
          downloadUrlHash: crypto.createHash('sha256').update(chunk2Url).digest('hex')
        })
      })
    );
  });

  it('settles all local writes and reports partial failure with audit only for committed plugins', async () => {
    const zipUrl =
      'https://marketplace.fastgpt.io/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=a,b,c';
    const plugins = [
      { pluginId: 'a', version: '1.0.0', etag: 'etag-a', permission: [] },
      { pluginId: 'b', version: '1.0.0', etag: 'etag-b', permission: [] },
      { pluginId: 'c', version: '1.0.0', etag: 'etag-c', permission: [] }
    ];
    mocks.installPlugins.mockResolvedValueOnce({
      installed: [
        { pluginId: 'a', version: '1.0.0', etag: 'etag-a' },
        { pluginId: 'b', version: '1.0.0', etag: 'etag-b' },
        { pluginId: 'c', version: '1.0.0', etag: 'etag-c' }
      ],
      failed: []
    });
    mocks.upsertTeamInstalledPluginPolicy.mockImplementation(async ({ pluginId }) => {
      if (pluginId === 'b') {
        throw new Error('DB write failed on test_collection');
      }
    });

    const res = await Call(handler, {
      body: {
        downloadUrls: [zipUrl],
        plugins
      }
    });

    expect(res.code).toBe(200);
    expect(res.data).toEqual({
      installed: [
        { pluginId: 'a', version: '1.0.0', etag: 'etag-a' },
        { pluginId: 'c', version: '1.0.0', etag: 'etag-c' }
      ],
      failed: [
        {
          url: zipUrl,
          reason: {
            en: enApp.team_plugin_finalize_failed,
            'zh-CN': zhCNApp.team_plugin_finalize_failed,
            'zh-Hant': zhHantApp.team_plugin_finalize_failed,
            'ko-KR': koKRApp.team_plugin_finalize_failed,
            'tr-TR': trTRApp.team_plugin_finalize_failed,
            ar: arApp.team_plugin_finalize_failed
          }
        }
      ]
    });
    const returnedFailed = res.data.failed;
    expect(formatPluginInstallFailureReasons({ failed: returnedFailed, lang: 'en' })).toBe(
      enApp.team_plugin_finalize_failed
    );
    expect(formatPluginInstallFailureReasons({ failed: returnedFailed, lang: 'zh-CN' })).toBe(
      zhCNApp.team_plugin_finalize_failed
    );
    expect(formatPluginInstallFailureReasons({ failed: returnedFailed, lang: 'zh-Hant' })).toBe(
      zhHantApp.team_plugin_finalize_failed
    );
    expect(formatPluginInstallFailureReasons({ failed: returnedFailed, lang: 'ko-KR' })).toBe(
      koKRApp.team_plugin_finalize_failed
    );
    expect(formatPluginInstallFailureReasons({ failed: returnedFailed, lang: 'tr-TR' })).toBe(
      trTRApp.team_plugin_finalize_failed
    );
    expect(formatPluginInstallFailureReasons({ failed: returnedFailed, lang: 'ar' })).toBe(
      arApp.team_plugin_finalize_failed
    );
    expect(JSON.stringify(res.data)).not.toContain('test_collection');
    expect(mocks.upsertTeamInstalledPluginPolicy).toHaveBeenCalledTimes(3);
    expect(mocks.addAuditLogs).toHaveBeenCalledTimes(1);
    expect(mocks.addAuditLogs).toHaveBeenCalledWith([
      {
        teamId: 'team-1',
        tmbId: 'tmb-1',
        event: AuditEventEnum.INSTALL_TEAM_PLUGIN,
        params: { pluginId: 'a', version: '1.0.0' }
      },
      {
        teamId: 'team-1',
        tmbId: 'tmb-1',
        event: AuditEventEnum.INSTALL_TEAM_PLUGIN,
        params: { pluginId: 'c', version: '1.0.0' }
      }
    ]);
  });

  it('sanitizes unexpected local write errors on full failure and passes through explicit UserError', async () => {
    const zipUrl =
      'https://marketplace.fastgpt.io/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=weather';
    mocks.installPlugins.mockResolvedValueOnce({
      installed: [{ pluginId: 'weather', version: '1.0.0', etag: 'etag-weather' }],
      failed: []
    });
    mocks.upsertTeamInstalledPluginPolicy.mockRejectedValueOnce(
      new Error('DB write failed on test_collection')
    );

    const internalFailRes = await Call(handler, {
      headers: { cookie: 'NEXT_LOCALE=zh-CN' },
      body: {
        downloadUrls: [zipUrl],
        plugins: [{ ...plugin, marketplaceSource: 'client-snapshot' }]
      }
    });
    expect(internalFailRes.code).toBe(500);
    expect(internalFailRes.error).toBeInstanceOf(UserError);
    expect(internalFailRes.error?.displayMessage).toBe(zhCNApp.team_plugin_finalize_failed);
    expect(internalFailRes.error?.displayMessage).not.toContain('test_collection');
    expect(mocks.addAuditLogs).not.toHaveBeenCalled();

    mocks.installPlugins.mockResolvedValueOnce({
      installed: [{ pluginId: 'weather', version: '1.0.0', etag: 'etag-weather' }],
      failed: []
    });
    mocks.assertTeamPluginSourceReady.mockRejectedValueOnce('plugin.team_source_install_failed');
    const verifyFailRes = await Call(handler, {
      headers: { cookie: 'NEXT_LOCALE=ko-KR' },
      body: {
        downloadUrls: [zipUrl],
        plugins: [plugin]
      }
    });
    expect(verifyFailRes.code).toBe(500);
    expect(verifyFailRes.error).toBeInstanceOf(UserError);
    expect(verifyFailRes.error?.displayMessage).toBe(koKRApp.team_plugin_source_verify_failed);

    mocks.installPlugins.mockResolvedValueOnce({
      installed: [{ pluginId: 'weather', version: '1.0.0', etag: 'etag-weather' }],
      failed: []
    });
    mocks.upsertTeamInstalledPluginPolicy.mockRejectedValueOnce(
      new UserError('policy quota exceeded', '插件配额已满')
    );
    const userErrRes = await Call(handler, {
      headers: { cookie: 'NEXT_LOCALE=zh-CN' },
      body: {
        downloadUrls: [zipUrl],
        plugins: [plugin]
      }
    });
    expect(userErrRes.code).toBe(500);
    expect(userErrRes.error).toBeInstanceOf(UserError);
    expect(userErrRes.error?.displayMessage).toBe('插件配额已满');
  });

  it('does not write audit logs when all remote installs fail', async () => {
    const failedUrl = 'https://marketplace.fastgpt.io/plugin/weather.pkg';
    mocks.installPlugins.mockResolvedValueOnce({
      failed: [
        {
          url: failedUrl,
          reason: { en: 'Download failed', 'zh-CN': '下载失败' }
        }
      ]
    });

    const res = await Call(handler, {
      headers: { cookie: 'NEXT_LOCALE=zh-CN' },
      body: {
        downloadUrls: [failedUrl],
        plugins: [plugin]
      }
    });

    expect(res.code).toBe(500);
    expect(mocks.addAuditLogs).not.toHaveBeenCalled();
  });

  it('reports missing requested plugins when upstream returns installed list with empty failed array', async () => {
    const zipUrl =
      'https://marketplace.fastgpt.io/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=a,b';
    const plugins = [
      { pluginId: 'a', version: '1.0.0', etag: 'etag-a', permission: [] },
      { pluginId: 'b', version: '1.0.0', etag: 'etag-b', permission: [] }
    ];

    mocks.installPlugins.mockResolvedValueOnce({
      installed: [{ pluginId: 'a', version: '1.0.0', etag: 'etag-a' }],
      failed: []
    });

    const partialRes = await Call(handler, {
      body: {
        downloadUrls: [zipUrl],
        plugins
      }
    });

    expect(partialRes.code).toBe(200);
    expect(partialRes.data).toEqual({
      installed: [{ pluginId: 'a', version: '1.0.0', etag: 'etag-a' }],
      failed: [
        {
          url: zipUrl,
          reason: {
            en: enApp.team_plugin_source_verify_failed,
            'zh-CN': zhCNApp.team_plugin_source_verify_failed,
            'zh-Hant': zhHantApp.team_plugin_source_verify_failed,
            'ko-KR': koKRApp.team_plugin_source_verify_failed,
            'tr-TR': trTRApp.team_plugin_source_verify_failed,
            ar: arApp.team_plugin_source_verify_failed
          }
        }
      ]
    });
    expect(mocks.addAuditLogs).toHaveBeenCalledTimes(1);
    expect(mocks.addAuditLogs).toHaveBeenCalledWith([
      {
        teamId: 'team-1',
        tmbId: 'tmb-1',
        event: AuditEventEnum.INSTALL_TEAM_PLUGIN,
        params: { pluginId: 'a', version: '1.0.0' }
      }
    ]);

    mocks.addAuditLogs.mockReset();
    mocks.upsertTeamInstalledPluginPolicy.mockReset();
    mocks.installPlugins.mockResolvedValueOnce({
      installed: [],
      failed: []
    });

    const totalMissingRes = await Call(handler, {
      headers: { cookie: 'NEXT_LOCALE=zh-CN' },
      body: {
        downloadUrls: [zipUrl],
        plugins
      }
    });

    expect(totalMissingRes.code).toBe(500);
    expect(totalMissingRes.error).toBeInstanceOf(UserError);
    expect(totalMissingRes.error?.displayMessage).toBe(zhCNApp.team_plugin_source_verify_failed);
    expect(mocks.upsertTeamInstalledPluginPolicy).not.toHaveBeenCalled();
    expect(mocks.addAuditLogs).not.toHaveBeenCalled();
  });
});
