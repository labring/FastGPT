import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import {
  countSystemInstanceConfigDocs,
  createSystemInstanceConfigContainerMock,
  findOneSystemInstanceConfigDoc,
  seedSystemInstanceConfigDocs,
  withSystemInstanceConfigRepoOverride
} from '@test/utils/systemInstanceConfigFixture';
import {
  findOneSystemModerationPluginDoc,
  insertSystemModerationPluginDocs,
  withSystemModerationPluginRepoOverride
} from '@test/utils/systemModerationPluginFixture';

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return createSystemInstanceConfigContainerMock(actual);
});

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { Types } from '@fastgpt/service/common/mongo';
import type {
  SystemInstanceConfigDomainDTO,
  SystemInstanceConfigRepository
} from '@fastgpt/dal/db/repos/systemInstanceConfig/repo.type';
import type { SystemModerationPluginRepository } from '@fastgpt/dal/db/repos/systemModerationPlugin/repo.type';
import { systemInstanceConfig } from '../../../../common/system/systemInstanceConfig/service';
import { encryptSecret } from '../../../../common/secret/aes256gcm';
import {
  deleteModerationPlugin,
  getAdminModerationPluginList,
  getEnabledModerationRuntime,
  getModerationPolicy,
  saveModerationConfig,
  updateModerationPolicy
} from '../../../../core/plugin/moderation/service';
import * as lifecycle from '../../../../thirdProvider/fastgptPlugin/lifecycle';
import * as remote from '../../../../thirdProvider/fastgptPlugin/moderation';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  DEFAULT_MODERATION_STREAM_INTERVAL,
  ModerationExceptionActionEnum,
  ModerationRiskActionEnum,
  ModerationSecretMaskedValue
} from '@fastgpt/global/core/plugin/moderation/constants';
import { DefaultSystemModerationPolicy } from '@fastgpt/global/core/plugin/moderation/type';

