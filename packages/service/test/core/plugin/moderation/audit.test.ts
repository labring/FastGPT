vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { AdminAuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import {
  ModerationExceptionActionEnum,
  ModerationRiskActionEnum
} from '@fastgpt/global/core/plugin/moderation/constants';
import { DefaultSystemModerationPolicy } from '@fastgpt/global/core/plugin/moderation/type';
import {
  clearTeamAuditCollection,
  countTeamAuditDocs,
  findTeamAuditDocs,
  withTeamAuditRepoOverride
} from '@test/utils/teamAuditFixture';

import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import { bridgeDbSessionToClientSession } from '@fastgpt/service/common/mongo/sessionRun';
import {
  clearSystemInstanceConfigCollection,
  countSystemInstanceConfigDocs,
  findOneSystemInstanceConfigDoc,
  seedSystemInstanceConfigDocs,
  withSystemInstanceConfigRepoOverride
} from '@test/utils/systemInstanceConfigFixture';
import {
  clearSystemModerationPluginCollection,
  findOneSystemModerationPluginDoc,
  findSystemModerationPluginDocs,
  insertSystemModerationPluginDocs,
  withSystemModerationPluginRepoOverride
} from '@test/utils/systemModerationPluginFixture';

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  const { createTeamAuditContainerMock } = await import('@test/utils/teamAuditFixture');
  const { createSystemInstanceConfigContainerMock } =
    await import('@test/utils/systemInstanceConfigFixture');
  return createSystemInstanceConfigContainerMock(createTeamAuditContainerMock(actual));
});
import * as remoteModeration from '@fastgpt/service/thirdProvider/fastgptPlugin/moderation';
import * as lifecycle from '@fastgpt/service/thirdProvider/fastgptPlugin/lifecycle';
import * as moderationService from '@fastgpt/service/core/plugin/moderation/service';
import {
  hasModerationPolicyConfigChanged,
  recordInstalledModerationPluginsAudit,
  recordModerationConfigAudit,
  recordModerationPolicyAudit,
  recordModerationRestoreAudit,
  recordModerationUninstallAudit,
  resolveModerationPluginName
} from '@fastgpt/service/core/plugin/moderation/audit';

const operator = {
  teamId: '68ad85a7463006c963799a01',
  tmbId: '68ad85a7463006c963799a02'
};

