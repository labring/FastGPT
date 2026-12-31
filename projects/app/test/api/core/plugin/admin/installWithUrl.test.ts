import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  install: vi.fn(),
  restore: vi.fn(),
  auditInstalled: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({ NextAPI: <T>(handler: T) => handler }));
vi.mock('@fastgpt/service/support/permission/user/auth', () => ({ authSystemAdmin: mocks.auth }));
vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin', () => ({
  pluginClient: { installPlugins: mocks.install }
}));
vi.mock('@fastgpt/service/core/plugin/restoreLocalConfigs', () => ({
  restoreLocalPluginConfigs: mocks.restore
}));
vi.mock('@fastgpt/service/core/plugin/moderation/audit', () => ({
  recordInstalledModerationPluginsAudit: mocks.auditInstalled
}));

import handler from '@/pages/api/core/plugin/admin/installWithUrl';
import { UserError } from '@fastgpt/global/common/error/utils';

describe('URL installation local restoration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({ teamId: 'team-1', tmbId: 'tmb-1' });
    mocks.restore.mockResolvedValue(undefined);
    mocks.auditInstalled.mockResolvedValue(undefined);
  });

  it('restores only successful identities on partial success and records moderation install audit', async () => {
    const result = {
      installed: [{ pluginId: 'keyword', version: '1', etag: 'abc' }],
      failed: [{ url: 'bad', reason: { en: 'failed' } }]
    };
    mocks.install.mockResolvedValueOnce(result);
    const ctx = createNextHttpContext({
      method: 'POST',
      body: { downloadUrls: ['https://example.test/a.pkg'] }
    });
    expect(await handler(ctx.req, ctx.res)).toEqual(result);
    expect(mocks.restore).toHaveBeenCalledWith({ pluginIds: ['keyword'] });
    expect(mocks.auditInstalled).toHaveBeenCalledWith({
      operator: { teamId: 'team-1', tmbId: 'tmb-1' },
      pluginIds: ['keyword'],
      lang: 'en'
    });
  });

  it('throws UserError when all plugins fail with empty installed list', async () => {
    mocks.install.mockResolvedValueOnce({
      installed: [],
      failed: [
        {
          url: 'https://example.test/a.pkg',
          reason: { en: 'Download failed: timeout', 'zh-CN': '下载失败: 超时' }
        }
      ]
    });

    const ctx = createNextHttpContext({
      method: 'POST',
      body: { downloadUrls: ['https://example.test/a.pkg'] },
      headers: { cookie: 'NEXT_LOCALE=zh-CN' }
    });
    const err = await (async () => {
      try {
        await handler(ctx.req, ctx.res);
      } catch (e) {
        return e;
      }
    })();

    expect(err).toBeInstanceOf(UserError);
    expect(err instanceof UserError ? err.message : '').toBe('下载失败: 超时');
    expect(mocks.restore).not.toHaveBeenCalled();
    expect(mocks.auditInstalled).not.toHaveBeenCalled();
  });

  it('throws UserError when legacy server returns no installed list and every URL failed', async () => {
    mocks.install.mockResolvedValueOnce({
      failed: [{ url: 'https://example.test/a.pkg', reason: { en: 'Invalid pkg' } }]
    });

    const ctx = createNextHttpContext({
      method: 'POST',
      body: { downloadUrls: ['https://example.test/a.pkg'] }
    });
    const err = await (async () => {
      try {
        await handler(ctx.req, ctx.res);
      } catch (e) {
        return e;
      }
    })();

    expect(err).toBeInstanceOf(UserError);
    expect(err instanceof UserError ? err.message : '').toBe('Invalid pkg');
    expect(mocks.restore).not.toHaveBeenCalled();
    expect(mocks.auditInstalled).not.toHaveBeenCalled();
  });

  it('does not restore anything after a remote failure', async () => {
    mocks.install.mockRejectedValueOnce(new Error('remote failed'));
    const ctx = createNextHttpContext({
      method: 'POST',
      body: { downloadUrls: ['https://example.test/a.pkg'] }
    });
    await expect(handler(ctx.req, ctx.res)).rejects.toThrow('remote failed');
    expect(mocks.restore).not.toHaveBeenCalled();
    expect(mocks.auditInstalled).not.toHaveBeenCalled();
  });

  it('restores only installed identities when installing multiple plugins from a .zip bundle URL', async () => {
    const zipUrl =
      'https://marketplace.example.test/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=weather,search';
    const result = {
      installed: [{ pluginId: 'weather', version: '1.0.0', etag: 'etag-1' }],
      failed: [{ url: zipUrl, reason: { en: 'Checksum mismatch' } }]
    };
    mocks.install.mockResolvedValueOnce(result);

    const ctx = createNextHttpContext({
      method: 'POST',
      body: { downloadUrls: [zipUrl] }
    });
    expect(await handler(ctx.req, ctx.res)).toEqual(result);
    expect(mocks.restore).toHaveBeenCalledWith({ pluginIds: ['weather'] });
    expect(mocks.auditInstalled).toHaveBeenCalledWith({
      operator: { teamId: 'team-1', tmbId: 'tmb-1' },
      pluginIds: ['weather'],
      lang: 'en'
    });
  });
});
