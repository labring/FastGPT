import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import {
  saveModerationConfig,
  getAdminModerationPluginList,
  getEnabledModerationRuntime,
  getModerationPolicy,
  deleteModerationPlugin
} from '../../../../core/plugin/moderation/service';
import * as remote from '../../../../thirdProvider/fastgptPlugin/moderation';
import * as lifecycle from '../../../../thirdProvider/fastgptPlugin/lifecycle';
import { encryptSecret } from '../../../../common/secret/aes256gcm';
import { ModerationSecretMaskedValue } from '@fastgpt/global/core/plugin/moderation/constants';
import {
  countSystemModerationPluginDocs,
  findOneSystemModerationPluginDoc,
  getSystemModerationPluginCollection,
  insertSystemModerationPluginDocs
} from '@test/utils/systemModerationPluginFixture';
import {
  countSystemInstanceConfigDocs,
  findOneSystemInstanceConfigDoc,
  seedSystemInstanceConfigDocs
} from '@test/utils/systemInstanceConfigFixture';

const detail = {
  pluginId: 'keyword-config-test',
  source: 'system',
  version: '1.0.0',
  type: 'moderation' as const,
  name: 'Keyword moderation',
  meta: { provider: 'keyword' },
  secretSchema: {
    type: 'object',
    properties: {
      customKeywords: { type: 'string' },
      enableDefaultDict: { type: 'boolean', default: true }
    }
  }
};