describe('moderation admin audit helpers', () => {
  beforeEach(async () => {
    await Promise.all([
      clearTeamAuditCollection(),
      clearSystemModerationPluginCollection(),
      clearSystemInstanceConfigCollection({ domain: 'moderationPolicy' })
    ]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('resolveModerationPluginName', () => {
    it('resolves localized name from active plugin detail', async () => {
      vi.spyOn(remoteModeration, 'getModerationPluginDetail').mockResolvedValueOnce({
        pluginId: 'baidu-moderation',
        source: 'system',
        version: '1.0.0',
        type: 'moderation',
        name: { 'zh-CN': '百度内容审核', en: 'Baidu Moderation' },
        meta: { provider: 'baidu' },
        secretSchema: {}
      });

      await expect(
        resolveModerationPluginName({ pluginId: 'baidu-moderation', lang: 'zh-CN' })
      ).resolves.toBe('百度内容审核');
    });

    it('falls back to retained detail when active detail fails', async () => {
      vi.spyOn(remoteModeration, 'getModerationPluginDetail').mockRejectedValueOnce(
        new Error('disabled')
      );
      vi.spyOn(lifecycle, 'getRetainedModerationDetail').mockResolvedValueOnce({
        pluginId: 'keyword-moderation',
        source: 'system',
        version: '1.0.0',
        type: 'moderation',
        name: '敏感词审核',
        meta: { provider: 'keyword' },
        secretSchema: {}
      });

      await expect(
        resolveModerationPluginName({ pluginId: 'keyword-moderation', lang: 'zh-CN' })
      ).resolves.toBe('敏感词审核');
    });

    it('falls back to pluginId when both active and retained details are unavailable or blank', async () => {
      vi.spyOn(remoteModeration, 'getModerationPluginDetail').mockRejectedValueOnce(
        new Error('missing')
      );
      vi.spyOn(lifecycle, 'getRetainedModerationDetail').mockRejectedValueOnce(new Error('pruned'));

      await expect(resolveModerationPluginName({ pluginId: 'pruned-plugin' })).resolves.toBe(
        'pruned-plugin'
      );

      vi.spyOn(remoteModeration, 'getModerationPluginDetail').mockResolvedValueOnce({
        pluginId: 'blank-name-plugin',
        source: 'system',
        version: '1.0.0',
        type: 'moderation',
        name: '   ',
        meta: { provider: 'custom' },
        secretSchema: {}
      });
      await expect(resolveModerationPluginName({ pluginId: 'blank-name-plugin' })).resolves.toBe(
        'blank-name-plugin'
      );
    });
  });

  describe('hasModerationPolicyConfigChanged', () => {
    it('ignores enabled and activePluginId changes when hooks and strategy match', () => {
      expect(
        hasModerationPolicyConfigChanged({
          prevPolicy: DefaultSystemModerationPolicy,
          nextPolicy: {
            ...DefaultSystemModerationPolicy,
            enabled: true,
            activePluginId: 'baidu-moderation'
          }
        })
      ).toBe(false);
    });

    it('detects changes in hooks or strategy fields', () => {
      expect(
        hasModerationPolicyConfigChanged({
          prevPolicy: DefaultSystemModerationPolicy,
          nextPolicy: {
            ...DefaultSystemModerationPolicy,
            hooks: {
              ...DefaultSystemModerationPolicy.hooks,
              modelInput: !DefaultSystemModerationPolicy.hooks.modelInput
            }
          }
        })
      ).toBe(true);

      expect(
        hasModerationPolicyConfigChanged({
          prevPolicy: DefaultSystemModerationPolicy,
          nextPolicy: {
            ...DefaultSystemModerationPolicy,
            strategy: {
              ...DefaultSystemModerationPolicy.strategy,
              streamInterval: DefaultSystemModerationPolicy.strategy.streamInterval + 50,
              suspectedRiskAction: ModerationRiskActionEnum.passAndLog,
              serviceExceptionAction: ModerationExceptionActionEnum.block
            }
          }
        })
      ).toBe(true);
    });
  });

  describe('recordModerationPolicyAudit', () => {
    it('skips writes when operator lacks teamId or tmbId', async () => {
      await recordModerationPolicyAudit({
        operator: undefined,
        snapshot: { prevPolicy: DefaultSystemModerationPolicy },
        nextPolicy: DefaultSystemModerationPolicy
      });
      expect(await countTeamAuditDocs({})).toBe(0);
    });

    it('logs only plugin enablement when turning moderation on without changing hooks or strategy', async () => {
      vi.spyOn(remoteModeration, 'getModerationPluginDetail').mockResolvedValueOnce({
        pluginId: 'baidu-moderation',
        source: 'system',
        version: '1.0.0',
        type: 'moderation',
        name: '百度内容审核',
        meta: { provider: 'baidu' },
        secretSchema: {}
      });

      const { policy: nextPolicy, auditSnapshot: snapshot } =
        await moderationService.updateModerationPolicy({
          ...DefaultSystemModerationPolicy,
          enabled: true,
          activePluginId: 'baidu-moderation'
        });
      await recordModerationPolicyAudit({ operator, snapshot, nextPolicy });

      const logs = await findTeamAuditDocs({}, { sort: { _id: 1 } });
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        event: AdminAuditEventEnum.ADMIN_ENABLE_MODERATION_PLUGIN,
        metadata: { pluginName: '百度内容审核' }
      });
    });

    it('logs old plugin disable, new plugin enable, and policy update when switching plugin and editing strategy', async () => {
      await insertSystemModerationPluginDocs({
        pluginId: 'baidu-moderation',
        source: 'system',
        enabled: true
      });
      await seedSystemInstanceConfigDocs({
        domain: 'moderationPolicy',
        overrides: {
          ...DefaultSystemModerationPolicy,
          enabled: true,
          activePluginId: 'baidu-moderation'
        }
      });

      vi.spyOn(remoteModeration, 'getModerationPluginDetail').mockImplementation(
        async ({ pluginId }) => ({
          pluginId,
          source: 'system',
          version: '1.0.0',
          type: 'moderation',
          name: pluginId === 'baidu-moderation' ? '百度内容审核' : '阿里云内容安全',
          meta: { provider: 'test' },
          secretSchema: {}
        })
      );

      const { policy: nextPolicy, auditSnapshot: snapshot } =
        await moderationService.updateModerationPolicy({
          enabled: true,
          activePluginId: 'aliyun-moderation',
          hooks: {
            ...DefaultSystemModerationPolicy.hooks,
            modelInput: !DefaultSystemModerationPolicy.hooks.modelInput
          },
          strategy: DefaultSystemModerationPolicy.strategy
        });
      await recordModerationPolicyAudit({ operator, snapshot, nextPolicy });

      const logs = await findTeamAuditDocs({}, { sort: { _id: 1 } });
      expect(logs.map((item) => ({ event: item.event, metadata: item.metadata }))).toEqual([
        {
          event: AdminAuditEventEnum.ADMIN_DISABLE_MODERATION_PLUGIN,
          metadata: { pluginName: '百度内容审核' }
        },
        {
          event: AdminAuditEventEnum.ADMIN_ENABLE_MODERATION_PLUGIN,
          metadata: { pluginName: '阿里云内容安全' }
        },
        {
          event: AdminAuditEventEnum.ADMIN_UPDATE_MODERATION_POLICY,
          metadata: undefined
        }
      ]);
    });

    it('logs plugin disablement when global moderation is turned off', async () => {
      await insertSystemModerationPluginDocs({
        pluginId: 'baidu-moderation',
        source: 'system',
        enabled: true
      });
      vi.spyOn(remoteModeration, 'getModerationPluginDetail').mockResolvedValueOnce({
        pluginId: 'baidu-moderation',
        source: 'system',
        version: '1.0.0',
        type: 'moderation',
        name: '百度内容审核',
        meta: { provider: 'baidu' },
        secretSchema: {}
      });

      const { policy: nextPolicy, auditSnapshot: snapshot } =
        await moderationService.updateModerationPolicy({
          ...DefaultSystemModerationPolicy,
          enabled: false
        });
      await recordModerationPolicyAudit({ operator, snapshot, nextPolicy });

      const logs = await findTeamAuditDocs({});
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        event: AdminAuditEventEnum.ADMIN_DISABLE_MODERATION_PLUGIN,
        metadata: { pluginName: '百度内容审核' }
      });
    });
  });

  describe('recordModerationConfigAudit', () => {
    it('logs config modification without exposing any secret values and handles enable/disable transitions', async () => {
      await insertSystemModerationPluginDocs({
        pluginId: 'old-active',
        source: 'system',
        enabled: true
      });
      vi.spyOn(remoteModeration, 'getModerationPluginDetail').mockResolvedValue({
        pluginId: 'old-active',
        source: 'system',
        version: '1.0.0',
        type: 'moderation',
        name: '旧审核插件',
        meta: { provider: 'old' },
        secretSchema: {}
      });

      const snapshot = { prevTargetEnabled: false, prevActivePluginId: 'old-active' };
      await recordModerationConfigAudit({
        operator,
        snapshot,
        pluginId: 'new-active',
        pluginName: '新审核插件',
        secretsUpdated: true,
        nextEnabled: true
      });

      const logs = await findTeamAuditDocs({}, { sort: { _id: 1 } });
      expect(logs.map((item) => ({ event: item.event, metadata: item.metadata }))).toEqual([
        {
          event: AdminAuditEventEnum.ADMIN_UPDATE_MODERATION_PLUGIN_CONFIG,
          metadata: { pluginName: '新审核插件' }
        },
        {
          event: AdminAuditEventEnum.ADMIN_DISABLE_MODERATION_PLUGIN,
          metadata: { pluginName: '旧审核插件' }
        },
        {
          event: AdminAuditEventEnum.ADMIN_ENABLE_MODERATION_PLUGIN,
          metadata: { pluginName: '新审核插件' }
        }
      ]);
      expect(JSON.stringify(logs)).not.toContain('secret');
      expect(JSON.stringify(logs)).not.toContain('apiKey');
    });

    it('logs disablement and resolves names without exposing credentials', async () => {
      await insertSystemModerationPluginDocs({
        pluginId: 'active-plugin',
        source: 'system',
        enabled: true
      });

      const snapshot = { prevTargetEnabled: true, prevActivePluginId: 'active-plugin' };
      await recordModerationConfigAudit({
        operator,
        snapshot,
        pluginId: 'active-plugin',
        pluginName: '生效插件',
        secretsUpdated: false,
        nextEnabled: false
      });

      const logs = await findTeamAuditDocs({});
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        event: AdminAuditEventEnum.ADMIN_DISABLE_MODERATION_PLUGIN,
        metadata: { pluginName: '生效插件' }
      });

      await recordModerationConfigAudit({
        operator: undefined,
        pluginId: 'active-plugin',
        secretsUpdated: true
      });
      vi.spyOn(remoteModeration, 'getModerationPluginDetail').mockResolvedValueOnce({
        pluginId: 'active-plugin',
        source: 'system',
        version: '1.0.0',
        type: 'moderation',
        name: '远程解析名称',
        meta: { provider: 'custom' },
        secretSchema: {}
      });
      await recordModerationConfigAudit({
        operator,
        pluginId: 'active-plugin',
        secretsUpdated: true
      });
      const updatedLogs = await findTeamAuditDocs({
        event: AdminAuditEventEnum.ADMIN_UPDATE_MODERATION_PLUGIN_CONFIG
      });
      expect(updatedLogs).toHaveLength(1);
      expect(updatedLogs[0].metadata).toEqual({ pluginName: '远程解析名称' });
    });

    it('logs enablement only for the first auto-enabled plugin and not for subsequent configured plugins', async () => {
      vi.spyOn(remoteModeration, 'getModerationPluginDetail').mockImplementation(
        async ({ pluginId }) => ({
          pluginId,
          source: 'system',
          version: '1.0.0',
          type: 'moderation',
          name: pluginId === 'first-plugin' ? '首个插件' : '第二个插件',
          meta: { provider: 'test' },
          secretSchema: {}
        })
      );
      vi.spyOn(remoteModeration, 'checkModerationContent').mockResolvedValue({
        verdict: 'pass',
        provider: 'test',
        hits: [],
        keywords: []
      });

      const first = await moderationService.saveModerationConfig({
        pluginId: 'first-plugin',
        secretsVal: { customKeywords: 'abc' }
      });
      expect(first.autoEnabled).toBe(true);
      await recordModerationConfigAudit({
        operator,
        snapshot: first.auditSnapshot,
        pluginId: 'first-plugin',
        pluginName: first.item.name,
        secretsUpdated: true,
        nextEnabled: first.autoEnabled ? true : undefined
      });

      const second = await moderationService.saveModerationConfig({
        pluginId: 'second-plugin',
        secretsVal: { customKeywords: 'def' }
      });
      expect(second.autoEnabled).toBe(false);
      await recordModerationConfigAudit({
        operator,
        snapshot: second.auditSnapshot,
        pluginId: 'second-plugin',
        pluginName: second.item.name,
        secretsUpdated: true,
        nextEnabled: second.autoEnabled ? true : undefined
      });

      const logs = await findTeamAuditDocs({}, { sort: { _id: 1 } });
      expect(logs.map(({ event, metadata }) => ({ event, metadata }))).toEqual([
        {
          event: AdminAuditEventEnum.ADMIN_UPDATE_MODERATION_PLUGIN_CONFIG,
          metadata: { pluginName: '首个插件' }
        },
        {
          event: AdminAuditEventEnum.ADMIN_ENABLE_MODERATION_PLUGIN,
          metadata: { pluginName: '首个插件' }
        },
        {
          event: AdminAuditEventEnum.ADMIN_UPDATE_MODERATION_PLUGIN_CONFIG,
          metadata: { pluginName: '第二个插件' }
        }
      ]);
    });
  });

  describe('committed mutation audit snapshots', () => {
    it('keeps at most one plugin enabled when concurrent transactions create the policy record', async () => {
      // 首次写入时还没有可竞争的策略行，唯一索引同样必须阻止创建两条记录。
      await injectRepo(SystemInstanceConfigRepoToken).ensureDomainUniqueIndex();
      await insertSystemModerationPluginDocs([
        { pluginId: 'A', source: 'system', enabled: false },
        { pluginId: 'B', source: 'system', enabled: false }
      ]);

      const bothReady = Promise.withResolvers<void>();
      let writeAttempts = 0;

      const results = await withSystemInstanceConfigRepoOverride({
        method: 'upsertDomainOverrides',
        override: async (params, original) => {
          if (++writeAttempts === 2) bothReady.resolve();
          await bothReady.promise;
          return original(params);
        },
        run: () =>
          Promise.allSettled(
            ['A', 'B'].map((activePluginId) =>
              moderationService.updateModerationPolicy({
                ...DefaultSystemModerationPolicy,
                enabled: true,
                activePluginId
              })
            )
          )
      });

      const enabled = await findSystemModerationPluginDocs({ enabled: true });
      const policy = await findOneSystemInstanceConfigDoc({ domain: 'moderationPolicy' });
      expect(results.some((result) => result.status === 'fulfilled')).toBe(true);
      expect(enabled).toHaveLength(1);
      expect((policy?.overrides as { activePluginId?: string } | undefined)?.activePluginId).toBe(
        enabled[0].pluginId
      );
      expect(await countSystemInstanceConfigDocs({ domain: 'moderationPolicy' })).toBe(1);
    });

    it.each(['policy', 'config'] as const)(
      'records both A→B→A transitions after concurrent %s transactions read A',
      async (entry) => {
        const originalPolicy = {
          ...DefaultSystemModerationPolicy,
          enabled: true,
          activePluginId: 'A'
        };
        await seedSystemInstanceConfigDocs({
          domain: 'moderationPolicy',
          overrides: originalPolicy
        });
        await insertSystemModerationPluginDocs([
          { pluginId: 'A', source: 'system', enabled: true },
          { pluginId: 'B', source: 'system', enabled: false }
        ]);
        vi.spyOn(remoteModeration, 'getModerationPluginDetail').mockImplementation(
          async ({ pluginId }) => ({
            pluginId,
            source: 'system',
            version: '1.0.0',
            type: 'moderation',
            name: pluginId,
            meta: { provider: 'test' },
            secretSchema: {}
          })
        );
        vi.spyOn(remoteModeration, 'checkModerationContent').mockResolvedValue({
          verdict: 'pass',
          provider: 'test',
          hits: [],
          keywords: []
        });

        const firstRead = Promise.withResolvers<void>();
        const bothRead = Promise.withResolvers<void>();
        const firstCommitted = Promise.withResolvers<void>();
        let reads = 0;

        // 使用真实事务与审计库，只替换远端插件元数据及配置探测。
        const mutateAndAudit = async (pluginId: string) => {
          if (entry === 'policy') {
            const { policy, auditSnapshot } = await moderationService.updateModerationPolicy({
              ...originalPolicy,
              activePluginId: pluginId,
              hooks: { ...originalPolicy.hooks, modelInput: pluginId === 'A' }
            });
            await recordModerationPolicyAudit({
              operator,
              snapshot: auditSnapshot,
              nextPolicy: policy
            });
          } else {
            const { item, auditSnapshot } = await moderationService.saveModerationConfig({
              pluginId,
              enabled: true
            });
            await recordModerationConfigAudit({
              operator,
              snapshot: auditSnapshot,
              pluginId,
              pluginName: item.name,
              secretsUpdated: false,
              nextEnabled: true
            });
          }
        };
        // 两个事务先读到 A，再放行 B 的提交；A 的旧事务必须发生写冲突并重新读取 B。
        await withSystemModerationPluginRepoOverride({
          method: 'findEnabled',
          override: async (params, original) => {
            const config = await original(params);
            const read = ++reads;
            if (read <= 2) {
              expect(bridgeDbSessionToClientSession(params?.tx, 'main')?.inTransaction()).toBe(
                true
              );
              expect(config?.pluginId).toBe('A');
              if (read === 1) {
                firstRead.resolve();
                await bothRead.promise;
              } else {
                bothRead.resolve();
                await firstCommitted.promise;
              }
            }
            return config;
          },
          run: async () => {
            const first = mutateAndAudit('B').finally(() => firstCommitted.resolve());
            await firstRead.promise;
            await Promise.all([first, mutateAndAudit('A')]);
          }
        });

        expect(reads).toBeGreaterThanOrEqual(3);
        expect(await moderationService.getModerationPolicy()).toEqual(originalPolicy);
        expect(await findSystemModerationPluginDocs({ enabled: true })).toMatchObject([
          { pluginId: 'A' }
        ]);
        const disable = AdminAuditEventEnum.ADMIN_DISABLE_MODERATION_PLUGIN;
        const enable = AdminAuditEventEnum.ADMIN_ENABLE_MODERATION_PLUGIN;
        const policyUpdate = AdminAuditEventEnum.ADMIN_UPDATE_MODERATION_POLICY;
        const logs = await findTeamAuditDocs({}, { sort: { _id: 1 } });
        expect(logs.map(({ event, metadata }) => ({ event, metadata }))).toEqual([
          { event: disable, metadata: { pluginName: 'A' } },
          { event: enable, metadata: { pluginName: 'B' } },
          ...(entry === 'policy' ? [{ event: policyUpdate, metadata: undefined }] : []),
          { event: disable, metadata: { pluginName: 'B' } },
          { event: enable, metadata: { pluginName: 'A' } },
          ...(entry === 'policy' ? [{ event: policyUpdate, metadata: undefined }] : [])
        ]);
      }
    );
  });

  describe('deleteModerationPlugin & recordModerationUninstallAudit', () => {
    it('logs both disable and uninstall when uninstalling the last active moderation plugin', async () => {
      await moderationService.updateModerationPolicy({
        ...DefaultSystemModerationPolicy,
        enabled: true,
        activePluginId: 'last-plugin'
      });
      vi.spyOn(remoteModeration, 'listModerationPlugins').mockResolvedValueOnce([
        {
          pluginId: 'last-plugin',
          source: 'system',
          version: '1.0.0',
          etag: 'etag-last',
          type: 'moderation',
          name: '唯一审核插件',
          icon: ''
        } as any
      ]);
      vi.spyOn(lifecycle, 'disableSystemPlugin').mockResolvedValueOnce(undefined);
      vi.spyOn(lifecycle, 'getRetainedModerationDetail').mockResolvedValueOnce({
        pluginId: 'last-plugin',
        source: 'system',
        version: '1.0.0',
        type: 'moderation',
        name: '唯一审核插件',
        meta: { provider: 'keyword' },
        secretSchema: {}
      });

      const { auditSnapshot } = await moderationService.deleteModerationPlugin({
        pluginId: 'last-plugin',
        source: 'system'
      });
      await recordModerationUninstallAudit({
        operator,
        pluginId: 'last-plugin',
        source: 'system',
        snapshot: auditSnapshot
      });

      const logs = await findTeamAuditDocs({}, { sort: { _id: 1 } });
      expect(logs.map((item) => ({ event: item.event, metadata: item.metadata }))).toEqual([
        {
          event: AdminAuditEventEnum.ADMIN_DISABLE_MODERATION_PLUGIN,
          metadata: { pluginName: '唯一审核插件' }
        },
        {
          event: AdminAuditEventEnum.ADMIN_UNINSTALL_MODERATION_PLUGIN,
          metadata: { pluginName: '唯一审核插件' }
        }
      ]);
    });

    it('logs only uninstall for an inactive plugin and skips logging when operator or snapshot is missing', async () => {
      await recordModerationUninstallAudit({
        operator: undefined,
        pluginId: 'inactive-plugin',
        snapshot: { wasEnabled: false }
      });
      await recordModerationUninstallAudit({
        operator,
        pluginId: 'inactive-plugin'
      });
      expect(await countTeamAuditDocs({})).toBe(0);

      vi.spyOn(lifecycle, 'getRetainedModerationDetail').mockRejectedValueOnce(new Error('pruned'));
      vi.spyOn(remoteModeration, 'getModerationPluginDetail').mockRejectedValueOnce(
        new Error('missing')
      );
      await recordModerationUninstallAudit({
        operator,
        pluginId: 'inactive-plugin',
        snapshot: { wasEnabled: false }
      });

      const logs = await findTeamAuditDocs({});
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        event: AdminAuditEventEnum.ADMIN_UNINSTALL_MODERATION_PLUGIN,
        metadata: { pluginName: 'inactive-plugin' }
      });
    });

    it.each(['preTransaction', 'inTransaction'] as const)(
      'logs ENABLE, DISABLE and UNINSTALL when another request enables the last inactive plugin during %s uninstall window',
      async (windowMode) => {
        await insertSystemModerationPluginDocs({
          pluginId: 'A',
          source: 'system',
          enabled: false,
          deleted: false
        });
        await moderationService.updateModerationPolicy({
          ...DefaultSystemModerationPolicy,
          enabled: false,
          activePluginId: undefined
        });

        vi.spyOn(remoteModeration, 'listModerationPlugins').mockResolvedValue([
          {
            pluginId: 'A',
            source: 'system',
            version: '1.0.0',
            etag: 'etag-a',
            type: 'moderation',
            name: 'A',
            icon: ''
          } as any
        ]);
        vi.spyOn(remoteModeration, 'getModerationPluginDetail').mockResolvedValue({
          pluginId: 'A',
          source: 'system',
          version: '1.0.0',
          type: 'moderation',
          name: 'A',
          meta: { provider: 'test' },
          secretSchema: {}
        });
        vi.spyOn(lifecycle, 'getRetainedModerationDetail').mockResolvedValue({
          pluginId: 'A',
          source: 'system',
          version: '1.0.0',
          type: 'moderation',
          name: 'A',
          meta: { provider: 'test' },
          secretSchema: {}
        });
        vi.spyOn(remoteModeration, 'checkModerationContent').mockResolvedValue({
          verdict: 'pass',
          provider: 'test',
          hits: [],
          keywords: []
        });

        const uninstallPaused = Promise.withResolvers<void>();
        const concurrentEnableDone = Promise.withResolvers<void>();
        let inTxReads = 0;

        const runWindowTest = async () => {
          const uninstallTask = (async () => {
            const { auditSnapshot } = await moderationService.deleteModerationPlugin({
              pluginId: 'A',
              source: 'system'
            });
            await recordModerationUninstallAudit({
              operator,
              pluginId: 'A',
              source: 'system',
              snapshot: auditSnapshot
            });
          })();

          await uninstallPaused.promise;

          const { item, auditSnapshot: enableSnapshot } =
            await moderationService.saveModerationConfig({
              pluginId: 'A',
              enabled: true
            });
          await recordModerationConfigAudit({
            operator,
            snapshot: enableSnapshot,
            pluginId: 'A',
            pluginName: item.name,
            secretsUpdated: false,
            nextEnabled: true
          });
          concurrentEnableDone.resolve();

          await uninstallTask;
        };

        if (windowMode === 'preTransaction') {
          // 卸载预检读到 enabled=false 后、进入数据库事务前，另一请求启用最后插件 A。
          vi.spyOn(lifecycle, 'disableSystemPlugin').mockImplementationOnce(async () => {
            uninstallPaused.resolve();
            await concurrentEnableDone.promise;
          });
          await runWindowTest();
        } else {
          vi.spyOn(lifecycle, 'disableSystemPlugin').mockResolvedValueOnce(undefined);
          // 卸载事务内首次读到 enabled=false 后暂停，另一事务提交启用 A，触发写冲突重试并重读 enabled=true。
          await withSystemModerationPluginRepoOverride({
            method: 'findByPluginAndSource',
            override: async (params, original) => {
              const record = await original(params);
              const inTx = bridgeDbSessionToClientSession(params.tx, 'main')?.inTransaction();
              if (inTx && params.pluginId === 'A') {
                const readIndex = ++inTxReads;
                if (readIndex === 1) {
                  expect(record?.enabled).toBe(false);
                  uninstallPaused.resolve();
                  await concurrentEnableDone.promise;
                }
              }
              return record;
            },
            run: runWindowTest
          });
        }

        if (windowMode === 'inTransaction') {
          expect(inTxReads).toBeGreaterThanOrEqual(2);
        }
        expect(
          await findOneSystemModerationPluginDoc({ pluginId: 'A', source: 'system' })
        ).toMatchObject({
          deleted: true,
          enabled: false
        });
        expect(await moderationService.getModerationPolicy()).toMatchObject({
          enabled: false,
          activePluginId: undefined
        });

        const logs = await findTeamAuditDocs({}, { sort: { _id: 1 } });
        expect(logs.map(({ event, metadata }) => ({ event, metadata }))).toEqual([
          {
            event: AdminAuditEventEnum.ADMIN_ENABLE_MODERATION_PLUGIN,
            metadata: { pluginName: 'A' }
          },
          {
            event: AdminAuditEventEnum.ADMIN_DISABLE_MODERATION_PLUGIN,
            metadata: { pluginName: 'A' }
          },
          {
            event: AdminAuditEventEnum.ADMIN_UNINSTALL_MODERATION_PLUGIN,
            metadata: { pluginName: 'A' }
          }
        ]);
      }
    );
  });

  describe('recordModerationRestoreAudit & recordInstalledModerationPluginsAudit', () => {
    it('logs install event when restoring a soft-uninstalled moderation plugin', async () => {
      vi.spyOn(remoteModeration, 'getModerationPluginDetail').mockResolvedValueOnce({
        pluginId: 'restored-plugin',
        source: 'system',
        version: '1.0.0',
        type: 'moderation',
        name: '恢复的审核插件',
        meta: { provider: 'keyword' },
        secretSchema: {}
      });

      await recordModerationRestoreAudit({
        operator: undefined,
        pluginId: 'restored-plugin'
      });
      expect(await countTeamAuditDocs({})).toBe(0);

      await recordModerationRestoreAudit({
        operator,
        pluginId: 'restored-plugin'
      });

      const logs = await findTeamAuditDocs({});
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        event: AdminAuditEventEnum.ADMIN_INSTALL_MODERATION_PLUGIN,
        metadata: { pluginName: '恢复的审核插件' }
      });
    });

    it('logs install events only for moderation plugins and ignores tool plugins or remote list failures', async () => {
      vi.spyOn(remoteModeration, 'listModerationPlugins').mockResolvedValueOnce([
        {
          pluginId: 'keyword-moderation',
          source: 'system',
          version: '1.0.0',
          etag: 'etag-1',
          type: 'moderation',
          name: { 'zh-CN': '敏感词审核', en: 'Keyword Moderation' },
          icon: ''
        } as any
      ]);

      await recordInstalledModerationPluginsAudit({
        operator,
        pluginIds: ['weather-tool', 'keyword-moderation', 'keyword-moderation'],
        lang: 'zh-CN'
      });

      const logs = await findTeamAuditDocs({});
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        event: AdminAuditEventEnum.ADMIN_INSTALL_MODERATION_PLUGIN,
        metadata: { pluginName: '敏感词审核' }
      });

      // Empty or non-Throwing failure must not reject
      await recordInstalledModerationPluginsAudit({
        operator,
        pluginIds: []
      });
      vi.spyOn(remoteModeration, 'listModerationPlugins').mockRejectedValueOnce(
        new Error('plugin service offline')
      );
      await expect(
        recordInstalledModerationPluginsAudit({
          operator,
          pluginIds: ['keyword-moderation']
        })
      ).resolves.toBeUndefined();
    });

    it('absorbs DbTransactionOutcomeUnknownError from post-commit moderation audit helpers without retrying or failing the mutation', async () => {
      const outcomeUnknownError = new DbTransactionOutcomeUnknownError(
        new Error('UnknownTransactionCommitResult')
      );
      let policyAttempts = 0;

      await withTeamAuditRepoOverride({
        method: 'insertMany',
        override: async () => {
          policyAttempts += 1;
          throw outcomeUnknownError;
        },
        run: () =>
          expect(
            recordModerationPolicyAudit({
              operator,
              snapshot: { prevPolicy: DefaultSystemModerationPolicy },
              nextPolicy: {
                ...DefaultSystemModerationPolicy,
                hooks: {
                  ...DefaultSystemModerationPolicy.hooks,
                  modelInput: !DefaultSystemModerationPolicy.hooks.modelInput
                }
              }
            })
          ).resolves.toBeUndefined()
      });
      expect(policyAttempts).toBe(1);

      vi.spyOn(remoteModeration, 'listModerationPlugins').mockResolvedValueOnce([
        {
          pluginId: 'keyword-moderation',
          source: 'system',
          version: '1.0.0',
          etag: 'etag-1',
          type: 'moderation',
          name: { 'zh-CN': '敏感词审核', en: 'Keyword Moderation' },
          icon: ''
        }
      ]);
      let installAttempts = 0;

      await withTeamAuditRepoOverride({
        method: 'insertMany',
        override: async () => {
          installAttempts += 1;
          throw outcomeUnknownError;
        },
        run: () =>
          expect(
            recordInstalledModerationPluginsAudit({
              operator,
              pluginIds: ['keyword-moderation'],
              lang: 'zh-CN'
            })
          ).resolves.toBeUndefined()
      });
      expect(installAttempts).toBe(1);
    });
  });
});