describe('moderation policy service', () => {
  beforeEach(() => {
    global.systemInstanceConfig = createDefaultInstanceConfig();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('getModerationPolicy', () => {
    it('reads defaults from the snapshot when no plugin is enabled', async () => {
      const findSpy = vi.fn<SystemInstanceConfigRepository['findByDomain']>();
      await withSystemInstanceConfigRepoOverride({
        method: 'findByDomain',
        override: async (params, original) => {
          findSpy(params);
          return original(params);
        },
        run: () =>
          withSystemModerationPluginRepoOverride({
            method: 'findEnabled',
            override: async () => null,
            run: async () => {
              expect(await getModerationPolicy()).toEqual(DefaultSystemModerationPolicy);
              expect(findSpy).not.toHaveBeenCalled();
            }
          })
      });
    });

    it('uses the latest snapshot and gives an enabled plugin priority', async () => {
      getTestInstanceConfig().moderationPolicy = {
        enabled: true,
        activePluginId: 'saved-plugin',
        hooks: { userInput: true, modelInput: true, finalOutput: false },
        strategy: {
          streamInterval: 40,
          suspectedRiskAction: ModerationRiskActionEnum.passAndLog,
          serviceExceptionAction: ModerationExceptionActionEnum.block
        }
      };
      let returnEnabled = true;
      await withSystemModerationPluginRepoOverride({
        method: 'findEnabled',
        override: async () =>
          returnEnabled
            ? {
                _id: '000000000000000000000021',
                pluginId: 'actual-plugin',
                source: 'system',
                enabled: true,
                deleted: false
              }
            : null,
        run: async () => {
          const policy = await getModerationPolicy();
          expect(policy).toMatchObject({
            enabled: true,
            activePluginId: 'actual-plugin',
            strategy: { streamInterval: 40 }
          });
          returnEnabled = false;
          expect((await getModerationPolicy()).activePluginId).toBe('saved-plugin');
          getTestInstanceConfig().moderationPolicy.enabled = false;
          expect((await getModerationPolicy()).enabled).toBe(false);
        }
      });
    });

    it.each([
      {
        label: 'unknown suspectedRiskAction',
        strategyOverrides: {
          suspectedRiskAction: 'future_risk_action',
          serviceExceptionAction: ModerationExceptionActionEnum.pass
        },
        expectedReadStrategy: {
          streamInterval: 40,
          suspectedRiskAction: UNKNOWN_ENUM_VALUE,
          serviceExceptionAction: ModerationExceptionActionEnum.pass
        },
        updateStrategyPayload: {
          streamInterval: 40,
          serviceExceptionAction: ModerationExceptionActionEnum.pass
        }
      },
      {
        label: 'unknown serviceExceptionAction',
        strategyOverrides: {
          suspectedRiskAction: ModerationRiskActionEnum.passAndLog,
          serviceExceptionAction: 'future_exception_action'
        },
        expectedReadStrategy: {
          streamInterval: 40,
          suspectedRiskAction: ModerationRiskActionEnum.passAndLog,
          serviceExceptionAction: UNKNOWN_ENUM_VALUE
        },
        updateStrategyPayload: {
          streamInterval: 40,
          suspectedRiskAction: ModerationRiskActionEnum.passAndLog
        }
      },
      {
        label: 'both unknown actions',
        strategyOverrides: {
          suspectedRiskAction: 'future_risk_action',
          serviceExceptionAction: 'future_exception_action'
        },
        expectedReadStrategy: {
          streamInterval: 40,
          suspectedRiskAction: UNKNOWN_ENUM_VALUE,
          serviceExceptionAction: UNKNOWN_ENUM_VALUE
        },
        updateStrategyPayload: {
          streamInterval: 40
        }
      }
    ])(
      'preserves untouched raw $label on disk when saving other fields while rejecting explicit unknown actions',
      async ({ strategyOverrides, expectedReadStrategy, updateStrategyPayload }) => {
        const persistedUnknownPolicy = {
          enabled: true,
          activePluginId: 'aliyun-moderation',
          hooks: { userInput: true, modelInput: false, finalOutput: true },
          strategy: {
            streamInterval: 40,
            ...strategyOverrides
          }
        };

        await seedSystemInstanceConfigDocs({
          domain: 'moderationPolicy',
          revision: 1,
          overrides: persistedUnknownPolicy
        });
        await systemInstanceConfig.refresh();

        const loadedPolicy = await getModerationPolicy();
        expect(loadedPolicy).toEqual({
          enabled: true,
          activePluginId: 'aliyun-moderation',
          hooks: { userInput: true, modelInput: false, finalOutput: true },
          strategy: expectedReadStrategy
        });

        // 显式写入原始未知值或读路径哨兵 'unknown' 均必须拒绝，且不能改写磁盘原值
        await expect(
          updateModerationPolicy(JSON.parse(JSON.stringify(persistedUnknownPolicy)))
        ).rejects.toThrow();
        await expect(
          updateModerationPolicy(
            JSON.parse(
              JSON.stringify({
                ...loadedPolicy,
                enabled: false
              })
            )
          )
        ).rejects.toThrow();

        // 仅关闭总开关并省略未编辑的未知动作：事务须保留磁盘上原有的未知动作字符串
        const { policy: savedPolicy, auditSnapshot } = await updateModerationPolicy({
          enabled: false,
          activePluginId: loadedPolicy.activePluginId,
          hooks: loadedPolicy.hooks,
          strategy: updateStrategyPayload
        });
        expect(auditSnapshot.prevPolicy).toEqual(loadedPolicy);
        expect(auditSnapshot.prevEnabledPluginId).toBe('aliyun-moderation');
        expect(savedPolicy).toEqual({
          enabled: false,
          activePluginId: 'aliyun-moderation',
          hooks: { userInput: true, modelInput: false, finalOutput: true },
          strategy: expectedReadStrategy
        });

        const rawAfterToggle = await findOneSystemInstanceConfigDoc({
          domain: 'moderationPolicy'
        });
        expect(rawAfterToggle?.overrides).toMatchObject({
          enabled: false,
          activePluginId: 'aliyun-moderation',
          hooks: { userInput: true, modelInput: false, finalOutput: true },
          strategy: {
            streamInterval: 40,
            ...strategyOverrides
          }
        });

        // 显式选择合法动作时，磁盘应更新为新选择的合法值
        await updateModerationPolicy({
          enabled: false,
          activePluginId: loadedPolicy.activePluginId,
          hooks: loadedPolicy.hooks,
          strategy: {
            streamInterval: 40,
            suspectedRiskAction: ModerationRiskActionEnum.passAndLog,
            serviceExceptionAction: ModerationExceptionActionEnum.block
          }
        });
        const rawAfterExplicitUpdate = await findOneSystemInstanceConfigDoc({
          domain: 'moderationPolicy'
        });
        expect(rawAfterExplicitUpdate?.overrides).toMatchObject({
          enabled: false,
          strategy: {
            streamInterval: 40,
            suspectedRiskAction: ModerationRiskActionEnum.passAndLog,
            serviceExceptionAction: ModerationExceptionActionEnum.block
          }
        });
      }
    );

    it('preserves raw persisted unknown actions on disk during plugin activation and last-plugin uninstall', async () => {
      const pluginDetail = {
        pluginId: 'keyword-unknown-action-test',
        source: 'system',
        version: '1.0.0',
        type: 'moderation' as const,
        etag: 'etag-1',
        icon: 'icon-1',
        isLatestVersion: true,
        name: { en: 'Keyword Moderation', 'zh-CN': 'Keyword Moderation' },
        description: { en: 'Keyword Moderation desc', 'zh-CN': 'Keyword Moderation desc' },
        meta: { provider: 'keyword' },
        secretSchema: {}
      };
      vi.spyOn(remote, 'getModerationPluginDetail').mockResolvedValue(pluginDetail);
      vi.spyOn(remote, 'listModerationPlugins').mockResolvedValue([pluginDetail]);
      vi.spyOn(remote, 'checkModerationContent').mockResolvedValue({
        verdict: 'pass',
        provider: 'keyword',
        hits: [],
        keywords: []
      });
      vi.spyOn(lifecycle, 'disableSystemPlugin').mockResolvedValue(undefined);

      await seedSystemInstanceConfigDocs({
        domain: 'moderationPolicy',
        revision: 1,
        overrides: {
          enabled: true,
          hooks: { userInput: true, modelInput: false, finalOutput: true },
          strategy: {
            streamInterval: 35,
            suspectedRiskAction: 'future_risk_action',
            serviceExceptionAction: 'future_exception_action'
          }
        }
      });

      await saveModerationConfig({
        pluginId: pluginDetail.pluginId,
        enabled: true
      });
      const rawAfterActivate = await findOneSystemInstanceConfigDoc({
        domain: 'moderationPolicy'
      });
      expect(rawAfterActivate?.overrides).toMatchObject({
        enabled: true,
        activePluginId: pluginDetail.pluginId,
        strategy: {
          streamInterval: 35,
          suspectedRiskAction: 'future_risk_action',
          serviceExceptionAction: 'future_exception_action'
        }
      });

      await deleteModerationPlugin({ pluginId: pluginDetail.pluginId, source: 'system' });
      const rawAfterUninstall = await findOneSystemInstanceConfigDoc({
        domain: 'moderationPolicy'
      });
      expect(rawAfterUninstall?.overrides).toMatchObject({
        enabled: false,
        hooks: { userInput: true, modelInput: false, finalOutput: true },
        strategy: {
          streamInterval: 35,
          suspectedRiskAction: 'future_risk_action',
          serviceExceptionAction: 'future_exception_action'
        }
      });
      expect(
        Object.hasOwn(
          (rawAfterUninstall?.overrides ?? {}) as Record<string, unknown>,
          'activePluginId'
        )
      ).toBe(false);
    });

    it('preserves untouched raw historical fields (invalid streamInterval, invalid hook, unknown actions, extra keys) across plugin activation, switch, and last-plugin uninstall', async () => {
      const pluginADetail = {
        pluginId: 'keyword-historical-a',
        source: 'system',
        version: '1.0.0',
        type: 'moderation' as const,
        etag: 'etag-historical-a',
        icon: 'icon-historical-a',
        isLatestVersion: true,
        name: { en: 'Keyword Historical A', 'zh-CN': 'Keyword Historical A' },
        description: { en: 'Desc A', 'zh-CN': 'Desc A' },
        meta: { provider: 'keyword' },
        secretSchema: {}
      };
      const pluginBDetail = {
        ...pluginADetail,
        pluginId: 'keyword-historical-b',
        etag: 'etag-historical-b',
        icon: 'icon-historical-b',
        name: { en: 'Keyword Historical B', 'zh-CN': 'Keyword Historical B' },
        description: { en: 'Desc B', 'zh-CN': 'Desc B' }
      };
      vi.spyOn(remote, 'getModerationPluginDetail').mockImplementation(async ({ pluginId }) =>
        pluginId === pluginBDetail.pluginId ? pluginBDetail : pluginADetail
      );
      vi.spyOn(remote, 'checkModerationContent').mockResolvedValue({
        verdict: 'pass',
        provider: 'keyword',
        hits: [],
        keywords: []
      });
      vi.spyOn(lifecycle, 'disableSystemPlugin').mockResolvedValue(undefined);

      const untouchedHooks = {
        userInput: true,
        modelInput: { invalid: true },
        finalOutput: false,
        futureHook: true
      };
      const untouchedStrategy = {
        streamInterval: 'invalid-interval',
        suspectedRiskAction: 'future_risk_action',
        serviceExceptionAction: 'future_exception_action',
        futureStrategyOption: 'keep'
      };

      await seedSystemInstanceConfigDocs({
        domain: 'moderationPolicy',
        revision: 1,
        overrides: {
          enabled: true,
          hooks: untouchedHooks,
          strategy: untouchedStrategy,
          legacyField: 'retained'
        }
      });

      // 1. 启用首个插件：仅写入 activePluginId 并递增 revision，不覆写无关持久化字段
      await saveModerationConfig({
        pluginId: pluginADetail.pluginId,
        enabled: true
      });
      const rawAfterEnable = await findOneSystemInstanceConfigDoc({
        domain: 'moderationPolicy'
      });
      expect(rawAfterEnable).toMatchObject({
        revision: 2,
        overrides: {
          enabled: true,
          activePluginId: pluginADetail.pluginId,
          hooks: untouchedHooks,
          strategy: untouchedStrategy,
          legacyField: 'retained'
        }
      });
      expect(await getModerationPolicy()).toEqual({
        enabled: true,
        activePluginId: pluginADetail.pluginId,
        hooks: { userInput: true, modelInput: true, finalOutput: false },
        strategy: {
          streamInterval: DEFAULT_MODERATION_STREAM_INTERVAL,
          suspectedRiskAction: UNKNOWN_ENUM_VALUE,
          serviceExceptionAction: UNKNOWN_ENUM_VALUE
        }
      });

      // 2. 切换启用到另一插件：同样只更新 activePluginId 并递增 revision
      await saveModerationConfig({
        pluginId: pluginBDetail.pluginId,
        enabled: true
      });
      const rawAfterSwitch = await findOneSystemInstanceConfigDoc({
        domain: 'moderationPolicy'
      });
      expect(rawAfterSwitch).toMatchObject({
        revision: 3,
        overrides: {
          enabled: true,
          activePluginId: pluginBDetail.pluginId,
          hooks: untouchedHooks,
          strategy: untouchedStrategy,
          legacyField: 'retained'
        }
      });

      // 3. 卸载最后一个插件：仅关闭 enabled 并清除 activePluginId，继续保留所有历史字段原值
      vi.spyOn(remote, 'listModerationPlugins').mockResolvedValue([pluginBDetail]);
      await deleteModerationPlugin({ pluginId: pluginBDetail.pluginId, source: 'system' });
      const rawAfterUninstall = await findOneSystemInstanceConfigDoc({
        domain: 'moderationPolicy'
      });
      expect(rawAfterUninstall).toMatchObject({
        revision: 4,
        overrides: {
          enabled: false,
          hooks: untouchedHooks,
          strategy: untouchedStrategy,
          legacyField: 'retained'
        }
      });
      expect(
        Object.hasOwn(
          (rawAfterUninstall?.overrides ?? {}) as Record<string, unknown>,
          'activePluginId'
        )
      ).toBe(false);
      expect(await getModerationPolicy()).toEqual({
        enabled: false,
        activePluginId: undefined,
        hooks: { userInput: true, modelInput: true, finalOutput: false },
        strategy: {
          streamInterval: DEFAULT_MODERATION_STREAM_INTERVAL,
          suspectedRiskAction: UNKNOWN_ENUM_VALUE,
          serviceExceptionAction: UNKNOWN_ENUM_VALUE
        }
      });

      // 4. 显式策略更新仍严格校验输入（拒绝非法 streamInterval）
      await expect(
        updateModerationPolicy(
          JSON.parse(
            JSON.stringify({
              enabled: false,
              hooks: { userInput: true, modelInput: true, finalOutput: false },
              strategy: { streamInterval: 'invalid-interval' }
            })
          )
        )
      ).rejects.toThrow();
    });

    it.each([
      {
        label: 'invalid strategy.streamInterval',
        corruptedOverrides: {
          enabled: true,
          activePluginId: 'aliyun-moderation',
          hooks: { userInput: true, modelInput: false, finalOutput: true },
          strategy: {
            streamInterval: 'invalid-interval',
            suspectedRiskAction: ModerationRiskActionEnum.passAndLog,
            serviceExceptionAction: ModerationExceptionActionEnum.block
          }
        },
        expectedPolicy: {
          enabled: true,
          activePluginId: 'aliyun-moderation',
          hooks: { userInput: true, modelInput: false, finalOutput: true },
          strategy: {
            streamInterval: DEFAULT_MODERATION_STREAM_INTERVAL,
            suspectedRiskAction: ModerationRiskActionEnum.passAndLog,
            serviceExceptionAction: ModerationExceptionActionEnum.block
          }
        }
      },
      {
        label: 'invalid hooks.modelInput',
        corruptedOverrides: {
          enabled: true,
          activePluginId: 'aliyun-moderation',
          hooks: { userInput: false, modelInput: { invalid: true }, finalOutput: false },
          strategy: {
            streamInterval: 45,
            suspectedRiskAction: ModerationRiskActionEnum.blockAndLog,
            serviceExceptionAction: ModerationExceptionActionEnum.pass
          }
        },
        expectedPolicy: {
          enabled: true,
          activePluginId: 'aliyun-moderation',
          hooks: { userInput: false, modelInput: true, finalOutput: false },
          strategy: {
            streamInterval: 45,
            suspectedRiskAction: ModerationRiskActionEnum.blockAndLog,
            serviceExceptionAction: ModerationExceptionActionEnum.pass
          }
        }
      }
    ])(
      'keeps enabled moderation and valid hooks when a single non-enum setting fails validation ($label)',
      async ({ corruptedOverrides, expectedPolicy }) => {
        await seedSystemInstanceConfigDocs({
          domain: 'moderationPolicy',
          revision: 1,
          overrides: corruptedOverrides
        });
        await systemInstanceConfig.refresh();

        expect(await getModerationPolicy()).toEqual(expectedPolicy);
      }
    );
  });

  describe('updateModerationPolicy', () => {
    const buildPolicyDoc = (): SystemInstanceConfigDomainDTO => ({
      _id: '000000000000000000000022',
      domain: 'moderationPolicy',
      schemaVersion: 1,
      revision: 1,
      overrides: {},
      explicitDefaultPaths: [],
      updatedAt: new Date()
    });

    it.each([undefined, ''])(
      'rejects enabling without an active plugin (%s) before any writes',
      async (activePluginId) => {
        const upsertSpy = vi
          .fn<SystemInstanceConfigRepository['upsertDomainOverrides']>()
          .mockResolvedValue(buildPolicyDoc());
        const enableSpy = vi
          .fn<SystemModerationPluginRepository['enableSingle']>()
          .mockResolvedValue(undefined);
        const disableSpy = vi
          .fn<SystemModerationPluginRepository['disableAll']>()
          .mockResolvedValue(0);

        await withSystemInstanceConfigRepoOverride({
          method: 'upsertDomainOverrides',
          override: async (params) => upsertSpy(params),
          run: () =>
            withSystemModerationPluginRepoOverride({
              method: 'enableSingle',
              override: async (params) => enableSpy(params),
              run: () =>
                withSystemModerationPluginRepoOverride({
                  method: 'disableAll',
                  override: async (params) => disableSpy(params),
                  run: () =>
                    expect(
                      updateModerationPolicy({
                        ...DefaultSystemModerationPolicy,
                        enabled: true,
                        activePluginId
                      })
                    ).rejects.toThrow('请选择一个审核插件后再保存')
                })
            })
        });

        expect(upsertSpy).not.toHaveBeenCalled();
        expect(enableSpy).not.toHaveBeenCalled();
        expect(disableSpy).not.toHaveBeenCalled();
      }
    );

    it('enables the active plugin when policy is enabled', async () => {
      const upsertSpy = vi
        .fn<SystemInstanceConfigRepository['upsertDomainOverrides']>()
        .mockResolvedValue(buildPolicyDoc());
      const enableSpy = vi
        .fn<SystemModerationPluginRepository['enableSingle']>()
        .mockResolvedValue(undefined);
      const disableSpy = vi
        .fn<SystemModerationPluginRepository['disableAll']>()
        .mockResolvedValue(0);

      const { policy: updated } = await withSystemInstanceConfigRepoOverride({
        method: 'upsertDomainOverrides',
        override: async (params) => upsertSpy(params),
        run: () =>
          withSystemModerationPluginRepoOverride({
            method: 'enableSingle',
            override: async (params) => enableSpy(params),
            run: () =>
              withSystemModerationPluginRepoOverride({
                method: 'disableAll',
                override: async (params) => disableSpy(params),
                run: () =>
                  updateModerationPolicy({
                    enabled: true,
                    activePluginId: 'aliyun-moderation',
                    hooks: { userInput: true, modelInput: false, finalOutput: true },
                    strategy: {
                      streamInterval: 60,
                      suspectedRiskAction: ModerationRiskActionEnum.blockAndLog,
                      serviceExceptionAction: ModerationExceptionActionEnum.pass
                    }
                  })
              })
          })
      });

      expect(enableSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ pluginId: 'aliyun-moderation' })
        })
      );
      expect(disableSpy).not.toHaveBeenCalled();
      expect(upsertSpy).toHaveBeenCalled();
      expect(updated.activePluginId).toBe('aliyun-moderation');
    });

    it('disables all plugins when policy is disabled', async () => {
      const enableSpy = vi
        .fn<SystemModerationPluginRepository['enableSingle']>()
        .mockResolvedValue(undefined);
      const disableSpy = vi
        .fn<SystemModerationPluginRepository['disableAll']>()
        .mockResolvedValue(1);

      const { policy: updated } = await withSystemInstanceConfigRepoOverride({
        method: 'upsertDomainOverrides',
        override: async () => buildPolicyDoc(),
        run: () =>
          withSystemModerationPluginRepoOverride({
            method: 'enableSingle',
            override: async (params) => enableSpy(params),
            run: () =>
              withSystemModerationPluginRepoOverride({
                method: 'disableAll',
                override: async (params) => disableSpy(params),
                run: () =>
                  updateModerationPolicy({
                    enabled: false,
                    activePluginId: 'aliyun-moderation',
                    hooks: { userInput: true, modelInput: false, finalOutput: true },
                    strategy: {
                      streamInterval: 50,
                      suspectedRiskAction: ModerationRiskActionEnum.blockAndLog,
                      serviceExceptionAction: ModerationExceptionActionEnum.pass
                    }
                  })
              })
          })
      });

      expect(enableSpy).not.toHaveBeenCalled();
      expect(disableSpy).toHaveBeenCalled();
      expect(updated.enabled).toBe(false);
    });

    it('persists one policy record and increments its revision on every update', async () => {
      const { policy: updated } = await updateModerationPolicy({
        ...DefaultSystemModerationPolicy,
        enabled: false
      });
      expect(updated.enabled).toBe(false);

      const first = await findOneSystemInstanceConfigDoc({ domain: 'moderationPolicy' });
      expect(first).toMatchObject({ revision: 1, overrides: { enabled: false } });

      await updateModerationPolicy({
        ...DefaultSystemModerationPolicy,
        hooks: { ...DefaultSystemModerationPolicy.hooks, finalOutput: false }
      });
      const second = await findOneSystemInstanceConfigDoc({ domain: 'moderationPolicy' });
      expect(second).toMatchObject({
        _id: first?._id,
        revision: 2,
        overrides: { hooks: { finalOutput: false } }
      });
      expect((await getModerationPolicy()).hooks.finalOutput).toBe(false);
      expect(await countSystemInstanceConfigDocs({ domain: 'moderationPolicy' })).toBe(1);
    });

    it('keeps the committed policy when snapshot refresh fails', async () => {
      vi.spyOn(systemInstanceConfig, 'refresh').mockRejectedValueOnce(new Error('refresh failed'));
      const policy = {
        ...DefaultSystemModerationPolicy,
        hooks: { ...DefaultSystemModerationPolicy.hooks, finalOutput: false }
      };

      await expect(updateModerationPolicy(policy)).resolves.toMatchObject({ policy });
      const record = await findOneSystemInstanceConfigDoc({ domain: 'moderationPolicy' });
      expect(record).toMatchObject({ revision: 1, overrides: { hooks: { finalOutput: false } } });
      expect((await getModerationPolicy()).hooks.finalOutput).toBe(true);
    });

    it('preserves existing team-source plugin and avoids duplicate enabled rows when saving policy', async () => {
      const { injectRepo } = await import('@fastgpt/dal/db/container');
      const { SystemModerationPluginRepoToken } =
        await import('@fastgpt/dal/db/repos/systemModerationPlugin/repo');
      const moderationRepo = injectRepo(SystemModerationPluginRepoToken);
      const teamRecord = await moderationRepo.upsertConfig({
        data: {
          pluginId: 'team-moderation',
          source: 'team-custom',
          version: '1.5.0',
          enabled: true,
          secretsVal: { token: 'encrypted-team-token' }
        }
      });

      await updateModerationPolicy({
        ...DefaultSystemModerationPolicy,
        enabled: true,
        activePluginId: 'team-moderation'
      });

      const allPlugins = await moderationRepo.listAll();
      expect(allPlugins.filter((item) => item.pluginId === 'team-moderation')).toHaveLength(1);
      expect(allPlugins.filter((item) => item.enabled)).toHaveLength(1);
      expect(await moderationRepo.findEnabled()).toMatchObject({
        _id: teamRecord._id,
        pluginId: 'team-moderation',
        source: 'team-custom',
        version: '1.5.0',
        secretsVal: { token: 'encrypted-team-token' }
      });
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
      'preserves canonical alias across global moderation policy off -> on and plugin switch ($label)',
      async ({ activeSource, disabledSource }) => {
        const pluginADetail = {
          pluginId: 'policy-plugin-a',
          source: 'system',
          version: '1.0.0',
          type: 'moderation' as const,
          etag: 'etag-policy-a',
          icon: 'icon-policy-a',
          isLatestVersion: true,
          name: { en: 'Policy Plugin A', 'zh-CN': 'Policy Plugin A' },
          description: { en: 'Policy Plugin A desc', 'zh-CN': 'Policy Plugin A desc' },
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
          ...pluginADetail,
          pluginId: 'policy-plugin-b',
          etag: 'etag-policy-b',
          icon: 'icon-policy-b',
          name: { en: 'Policy Plugin B', 'zh-CN': 'Policy Plugin B' },
          description: { en: 'Policy Plugin B desc', 'zh-CN': 'Policy Plugin B desc' }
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
              customKeywords: 'gamma',
              apiKey: { secret: encryptSecret('gamma-secret') }
            },
            updateTime: olderTime
          }
        ]);

        // 1. 关闭全局审核策略再重新开启，仍须恢复 alpha 而非 beta
        await updateModerationPolicy({
          ...DefaultSystemModerationPolicy,
          enabled: false,
          activePluginId: pluginADetail.pluginId
        });
        expect(await getEnabledModerationRuntime()).toBeUndefined();
        expect(
          (await getAdminModerationPluginList()).find(
            (item) => item.pluginId === pluginADetail.pluginId
          )
        ).toMatchObject({
          enabled: false,
          secretsVal: {
            customKeywords: 'alpha',
            apiKey: ModerationSecretMaskedValue
          }
        });
        expect(
          (
            await findOneSystemModerationPluginDoc({
              pluginId: pluginADetail.pluginId,
              source: disabledSource
            })
          )?.updateTime
        ).toEqual(newerTime);

        await updateModerationPolicy({
          ...DefaultSystemModerationPolicy,
          enabled: true,
          activePluginId: pluginADetail.pluginId
        });
        expect(await getEnabledModerationRuntime()).toMatchObject({
          pluginId: pluginADetail.pluginId,
          secrets: {
            customKeywords: 'alpha',
            apiKey: 'alpha-secret'
          }
        });

        // 2. 通过策略将生效插件切到 B 再切回 A，仍须保留 alpha
        await updateModerationPolicy({
          ...DefaultSystemModerationPolicy,
          enabled: true,
          activePluginId: pluginBDetail.pluginId
        });
        expect(await getEnabledModerationRuntime()).toMatchObject({
          pluginId: pluginBDetail.pluginId,
          secrets: {
            customKeywords: 'gamma',
            apiKey: 'gamma-secret'
          }
        });

        await updateModerationPolicy({
          ...DefaultSystemModerationPolicy,
          enabled: true,
          activePluginId: pluginADetail.pluginId
        });
        expect(await getEnabledModerationRuntime()).toMatchObject({
          pluginId: pluginADetail.pluginId,
          secrets: {
            customKeywords: 'alpha',
            apiKey: 'alpha-secret'
          }
        });
      }
    );

    it.each([
      {
        label: 'system row newer active and team row older enabled with larger _id',
        activeSource: 'system' as const,
        secondarySource: 'team-custom' as const
      },
      {
        label: 'team row newer active and system row older enabled with larger _id',
        activeSource: 'team-custom' as const,
        secondarySource: 'system' as const
      }
    ])(
      'preserves active source and credentials across global policy off -> on when multiple sources were enabled ($label)',
      async ({ activeSource, secondarySource }) => {
        const pluginId = `multi-source-policy-${activeSource}`;
        const baseDetail = {
          pluginId,
          source: activeSource,
          version: '1.0.0',
          type: 'moderation' as const,
          etag: `etag-${pluginId}`,
          icon: `icon-${pluginId}`,
          isLatestVersion: true,
          name: { en: 'Multi Source Plugin', 'zh-CN': 'Multi Source Plugin' },
          description: { en: 'Desc', 'zh-CN': 'Desc' },
          meta: { provider: 'keyword' },
          secretSchema: {
            type: 'object',
            properties: {
              customKeywords: { type: 'string' },
              apiKey: { type: 'string', isSecret: true }
            }
          }
        };
        vi.spyOn(remote, 'getModerationPluginDetail').mockImplementation(async (params) => ({
          ...baseDetail,
          source: params.source ?? activeSource
        }));

        const olderTime = new Date('2026-10-01T00:00:00.000Z');
        const newerTime = new Date('2026-10-02T00:00:00.000Z');
        const activeId = new Types.ObjectId('000000000000000000000801');
        const secondaryId = new Types.ObjectId('0000000000000000000008ff');

        await insertSystemModerationPluginDocs([
          {
            _id: activeId,
            pluginId,
            source: activeSource,
            enabled: true,
            version: '1.0.0',
            secretsVal: {
              customKeywords: 'alpha',
              apiKey: { secret: encryptSecret('alpha-secret') }
            },
            updateTime: newerTime
          },
          {
            _id: secondaryId,
            pluginId,
            source: secondarySource,
            enabled: true,
            version: '1.0.0',
            secretsVal: {
              customKeywords: 'beta',
              apiKey: { secret: encryptSecret('beta-secret') }
            },
            updateTime: olderTime
          }
        ]);

        expect(await getEnabledModerationRuntime()).toMatchObject({
          pluginId,
          source: activeSource,
          secrets: {
            customKeywords: 'alpha',
            apiKey: 'alpha-secret'
          }
        });

        await updateModerationPolicy({
          ...DefaultSystemModerationPolicy,
          enabled: false,
          activePluginId: pluginId
        });
        expect(await getEnabledModerationRuntime()).toBeUndefined();

        const secondaryAfterDisable = await findOneSystemModerationPluginDoc({
          _id: secondaryId.toHexString()
        });
        const activeAfterDisable = await findOneSystemModerationPluginDoc({
          _id: activeId.toHexString()
        });
        expect(secondaryAfterDisable?.enabled).toBe(false);
        expect(secondaryAfterDisable?.updateTime).toEqual(olderTime);
        expect(activeAfterDisable?.enabled).toBe(false);
        expect((activeAfterDisable?.updateTime?.getTime() ?? 0) > olderTime.getTime()).toBe(true);

        await updateModerationPolicy({
          ...DefaultSystemModerationPolicy,
          enabled: true,
          activePluginId: pluginId
        });
        expect(await getEnabledModerationRuntime()).toMatchObject({
          pluginId,
          source: activeSource,
          secrets: {
            customKeywords: 'alpha',
            apiKey: 'alpha-secret'
          }
        });
      }
    );
  });
});