describe('moderation configuration save and reload', () => {
  beforeEach(() => {
    vi.spyOn(remote, 'checkModerationContent').mockResolvedValue({
      verdict: 'pass',
      provider: 'keyword',
      hits: [],
      keywords: []
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it('does not mark an untouched credential-free plugin as configured', async () => {
    vi.spyOn(remote, 'getModerationPluginDetail').mockResolvedValue(detail);
    vi.spyOn(remote, 'listModerationPlugins').mockResolvedValue([detail]);
    const list = await getAdminModerationPluginList();
    expect(list[0].hasConfiguredSecrets).toBe(false);
  });

  it('reads the same system configuration that was saved when legacy and explicit source records coexist', async () => {
    vi.spyOn(remote, 'getModerationPluginDetail').mockResolvedValue(detail);
    vi.spyOn(remote, 'listModerationPlugins').mockResolvedValue([detail]);
    await insertSystemModerationPluginDocs([
      { pluginId: detail.pluginId, secretsVal: { enablePolitics: true } },
      { pluginId: detail.pluginId, source: 'system', enabled: false }
    ]);
    const { item: saved } = await saveModerationConfig({
      pluginId: detail.pluginId,
      secretsVal: { enableDefaultDict: true }
    });
    expect(saved.hasConfiguredSecrets).toBe(true);
    const list = await getAdminModerationPluginList();
    expect(list[0].hasConfiguredSecrets).toBe(true);
    expect(list[0].secretsVal).toEqual(saved.secretsVal);
  });

  it('keeps newly saved configuration active when starting from an enabled legacy source-less record', async () => {
    vi.spyOn(remote, 'getModerationPluginDetail').mockResolvedValue(detail);
    vi.spyOn(remote, 'listModerationPlugins').mockResolvedValue([detail]);

    // 1. 仅存在一条已启用、缺少 source 的旧记录
    await insertSystemModerationPluginDocs({
      pluginId: detail.pluginId,
      enabled: true,
      version: '0.9.0',
      secretsVal: { customKeywords: 'legacy-old' },
      updateTime: new Date('2026-10-01T00:00:00.000Z')
    });

    // 管理员显式启用并保存新配置后，列表与后续仅切换启用状态都必须读取新配置
    const { item: saved } = await saveModerationConfig({
      pluginId: detail.pluginId,
      source: 'system',
      enabled: true,
      secretsVal: { customKeywords: 'updated-new' }
    });
    expect(saved.enabled).toBe(true);
    expect(saved.secretsVal).toEqual({ customKeywords: 'updated-new' });

    const listAfterSave = await getAdminModerationPluginList();
    expect(listAfterSave[0].enabled).toBe(true);
    expect(listAfterSave[0].secretsVal).toEqual(saved.secretsVal);
    expect(await countSystemModerationPluginDocs({ pluginId: detail.pluginId })).toBe(1);

    // 再次仅提交启用状态（不传 secretsVal / version）时，必须继续沿用最新配置而非旧配置
    const { item: toggled } = await saveModerationConfig({
      pluginId: detail.pluginId,
      enabled: true
    });
    expect(toggled.enabled).toBe(true);
    expect(toggled.secretsVal).toEqual(saved.secretsVal);
    expect(
      await findOneSystemModerationPluginDoc({ pluginId: detail.pluginId, enabled: true })
    ).toMatchObject({
      enabled: true,
      secretsVal: { customKeywords: 'updated-new' }
    });
  });

  it('does not allow disabled legacy source-less alias to shadow newer system config when coexisting', async () => {
    vi.spyOn(remote, 'getModerationPluginDetail').mockResolvedValue(detail);
    vi.spyOn(remote, 'listModerationPlugins').mockResolvedValue([detail]);

    await insertSystemModerationPluginDocs([
      {
        pluginId: detail.pluginId,
        source: null,
        enabled: true,
        secretsVal: { customKeywords: 'legacy-alias-old' },
        updateTime: new Date('2026-10-01T00:00:00.000Z')
      },
      {
        pluginId: detail.pluginId,
        source: 'system',
        enabled: false,
        secretsVal: { customKeywords: 'system-prev' },
        updateTime: new Date('2026-10-02T00:00:00.000Z')
      }
    ]);

    const { item: saved } = await saveModerationConfig({
      pluginId: detail.pluginId,
      source: 'system',
      enabled: true,
      secretsVal: { customKeywords: 'system-fresh' }
    });
    expect(saved.enabled).toBe(true);

    const list = await getAdminModerationPluginList();
    expect(list[0].enabled).toBe(true);
    expect(list[0].secretsVal).toEqual(saved.secretsVal);

    const { item: toggled } = await saveModerationConfig({
      pluginId: detail.pluginId,
      enabled: true
    });
    expect(toggled.enabled).toBe(true);
    expect(toggled.secretsVal).toEqual(saved.secretsVal);
  });

  it('updates the active enabled alias on plain modal edit (omitting enabled) and reflects changes in both list and runtime', async () => {
    const secretDetail = {
      ...detail,
      secretSchema: {
        type: 'object',
        properties: {
          customKeywords: { type: 'string' },
          apiKey: { type: 'string', isSecret: true }
        }
      }
    };
    vi.spyOn(remote, 'getModerationPluginDetail').mockResolvedValue(secretDetail);
    vi.spyOn(remote, 'listModerationPlugins').mockResolvedValue([secretDetail]);

    // 1. 较旧的显式 source='system' 记录处于启用态，较新的 source=null 别名处于停用态
    await insertSystemModerationPluginDocs([
      {
        pluginId: secretDetail.pluginId,
        source: 'system',
        enabled: true,
        version: '1.0.0',
        secretsVal: {
          customKeywords: 'old-keywords',
          apiKey: { secret: encryptSecret('active-secret') }
        },
        updateTime: new Date('2026-10-01T00:00:00.000Z')
      },
      {
        pluginId: secretDetail.pluginId,
        source: null,
        enabled: false,
        version: '1.0.0',
        secretsVal: {
          customKeywords: 'stale-disabled',
          apiKey: { secret: encryptSecret('stale-secret') }
        },
        updateTime: new Date('2026-10-02T00:00:00.000Z')
      }
    ]);

    const initialList = await getAdminModerationPluginList();
    expect(initialList[0]).toMatchObject({
      enabled: true,
      secretsVal: {
        customKeywords: 'old-keywords',
        apiKey: ModerationSecretMaskedValue
      }
    });

    // 2. 管理页编辑弹窗仅提交 pluginId 与 secretsVal（不传 source、version、enabled）
    const { item: saved, auditSnapshot } = await saveModerationConfig({
      pluginId: secretDetail.pluginId,
      secretsVal: {
        customKeywords: 'new-keywords',
        apiKey: ModerationSecretMaskedValue
      }
    });
    expect(remote.checkModerationContent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        secrets: {
          customKeywords: 'new-keywords',
          apiKey: 'active-secret'
        }
      })
    );
    expect(auditSnapshot.prevTargetEnabled).toBe(true);
    expect(saved.enabled).toBe(true);
    expect(saved.secretsVal).toEqual({
      customKeywords: 'new-keywords',
      apiKey: ModerationSecretMaskedValue
    });

    const listAfterEdit = await getAdminModerationPluginList();
    expect(listAfterEdit[0]).toMatchObject({
      enabled: true,
      secretsVal: {
        customKeywords: 'new-keywords',
        apiKey: ModerationSecretMaskedValue
      }
    });

    const runtime = await getEnabledModerationRuntime();
    expect(runtime).toMatchObject({
      pluginId: secretDetail.pluginId,
      source: 'system',
      secrets: {
        customKeywords: 'new-keywords',
        apiKey: 'active-secret'
      }
    });
  });

  it('updates the active source-less alias on plain modal edit when a newer explicit system alias is disabled', async () => {
    const secretDetail = {
      ...detail,
      secretSchema: {
        type: 'object',
        properties: {
          customKeywords: { type: 'string' },
          apiKey: { type: 'string', isSecret: true }
        }
      }
    };
    vi.spyOn(remote, 'getModerationPluginDetail').mockResolvedValue(secretDetail);
    vi.spyOn(remote, 'listModerationPlugins').mockResolvedValue([secretDetail]);

    await insertSystemModerationPluginDocs([
      {
        pluginId: secretDetail.pluginId,
        source: null,
        enabled: true,
        version: '1.0.0',
        secretsVal: {
          customKeywords: 'legacy-active-keywords',
          apiKey: { secret: encryptSecret('legacy-active-secret') }
        },
        updateTime: new Date('2026-10-01T00:00:00.000Z')
      },
      {
        pluginId: secretDetail.pluginId,
        source: 'system',
        enabled: false,
        version: '1.0.0',
        secretsVal: {
          customKeywords: 'newer-disabled-keywords',
          apiKey: { secret: encryptSecret('newer-disabled-secret') }
        },
        updateTime: new Date('2026-10-02T00:00:00.000Z')
      }
    ]);

    const { item: saved } = await saveModerationConfig({
      pluginId: secretDetail.pluginId,
      secretsVal: {
        customKeywords: 'legacy-updated-keywords',
        apiKey: ModerationSecretMaskedValue
      }
    });
    expect(remote.checkModerationContent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        secrets: {
          customKeywords: 'legacy-updated-keywords',
          apiKey: 'legacy-active-secret'
        }
      })
    );
    expect(saved.enabled).toBe(true);
    expect(saved.secretsVal).toEqual({
      customKeywords: 'legacy-updated-keywords',
      apiKey: ModerationSecretMaskedValue
    });

    const listAfterEdit = await getAdminModerationPluginList();
    expect(listAfterEdit[0]).toMatchObject({
      enabled: true,
      secretsVal: {
        customKeywords: 'legacy-updated-keywords',
        apiKey: ModerationSecretMaskedValue
      }
    });

    const runtime = await getEnabledModerationRuntime();
    expect(runtime).toMatchObject({
      pluginId: secretDetail.pluginId,
      source: 'system',
      secrets: {
        customKeywords: 'legacy-updated-keywords',
        apiKey: 'legacy-active-secret'
      }
    });
  });

  it('updates the newest record when editing coexisting aliases that are all disabled', async () => {
    vi.spyOn(remote, 'getModerationPluginDetail').mockResolvedValue(detail);
    vi.spyOn(remote, 'listModerationPlugins').mockResolvedValue([detail]);

    await insertSystemModerationPluginDocs([
      {
        pluginId: detail.pluginId,
        source: 'system',
        enabled: false,
        secretsVal: { customKeywords: 'older-disabled' },
        updateTime: new Date('2026-10-01T00:00:00.000Z')
      },
      {
        pluginId: detail.pluginId,
        source: null,
        enabled: false,
        secretsVal: { customKeywords: 'newer-disabled' },
        updateTime: new Date('2026-10-02T00:00:00.000Z')
      }
    ]);

    const { item: saved } = await saveModerationConfig({
      pluginId: detail.pluginId,
      enabled: false,
      secretsVal: { customKeywords: 'updated-latest-disabled' }
    });
    expect(saved.enabled).toBe(false);
    expect(saved.secretsVal).toEqual({ customKeywords: 'updated-latest-disabled' });
    const list = await getAdminModerationPluginList();
    expect(list[0].secretsVal).toEqual({ customKeywords: 'updated-latest-disabled' });
  });

  it.each([
    {
      label: 'explicit system active with newer source=null disabled alias',
      activeSource: 'system' as const,
      disabledSource: null
    },
    {
      label: 'legacy source=null active with newer explicit system disabled alias',
      activeSource: null,
      disabledSource: 'system' as const
    }
  ])(
    'keeps previously active plugin configuration when switching A -> B -> A via enable button ($label)',
    async ({ activeSource, disabledSource }) => {
      const pluginADetail = {
        pluginId: 'switch-plugin-a',
        source: 'system',
        version: '1.0.0',
        type: 'moderation' as const,
        etag: 'etag-switch-a',
        icon: 'icon-switch-a',
        isLatestVersion: true,
        name: { en: 'Plugin A', 'zh-CN': 'Plugin A' },
        description: { en: 'Plugin A desc', 'zh-CN': 'Plugin A desc' },
        meta: { provider: 'keyword' },
        secretSchema: {
          type: 'object',
          properties: {
            customKeywords: { type: 'string' },
            apiKey: { type: 'string', isSecret: true }
          }
        }
      };
      const pluginBDetail = {
        pluginId: 'switch-plugin-b',
        source: 'system',
        version: '1.0.0',
        type: 'moderation' as const,
        etag: 'etag-switch-b',
        icon: 'icon-switch-b',
        isLatestVersion: true,
        name: { en: 'Plugin B', 'zh-CN': 'Plugin B' },
        description: { en: 'Plugin B desc', 'zh-CN': 'Plugin B desc' },
        meta: { provider: 'keyword' },
        secretSchema: {
          type: 'object',
          properties: {
            customKeywords: { type: 'string' },
            enableDefaultDict: { type: 'boolean', default: true }
          }
        }
      };
      vi.spyOn(remote, 'getModerationPluginDetail').mockImplementation(async ({ pluginId }) =>
        pluginId === pluginBDetail.pluginId ? pluginBDetail : pluginADetail
      );
      vi.spyOn(remote, 'listModerationPlugins').mockResolvedValue([pluginADetail, pluginBDetail]);

      const olderTime = new Date('2026-10-01T00:00:00.000Z');
      const newerTime = new Date('2026-10-02T00:00:00.000Z');
      await insertSystemModerationPluginDocs([
        {
          pluginId: pluginADetail.pluginId,
          source: activeSource,
          enabled: true,
          version: '1.0.0',
          secretsVal: {
            customKeywords: 'alpha',
            apiKey: { secret: encryptSecret('alpha-secret') }
          },
          updateTime: olderTime
        },
        {
          pluginId: pluginADetail.pluginId,
          source: disabledSource,
          enabled: false,
          version: '1.0.0',
          secretsVal: {
            customKeywords: 'beta',
            apiKey: { secret: encryptSecret('beta-secret') }
          },
          updateTime: newerTime
        },
        {
          pluginId: pluginBDetail.pluginId,
          source: 'system',
          enabled: false,
          version: '1.0.0',
          secretsVal: {
            customKeywords: 'gamma'
          },
          updateTime: olderTime
        }
      ]);

      expect(await getEnabledModerationRuntime()).toMatchObject({
        pluginId: pluginADetail.pluginId,
        secrets: { customKeywords: 'alpha', apiKey: 'alpha-secret' }
      });

      // 1. 模拟管理页“启用”按钮：仅传 pluginId 与 enabled: true 切换至 B
      await saveModerationConfig({
        pluginId: pluginBDetail.pluginId,
        enabled: true
      });
      expect(await getEnabledModerationRuntime()).toMatchObject({
        pluginId: pluginBDetail.pluginId,
        secrets: { customKeywords: 'gamma' }
      });

      const listAfterSwitchToB = await getAdminModerationPluginList();
      expect(
        listAfterSwitchToB.find((item) => item.pluginId === pluginADetail.pluginId)
      ).toMatchObject({
        enabled: false,
        secretsVal: {
          customKeywords: 'alpha',
          apiKey: ModerationSecretMaskedValue
        }
      });
      const disabledAliasDoc = await findOneSystemModerationPluginDoc({
        pluginId: pluginADetail.pluginId,
        source: disabledSource
      });
      expect(disabledAliasDoc?.updateTime).toEqual(newerTime);

      // 2. 再次仅传 pluginId 与 enabled: true 切回 A，必须沿用 alpha 而非 beta
      const { item: reenabledA } = await saveModerationConfig({
        pluginId: pluginADetail.pluginId,
        enabled: true
      });
      expect(remote.checkModerationContent).toHaveBeenLastCalledWith(
        expect.objectContaining({
          pluginId: pluginADetail.pluginId,
          secrets: {
            customKeywords: 'alpha',
            apiKey: 'alpha-secret'
          }
        })
      );
      expect(reenabledA.enabled).toBe(true);
      expect(reenabledA.secretsVal).toEqual({
        customKeywords: 'alpha',
        apiKey: ModerationSecretMaskedValue
      });
      expect(await getEnabledModerationRuntime()).toMatchObject({
        pluginId: pluginADetail.pluginId,
        secrets: {
          customKeywords: 'alpha',
          apiKey: 'alpha-secret'
        }
      });
      const listAfterSwitchBackToA = await getAdminModerationPluginList();
      expect(
        listAfterSwitchBackToA.find((item) => item.pluginId === pluginADetail.pluginId)
      ).toMatchObject({
        enabled: true,
        secretsVal: {
          customKeywords: 'alpha',
          apiKey: ModerationSecretMaskedValue
        }
      });
    }
  );

  it.each(['block', 'suspected'] as const)(
    'accepts a working provider returning %s and probes before persistence',
    async (verdict) => {
      vi.spyOn(remote, 'getModerationPluginDetail').mockResolvedValue(detail);
      vi.mocked(remote.checkModerationContent).mockImplementation(async (params) => {
        expect(params).toMatchObject({
          pluginId: detail.pluginId,
          source: 'system',
          version: detail.version,
          secrets: { enableDefaultDict: false }
        });
        expect(params.input.content).toBeTruthy();
        expect(await countSystemModerationPluginDocs({ pluginId: detail.pluginId })).toBe(0);
        return { verdict, provider: 'keyword', hits: [], keywords: [] };
      });
      await expect(
        saveModerationConfig({
          pluginId: detail.pluginId,
          secretsVal: { enableDefaultDict: false }
        })
      ).resolves.toMatchObject({ item: { hasConfiguredSecrets: true } });
      expect(remote.checkModerationContent).toHaveBeenCalledOnce();
    }
  );

  it('probes with decrypted saved credentials when a masked credential is submitted', async () => {
    vi.spyOn(remote, 'getModerationPluginDetail').mockResolvedValue({
      ...detail,
      secretSchema: { type: 'object', properties: { apiKey: { type: 'string', isSecret: true } } }
    });
    await insertSystemModerationPluginDocs({
      pluginId: detail.pluginId,
      source: 'system',
      secretsVal: { apiKey: { secret: encryptSecret('test-credential') } }
    });
    await saveModerationConfig({
      pluginId: detail.pluginId,
      secretsVal: { apiKey: ModerationSecretMaskedValue }
    });
    expect(remote.checkModerationContent).toHaveBeenCalledWith(
      expect.objectContaining({ secrets: { apiKey: 'test-credential' } })
    );
  });

  it('does not save or enable configuration when the provider reports an error', async () => {
    vi.spyOn(remote, 'getModerationPluginDetail').mockResolvedValue(detail);
    await insertSystemModerationPluginDocs({
      pluginId: detail.pluginId,
      source: 'system',
      secretsVal: { enableDefaultDict: false },
      enabled: false
    });
    vi.mocked(remote.checkModerationContent).mockResolvedValue({
      verdict: 'error',
      provider: 'keyword',
      errorMessage: 'Invalid credentials',
      hits: [],
      keywords: []
    });
    await expect(
      saveModerationConfig({
        pluginId: detail.pluginId,
        secretsVal: { enableDefaultDict: true },
        enabled: true
      })
    ).rejects.toThrow('Invalid credentials');
    expect(await findOneSystemModerationPluginDoc({ pluginId: detail.pluginId })).toMatchObject({
      secretsVal: { enableDefaultDict: false },
      enabled: false
    });
  });

  it('rejects an error verdict even when the provider has no error message', async () => {
    vi.spyOn(remote, 'getModerationPluginDetail').mockResolvedValue(detail);
    vi.mocked(remote.checkModerationContent).mockResolvedValue({
      verdict: 'error',
      provider: 'keyword',
      hits: [],
      keywords: []
    });
    await expect(
      saveModerationConfig({ pluginId: detail.pluginId, secretsVal: {} })
    ).rejects.toThrow('内容审核插件配置检测失败');
    expect(await countSystemModerationPluginDocs({ pluginId: detail.pluginId })).toBe(0);
  });

  it('does not persist configuration when the runtime request fails', async () => {
    vi.spyOn(remote, 'getModerationPluginDetail').mockResolvedValue(detail);
    vi.mocked(remote.checkModerationContent).mockRejectedValue(new Error('Runtime unavailable'));
    await expect(
      saveModerationConfig({ pluginId: detail.pluginId, secretsVal: {} })
    ).rejects.toThrow('Runtime unavailable');
    expect(await countSystemModerationPluginDocs({ pluginId: detail.pluginId })).toBe(0);
  });

  it('preserves explicit false values after saving and reloading', async () => {
    vi.spyOn(remote, 'getModerationPluginDetail').mockResolvedValue(detail);
    vi.spyOn(remote, 'listModerationPlugins').mockResolvedValue([detail]);
    await saveModerationConfig({
      pluginId: detail.pluginId,
      secretsVal: { enableDefaultDict: false }
    });
    const list = await getAdminModerationPluginList();
    expect(list[0].hasConfiguredSecrets).toBe(true);
    expect(list[0].secretsVal?.enableDefaultDict).toBe(false);
  });

  it('remains configured after saving an empty optional configuration and reloading the list', async () => {
    vi.spyOn(remote, 'getModerationPluginDetail').mockResolvedValue(detail);
    vi.spyOn(remote, 'listModerationPlugins').mockResolvedValue([detail]);
    const { item: saved } = await saveModerationConfig({
      pluginId: detail.pluginId,
      secretsVal: { customKeywords: '' }
    });
    expect(saved.hasConfiguredSecrets).toBe(true);
    const list = await getAdminModerationPluginList();
    expect(list[0].hasConfiguredSecrets).toBe(true);
    expect(list[0].source).toBe('system');
  });

  it('enables plugin via instance configuration upsert without operator path conflicts', async () => {
    vi.spyOn(remote, 'getModerationPluginDetail').mockResolvedValue(detail);
    const { item: saved } = await saveModerationConfig({
      pluginId: detail.pluginId,
      secretsVal: { enableDefaultDict: true },
      enabled: true
    });
    expect(saved.enabled).toBe(true);
  });

  it('preserves the stored moderation policy and increments its revision when enabling a plugin', async () => {
    vi.spyOn(remote, 'getModerationPluginDetail').mockResolvedValue(detail);
    await seedSystemInstanceConfigDocs({
      domain: 'moderationPolicy',
      revision: 7,
      overrides: {
        enabled: true,
        hooks: {
          userInput: true,
          modelInput: true,
          finalOutput: false
        },
        strategy: {
          streamInterval: 25,
          suspectedRiskAction: 'blockAndLog',
          serviceExceptionAction: 'block'
        }
      }
    });

    await saveModerationConfig({
      pluginId: detail.pluginId,
      secretsVal: { enableDefaultDict: true },
      enabled: true
    });

    const policy = await getModerationPolicy();
    expect(policy).toMatchObject({
      enabled: true,
      activePluginId: detail.pluginId,
      hooks: {
        userInput: true,
        modelInput: true,
        finalOutput: false
      },
      strategy: {
        streamInterval: 25,
        suspectedRiskAction: 'blockAndLog',
        serviceExceptionAction: 'block'
      }
    });
    const record = await findOneSystemInstanceConfigDoc({ domain: 'moderationPolicy' });
    expect(record).toMatchObject({ revision: 8, overrides: { activePluginId: detail.pluginId } });
    expect(await countSystemInstanceConfigDocs({ domain: 'moderationPolicy' })).toBe(1);
  });

  it('auto-enables the first configured plugin, keeps subsequent configured plugins inactive, and auto-enables again after last plugin uninstall', async () => {
    const secondDetail = {
      ...detail,
      pluginId: 'second-moderation-plugin',
      name: 'Second Moderation'
    };
    vi.spyOn(remote, 'getModerationPluginDetail').mockImplementation(async ({ pluginId }) =>
      pluginId === secondDetail.pluginId ? secondDetail : detail
    );
    vi.spyOn(remote, 'listModerationPlugins').mockResolvedValue([detail, secondDetail]);
    vi.spyOn(lifecycle, 'disableSystemPlugin').mockResolvedValue(undefined);

    // 1. 首个插件配置完成时（未显式传 enabled）应自动启用并写入全局 activePluginId
    const firstResult = await saveModerationConfig({
      pluginId: detail.pluginId,
      secretsVal: { enableDefaultDict: true }
    });
    expect(firstResult.autoEnabled).toBe(true);
    expect(firstResult.item.enabled).toBe(true);
    expect(await getModerationPolicy()).toMatchObject({
      activePluginId: detail.pluginId
    });

    // 2. 已有生效插件时再配置第二个插件，不应自动抢占启用状态
    const secondResult = await saveModerationConfig({
      pluginId: secondDetail.pluginId,
      secretsVal: { enableDefaultDict: true }
    });
    expect(secondResult.autoEnabled).toBe(false);
    expect(secondResult.item.enabled).toBe(false);
    expect(await getModerationPolicy()).toMatchObject({
      activePluginId: detail.pluginId
    });

    // 3. 卸载全部插件后，再次配置首个新插件仍应自动启用
    await deleteModerationPlugin({ pluginId: secondDetail.pluginId, source: 'system' });
    await deleteModerationPlugin({ pluginId: detail.pluginId, source: 'system' });

    const reconfigured = await saveModerationConfig({
      pluginId: 'third-moderation-plugin',
      secretsVal: { enableDefaultDict: true }
    });
    expect(reconfigured.autoEnabled).toBe(true);
    expect(reconfigured.item.enabled).toBe(true);
    expect(await getModerationPolicy()).toMatchObject({
      activePluginId: 'third-moderation-plugin'
    });
  });

  it('preserves saved plugin version when toggling enablement without version or secrets, while allowing explicit version and secret updates', async () => {
    const v1Detail = {
      ...detail,
      pluginId: 'versioned-moderation',
      version: '1.0.0'
    };
    const v2Detail = {
      ...detail,
      pluginId: 'versioned-moderation',
      version: '2.0.0'
    };
    vi.spyOn(remote, 'getModerationPluginDetail').mockImplementation(async ({ version }) =>
      version === '1.0.0' ? v1Detail : v2Detail
    );

    await insertSystemModerationPluginDocs({
      pluginId: 'versioned-moderation',
      source: 'system',
      version: '1.0.0',
      enabled: false,
      secretsVal: { enableDefaultDict: true }
    });

    // 1. 仅切换启用状态（不传 version 和 secretsVal）时，必须保留已保存的 1.0.0 完成探测并写回
    const toggled = await saveModerationConfig({
      pluginId: 'versioned-moderation',
      enabled: true
    });
    expect(remote.getModerationPluginDetail).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pluginId: 'versioned-moderation',
        version: '1.0.0'
      })
    );
    expect(remote.checkModerationContent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pluginId: 'versioned-moderation',
        version: '1.0.0'
      })
    );
    expect(toggled.item.version).toBe('1.0.0');
    expect(
      await findOneSystemModerationPluginDoc({ pluginId: 'versioned-moderation' })
    ).toMatchObject({
      version: '1.0.0',
      enabled: true
    });

    // 2. 显式传 version 时仍允许切换到指定版本
    const upgraded = await saveModerationConfig({
      pluginId: 'versioned-moderation',
      version: '2.0.0',
      enabled: true
    });
    expect(remote.checkModerationContent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pluginId: 'versioned-moderation',
        version: '2.0.0'
      })
    );
    expect(upgraded.item.version).toBe('2.0.0');

    // 3. 重新回退为 1.0.0 后，更新 secretsVal（未指定 version）按最新版本 2.0.0 解析
    await getSystemModerationPluginCollection().updateOne(
      { pluginId: 'versioned-moderation' },
      { $set: { version: '1.0.0' } }
    );
    const updatedSecrets = await saveModerationConfig({
      pluginId: 'versioned-moderation',
      secretsVal: { enableDefaultDict: false }
    });
    expect(remote.getModerationPluginDetail).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pluginId: 'versioned-moderation',
        version: undefined
      })
    );
    expect(updatedSecrets.item.version).toBe('2.0.0');
  });
});
