import { describe, expect, it } from 'vitest';
import {
  ActiveAdminAuditEventList,
  AdminAuditEventEnum,
  LegacyAdminAuditEventList
} from '@fastgpt/global/support/user/audit/constants';
import { AuditResourceTypeEnum } from '@fastgpt/global/support/user/audit/type';
import { adminAuditLogMap } from '../../../../support/user/audit/constants';
import {
  formatAdminAuditSummary,
  resolveAdminAuditResources
} from '../../../../support/user/audit/adminPresenter';
import zhAccountTeam from '../../../../i18n/zh-CN/account_team.json';
import zhAdmin from '../../../../i18n/zh-CN/admin.json';
import zhCommon from '../../../../i18n/zh-CN/common.json';

const dictionaries: Record<string, Record<string, string>> = {
  account_team: zhAccountTeam as Record<string, string>,
  admin: zhAdmin as Record<string, string>,
  common: zhCommon as Record<string, string>
};

const t = (key: string, options?: Record<string, unknown>) => {
  const [ns, name] = key.split(':');
  const template = dictionaries[ns]?.[name] ?? key;
  if (!options) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (_, k) => String(options[k] ?? ''));
};

const formatUtc = (date: Date) => date.toISOString().replace('T', ' ').slice(0, 19);

describe('adminAudit presenter & event lists', () => {
  it('registers every AdminAuditEventEnum in adminAuditLogMap and excludes legacy events from active filter list', () => {
    const allEvents = Object.values(AdminAuditEventEnum);
    for (const event of allEvents) {
      expect(adminAuditLogMap[event]).toBeDefined();
      expect(t(adminAuditLogMap[event].typeLabel)).not.toContain(':');
    }

    for (const legacyEvent of LegacyAdminAuditEventList) {
      expect(ActiveAdminAuditEventList).not.toContain(legacyEvent);
    }
    expect(ActiveAdminAuditEventList).toContain(AdminAuditEventEnum.ADMIN_EXPORT_AUDIT_LOGS);
    expect(ActiveAdminAuditEventList).toContain(AdminAuditEventEnum.ADMIN_FINISH_INVOICE);
    expect(ActiveAdminAuditEventList.length + LegacyAdminAuditEventList.length).toBe(
      allEvents.length
    );
  });

  it('resolves entity resources with avatars and deleted state without generating hrefs', () => {
    const switched = resolveAdminAuditResources({
      event: AdminAuditEventEnum.ADMIN_SWITCH_TEAM,
      metadata: {
        sourceTeamId: '66add7a07159bfb07e3b0031',
        targetTeamId: '6b175a9939262f753187be68',
        targetTeamName: '康斯达'
      }
    });
    expect(switched).toHaveLength(1);
    expect(switched[0]).toMatchObject({
      type: AuditResourceTypeEnum.team,
      name: '康斯达'
    });
    expect(switched[0].href).toBeUndefined();

    const deletedUser = resolveAdminAuditResources({
      event: AdminAuditEventEnum.ADMIN_DELETE_USER,
      metadata: { userId: '66add7a07159bfb07e3b0031', userName: 'alice' }
    });
    expect(deletedUser).toHaveLength(1);
    expect(deletedUser[0]).toMatchObject({ name: 'alice', deleted: true });

    const persistedTeam = resolveAdminAuditResources({
      event: AdminAuditEventEnum.ADMIN_ADD_PLAN,
      resources: [
        {
          type: AuditResourceTypeEnum.team,
          id: '66add7a07159bfb07e3b0031',
          name: 'FastGPT Team',
          avatar: '/custom-team.png'
        }
      ],
      metadata: { teamId: '66add7a07159bfb07e3b0031' }
    });
    expect(persistedTeam[0]).toMatchObject({
      type: AuditResourceTypeEnum.team,
      name: 'FastGPT Team',
      avatar: '/custom-team.png'
    });
    expect(persistedTeam[0].href).toBeUndefined();

    // Soft-uninstalled moderation plugin stays non-deleted
    const uninstalledMod = resolveAdminAuditResources({
      event: AdminAuditEventEnum.ADMIN_UNINSTALL_MODERATION_PLUGIN,
      metadata: { pluginName: '阿里云内容安全' }
    });
    expect(uninstalledMod[0]).toMatchObject({ name: '阿里云内容安全' });
    expect(uninstalledMod[0].deleted).toBeUndefined();

    // Global events return empty resource list
    for (const globalEvent of [
      AdminAuditEventEnum.ADMIN_LOGIN,
      AdminAuditEventEnum.ADMIN_EXPORT_AUDIT_LOGS,
      AdminAuditEventEnum.ADMIN_UPDATE_SYSTEM_CONFIG,
      AdminAuditEventEnum.ADMIN_UPDATE_SYSTEM_MODAL,
      AdminAuditEventEnum.ADMIN_SEND_SYSTEM_INFORM,
      AdminAuditEventEnum.ADMIN_UPDATE_ACTIVITY_AD,
      AdminAuditEventEnum.ADMIN_UPDATE_OPERATIONAL_AD,
      AdminAuditEventEnum.ADMIN_UPDATE_MODERATION_POLICY
    ]) {
      expect(
        resolveAdminAuditResources({
          event: globalEvent,
          metadata: { informTitle: '维护通知' }
        })
      ).toEqual([]);
    }
  });

  it.each([
    AdminAuditEventEnum.ADMIN_START_SYSTEM_MIGRATION,
    AdminAuditEventEnum.ADMIN_RETRY_SYSTEM_MIGRATION
  ])('shows the migration ID for %s', (event) => {
    const migrationId = '20261213_reconcile_dataset_storage';
    expect(formatAdminAuditSummary({ event, metadata: { migrationId }, t })).toBe(migrationId);
  });

  it('formats structured summaries for switch team, system config, user updates, plans, and informs', () => {
    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_SWITCH_TEAM,
        metadata: {
          sourceTeamId: '66add7a07159bfb07e3b0031',
          sourceTeamName: 'fastgpt 团队',
          targetTeamId: '6b175a9939262f753187be68',
          targetTeamName: '康斯达',
          ip: '1.2.3.4',
          region: '中国 广东 深圳'
        },
        t
      })
    ).toBe('来源团队：fastgpt 团队\nIP：1.2.3.4\n地区：中国 广东 深圳');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_UPDATE_SYSTEM_CONFIG,
        metadata: { domains: ['site', 'security', 'subPlans'] },
        t
      })
    ).toBe('配置域：站点信息, 安全策略, 订阅套餐');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_UPDATE_SYSTEM_CONFIG,
        metadata: { name: 'root' },
        t
      })
    ).toBe('-');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_UPDATE_USER,
        metadata: {
          oldUserName: 'old_u',
          newUserName: 'new_u',
          oldStatus: 'active',
          newStatus: 'forbidden',
          passwordReset: 'true'
        },
        t
      })
    ).toBe('用户名：old_u → new_u\n状态：活跃 → 禁用\n密码：已重置');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_DELETE_USER,
        metadata: {
          userId: '66add7a07159bfb07e3b0031',
          userName: 'alice',
          scheduledCancelAt: '2026-12-20T00:00:00.000Z'
        },
        t,
        formatTime: formatUtc
      })
    ).toBe('用户 ID：66add7a07159bfb07e3b0031\n计划注销时间：2026-12-20 00:00:00');

    // Legacy raw enum level AND new i18n key level are both translated
    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_SEND_SYSTEM_INFORM,
        metadata: { informTitle: '维护公告', level: 'important' },
        t
      })
    ).toBe('标题：维护公告\n等级：重要');
    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_SEND_SYSTEM_INFORM,
        metadata: { informTitle: '紧急故障', level: 'account_team:inform_level_emergency' },
        t
      })
    ).toBe('标题：紧急故障\n等级：紧急');

    // Structured plan details vs legacy fallback
    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_ADD_PLAN,
        metadata: {
          teamId: '66add7a07159bfb07e3b0031',
          teamName: '研发团队',
          planType: 'standard',
          planLevel: 'advanced',
          startTime: '2026-01-01T00:00:00.000Z',
          expiredTime: '2027-01-01T00:00:00.000Z'
        },
        t,
        formatTime: formatUtc
      })
    ).toBe(
      '套餐类型：套餐订阅\n套餐等级：高级版\n有效期：2026-01-01 00:00:00 ~ 2027-01-01 00:00:00'
    );

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_ADD_PLAN,
        metadata: { teamId: '66add7a07159bfb07e3b0031', teamName: '研发团队' },
        t
      })
    ).toBe('团队 ID：66add7a07159bfb07e3b0031');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_FINISH_INVOICE,
        metadata: {
          teamName: '研发团队',
          companyName: '杭州环界云计算有限公司',
          amount: 2999
        },
        t
      })
    ).toBe('公司名：杭州环界云计算有限公司\n金额：2999元');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_DELETE_APP_TEMPLATE,
        metadata: { templateId: 'tpl-1', templateName: '旧模板' },
        t
      })
    ).toBe('模板 ID：tpl-1');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_DELETE_TEMPLATE_TYPE,
        metadata: { typeId: 'type-1', typeName: '旧分类' },
        t
      })
    ).toBe('模板分类 ID：type-1');

    // Avoid duplicating raw teamId when teamName could not be resolved
    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_ADD_PLAN,
        metadata: { teamId: '66add7a07159bfb07e3b0031' },
        t
      })
    ).toBe('-');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_UPDATE_OPERATIONAL_AD,
        metadata: { action: 'clear' },
        t
      })
    ).toBe('操作：已清除');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_UPDATE_ACTIVITY_AD,
        metadata: { action: 'update', link: 'https://example.com/promo' },
        t
      })
    ).toBe('链接：https://example.com/promo');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_UPDATE_TEAM,
        metadata: { teamName: '旧团队', newTeamName: '新团队', newBalance: '100' },
        t
      })
    ).toBe('名称：旧团队 → 新团队\n余额：100');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_EXPORT_AUDIT_LOGS,
        metadata: {
          dateStart: '2026-12-01T00:00:00.000Z',
          dateEnd: '2026-12-07T23:59:59.000Z',
          tmbIds: 'all',
          events: 'all',
          total: '42'
        },
        t,
        formatTime: formatUtc
      })
    ).toContain('时间范围：2026-12-01 00:00:00 至 2026-12-07 23:59:59');

    expect(
      formatAdminAuditSummary({
        event: 'unknown',
        metadata: { foo: 'bar' },
        t
      })
    ).toBe('{"foo":"bar"}');
  });

  it('uses corrected ad type labels', () => {
    expect(t(adminAuditLogMap[AdminAuditEventEnum.ADMIN_UPDATE_ACTIVITY_AD].typeLabel)).toBe(
      '全屏活动广告配置'
    );
    expect(t(adminAuditLogMap[AdminAuditEventEnum.ADMIN_UPDATE_OPERATIONAL_AD].typeLabel)).toBe(
      '积分区广告配置'
    );
  });

  it('formats model, channel, default model, JSON import, probe config, and deprecation inform summaries', () => {
    const modelResources = resolveAdminAuditResources({
      event: AdminAuditEventEnum.ADMIN_DELETE_MODEL,
      resources: [
        {
          type: AuditResourceTypeEnum.model,
          id: '68ad85a7463006c963799a01',
          name: 'GPT-4o'
        }
      ]
    });
    expect(modelResources[0]).toMatchObject({
      type: AuditResourceTypeEnum.model,
      name: 'GPT-4o',
      avatar: 'common/model',
      deleted: true
    });

    const channelResources = resolveAdminAuditResources({
      event: AdminAuditEventEnum.ADMIN_CREATE_MODEL_CHANNEL,
      resources: [
        {
          type: AuditResourceTypeEnum.modelChannel,
          id: '12',
          name: 'OpenAI Primary'
        }
      ]
    });
    expect(channelResources[0]).toMatchObject({
      type: AuditResourceTypeEnum.modelChannel,
      name: 'OpenAI Primary',
      avatar: 'common/link'
    });

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_CREATE_MODEL,
        metadata: {
          source: 'channel',
          channelName: 'OpenAI Primary',
          model: 'gpt-4o',
          modelType: 'llm',
          provider: 'OpenAI',
          channelCount: 2
        },
        t
      })
    ).toBe(
      [
        '来源：从渠道导入',
        '来源渠道：OpenAI Primary',
        '模型标识：gpt-4o',
        '模型类型：语言模型',
        '提供商：OpenAI',
        '渠道数量：2'
      ].join('\n')
    );

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL,
        metadata: {
          oldModel: 'gpt-4',
          newModel: 'gpt-4o',
          oldName: 'GPT 4',
          newName: 'GPT 4o',
          changedFields: ['pricing', 'requestAuth'],
          addedChannels: ['Ch-A'],
          removedChannels: ['Ch-B']
        },
        t
      })
    ).toBe(
      [
        '模型标识：gpt-4 → gpt-4o',
        'GPT 4 → GPT 4o',
        '变更项：价格配置, 自定义请求 Key',
        '新增关联渠道：Ch-A',
        '解除关联渠道：Ch-B'
      ].join('\n')
    );

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_STATUS,
        metadata: { isActive: false, count: 3 },
        t
      })
    ).toBe('状态：已停用\n模型数量：3');

    // 排序事件不记录详情
    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_ORDER,
        metadata: {},
        t
      })
    ).toBe('-');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_UPDATE_EXTERNAL_DATASET_ORDER,
        metadata: { pluginIds: ['custom-http-dataset', 'dify-dataset'] },
        t
      })
    ).toBe('排序顺序：custom-http-dataset, dify-dataset');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_DELETE_MODEL,
        metadata: { modelIds: ['68ad85a7463006c963799a01'] },
        t
      })
    ).toBe('模型 ID：68ad85a7463006c963799a01');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_UPDATE_DEFAULT_MODEL,
        metadata: {
          changes: [
            { slot: 'llm', oldName: 'GPT-4', newName: 'GPT-4o' },
            { slot: 'chatTitleLLM', oldName: 'GPT-4o' }
          ]
        },
        t
      })
    ).toBe('对话模型：GPT-4 → GPT-4o\n对话标题模型：GPT-4o → 未设置');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_IMPORT_MODELS_JSON,
        metadata: {
          totalCount: 10,
          createdCount: 2,
          updatedCount: 8,
          removedCount: 1,
          renamedCount: 1
        },
        t
      })
    ).toBe('导入总数：10，新增：2，更新：8，删除：1\n重命名：1');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_CREATE_MODEL_CHANNEL,
        metadata: { channelName: 'OpenAI Primary', modelCount: 5, priority: 10, status: 1 },
        t
      })
    ).toBe('模型数量：5\n优先级：10\n状态：已启用');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_CHANNEL,
        metadata: { oldName: 'Old', newName: 'New', changedFields: ['key', 'priority'] },
        t
      })
    ).toBe('渠道名：Old → New\n变更项：API 密钥, 优先级');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_CHANNEL_STATUS,
        metadata: { status: 2, count: 2 },
        t
      })
    ).toBe('状态：已停用\n渠道数量：2');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_DELETE_MODEL_CHANNEL,
        metadata: { channelIds: ['12'], affectedModelCount: 3 },
        t
      })
    ).toBe('渠道 ID：12\n受影响模型数：3');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_STATUS_CONFIG,
        metadata: {
          enabled: true,
          intervalMinutes: 15,
          webhookUrlAction: 'updated',
          webhookTokenAction: 'cleared'
        },
        t
      })
    ).toBe('自动探测：已启用\n探测间隔：15 分钟\n告警 Webhook：已更新\n告警 Token：已清除');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_CREATE_MODEL_DEPRECATION_INFORM,
        metadata: {
          campaignId: 'plan-1',
          plannedDeprecationAt: '2026-12-31T08:00:00.000Z',
          channels: ['inApp', 'sms', 'email']
        },
        t,
        formatTime: formatUtc
      })
    ).toBe('计划 ID：plan-1\n计划下架时间：2026-12-31 08:00:00\n通知方式：站内信, 短信, 邮件');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_TERMINATE_MODEL_DEPRECATION_INFORM,
        metadata: { campaignId: 'plan-1', terminatedCount: 1, skippedCount: 2 },
        t
      })
    ).toBe('计划 ID：plan-1\n终止轮次：1，跳过轮次：2');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_RETRY_MODEL_DEPRECATION_INFORM,
        metadata: { campaignId: 'plan-1', sourceRunIndex: 0, runIndex: 3 },
        t
      })
    ).toBe('计划 ID：plan-1\n重发来源轮次：第 1 轮 → 新轮次：第 4 轮');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_RECOVER_MODEL_DEPRECATION_INFORM,
        metadata: { campaignId: 'plan-1', runIndex: 1 },
        t
      })
    ).toBe('计划 ID：plan-1\n执行轮次：第 2 轮');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_PRESETS,
        metadata: {
          source: 'marketplace',
          updatedProviders: ['OpenAI', 'DeepSeek'],
          providerCount: 38,
          modelCount: 402
        },
        t
      })
    ).toBe('来源：插件市场同步\n更新提供商（2）：OpenAI, DeepSeek\n当前总计：38 个提供商，402 个模型');

    expect(
      formatAdminAuditSummary({
        event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_PRESETS,
        metadata: {
          source: 'upload',
          updatedProviders: ['OpenAI', 'Anthropic', 'Gemini', 'DeepSeek', 'Qwen', 'GLM'],
          providerCount: 39,
          modelCount: 410
        },
        t
      })
    ).toBe(
      '来源：离线上传\n更新提供商（6）：OpenAI, Anthropic, Gemini, DeepSeek, Qwen (+1)\n当前总计：39 个提供商，410 个模型'
    );

    const unknownResources = resolveAdminAuditResources({
      event: 'unknown',
      resources: [
        {
          type: 'futureAdminResource',
          id: '68ad85a7463006c963799a05',
          name: 'Future Target'
        },
        {
          type: 'futureAdminResource',
          currentType: AuditResourceTypeEnum.team,
          id: 'demo',
          name: 'Future Team Snapshot',
          avatar: '/future-team.png'
        }
      ]
    });
    expect(unknownResources).toEqual([
      {
        key: 'unknown:68ad85a7463006c963799a05:0',
        type: 'unknown',
        name: 'Future Target',
        avatar: undefined
      },
      {
        key: 'unknown:demo:1',
        type: 'unknown',
        name: 'Future Team Snapshot',
        avatar: undefined
      }
    ]);
  });
});
