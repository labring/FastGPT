import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  ModerationActionEnum,
  ModerationExceptionActionEnum,
  ModerationRiskActionEnum,
  ModerationStageEnum
} from '@fastgpt/global/core/plugin/moderation/constants';
import {
  DefaultSystemModerationPolicy,
  type SystemModerationPolicyReadType
} from '@fastgpt/global/core/plugin/moderation/type';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { createNextHttpContext } from '@test/utils/httpFixture';

const mocks = vi.hoisted(() => ({
  authSystemAdmin: vi.fn(),
  getLocale: vi.fn(),
  getAdminModerationPluginList: vi.fn(),
  saveModerationConfig: vi.fn(),
  deleteModerationPlugin: vi.fn(),
  restoreModerationPlugin: vi.fn(),
  checkModerationForTest: vi.fn(),
  recordModerationPolicyAudit: vi.fn(),
  recordModerationConfigAudit: vi.fn(),
  recordModerationUninstallAudit: vi.fn(),
  recordModerationRestoreAudit: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authSystemAdmin: mocks.authSystemAdmin
}));

vi.mock('@fastgpt/service/common/middle/i18n', () => ({
  getLocale: mocks.getLocale
}));

vi.mock('@fastgpt/service/core/plugin/moderation/service', () => ({
  getAdminModerationPluginList: mocks.getAdminModerationPluginList,
  saveModerationConfig: mocks.saveModerationConfig,
  deleteModerationPlugin: mocks.deleteModerationPlugin,
  restoreModerationPlugin: mocks.restoreModerationPlugin,
  checkModerationForTest: mocks.checkModerationForTest,
  getModerationPolicy: vi.fn(),
  updateModerationPolicy: vi.fn()
}));

vi.mock('@fastgpt/service/core/plugin/moderation/record/service', () => ({
  moderationRecordService: {
    findRecords: vi.fn()
  }
}));

vi.mock('@fastgpt/service/core/plugin/moderation/audit', () => ({
  recordModerationPolicyAudit: mocks.recordModerationPolicyAudit,
  recordModerationConfigAudit: mocks.recordModerationConfigAudit,
  recordModerationUninstallAudit: mocks.recordModerationUninstallAudit,
  recordModerationRestoreAudit: mocks.recordModerationRestoreAudit
}));

import { handler as listHandler } from '@/pages/api/core/plugin/admin/moderation/list';
import { handler as configHandler } from '@/pages/api/core/plugin/admin/moderation/config';
import { handler as deleteHandler } from '@/pages/api/core/plugin/admin/moderation/delete';
import { handler as restoreHandler } from '@/pages/api/core/plugin/admin/moderation/restore';
import { handler as checkHandler } from '@/pages/api/core/plugin/admin/moderation/check';
import { handler as policyHandler } from '@/pages/api/core/plugin/admin/moderation/policy';
import { handler as recordsHandler } from '@/pages/api/core/plugin/admin/moderation/records';
import * as moderationService from '@fastgpt/service/core/plugin/moderation/service';
import { moderationRecordService } from '@fastgpt/service/core/plugin/moderation/record/service';

const makeReq = <B, Q>({ body = {} as B, query = {} as Q }: { body?: B; query?: Q }) =>
  ({ body, query }) as ApiRequestProps<B, Q>;

const res = {} as ApiResponseType<unknown>;

describe('admin moderation list handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSystemAdmin.mockResolvedValue({ tmbId: 'tmb-1', userId: 'user-1' });
    mocks.getLocale.mockReturnValue('zh-CN');
    mocks.getAdminModerationPluginList.mockResolvedValue([]);
  });

  it('returns the merged plugin list', async () => {
    mocks.getAdminModerationPluginList.mockResolvedValueOnce([
      {
        pluginId: 'baidu-moderation',
        source: 'system',
        version: '1.0.0',
        name: '百度内容审核',
        provider: 'baidu',
        enabled: true,
        available: true
      }
    ]);

    const result = await listHandler(makeReq({ body: {}, query: {} }), res);

    expect(result).toHaveLength(1);
    expect(result[0].pluginId).toBe('baidu-moderation');
    expect(mocks.getAdminModerationPluginList).toHaveBeenCalledWith({
      lang: 'zh-CN',
      includeDeleted: undefined
    });
  });

  it('requests uninstalled plugins for the marketplace restore flow', async () => {
    await listHandler(makeReq({ body: {}, query: { includeDeleted: true } }), res);

    expect(mocks.getAdminModerationPluginList).toHaveBeenCalledWith({
      lang: 'zh-CN',
      includeDeleted: true
    });
  });

  it('rejects a non-root caller before touching the service', async () => {
    mocks.authSystemAdmin.mockRejectedValueOnce('unAuthorization');

    await expect(listHandler(makeReq({ body: {}, query: {} }), res)).rejects.toBe(
      'unAuthorization'
    );
    expect(mocks.getAdminModerationPluginList).not.toHaveBeenCalled();
  });

  it('rejects an invalid includeDeleted value', async () => {
    await expect(
      listHandler(makeReq({ body: {}, query: { includeDeleted: {} as any } }), res)
    ).rejects.toBeTruthy();
    expect(mocks.getAdminModerationPluginList).not.toHaveBeenCalled();
  });
});

describe('admin moderation config handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSystemAdmin.mockResolvedValue({ tmbId: 'tmb-1', userId: 'user-1' });
    mocks.getLocale.mockReturnValue('zh-CN');
    mocks.saveModerationConfig.mockResolvedValue({
      item: { pluginId: 'x', source: 'system', name: 'X Moderation', provider: 'x' },
      auditSnapshot: { prevTargetEnabled: false, prevActivePluginId: 'old-plugin' },
      autoEnabled: false
    });
  });

  it('forwards config fields to the service', async () => {
    const result = await configHandler(
      makeReq({
        body: {
          pluginId: 'baidu-moderation',
          secretsVal: { strategyId: 'abc' },
          enabled: true
        }
      }),
      res
    );

    expect(result).not.toHaveProperty('auditSnapshot');
    expect(mocks.saveModerationConfig).toHaveBeenCalledWith({
      pluginId: 'baidu-moderation',
      version: undefined,
      secretsVal: { strategyId: 'abc' },
      enabled: true,
      lang: 'zh-CN'
    });
    expect(mocks.recordModerationConfigAudit).toHaveBeenCalledWith({
      operator: { tmbId: 'tmb-1', userId: 'user-1' },
      snapshot: { prevTargetEnabled: false, prevActivePluginId: 'old-plugin' },
      pluginId: 'baidu-moderation',
      pluginName: 'X Moderation',
      secretsUpdated: true,
      nextEnabled: true,
      lang: 'zh-CN'
    });
  });

  it('does not audit a failed config transaction', async () => {
    mocks.saveModerationConfig.mockRejectedValueOnce(new Error('transaction aborted'));
    await expect(
      configHandler(makeReq({ body: { pluginId: 'test-plugin', enabled: true } }), res)
    ).rejects.toThrow('transaction aborted');
    expect(mocks.recordModerationConfigAudit).not.toHaveBeenCalled();
  });

  it('audits enablement when the first configured plugin is auto-enabled without explicit enabled flag', async () => {
    mocks.saveModerationConfig.mockResolvedValueOnce({
      item: {
        pluginId: 'first-moderation',
        source: 'system',
        name: 'First Moderation',
        provider: 'keyword',
        enabled: true
      },
      auditSnapshot: { prevTargetEnabled: false, prevActivePluginId: undefined },
      autoEnabled: true
    });

    await configHandler(
      makeReq({
        body: {
          pluginId: 'first-moderation',
          secretsVal: { enableDefaultDict: true }
        }
      }),
      res
    );

    expect(mocks.recordModerationConfigAudit).toHaveBeenCalledWith({
      operator: { tmbId: 'tmb-1', userId: 'user-1' },
      snapshot: { prevTargetEnabled: false, prevActivePluginId: undefined },
      pluginId: 'first-moderation',
      pluginName: 'First Moderation',
      secretsUpdated: true,
      nextEnabled: true,
      lang: 'zh-CN'
    });
  });

  it('rejects a body without pluginId', async () => {
    await expect(configHandler(makeReq({ body: {} as any }), res)).rejects.toBeTruthy();
    expect(mocks.saveModerationConfig).not.toHaveBeenCalled();
  });
});

describe('admin moderation delete handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSystemAdmin.mockResolvedValue({ tmbId: 'tmb-1', userId: 'user-1' });
    mocks.getLocale.mockReturnValue('zh-CN');
    mocks.deleteModerationPlugin.mockResolvedValue({
      auditSnapshot: { wasEnabled: true }
    });
  });

  it('deletes by pluginId and source and forwards committed snapshot to audit without leaking it', async () => {
    const result = await deleteHandler(
      makeReq({
        body: { pluginId: 'baidu-moderation', source: 'local' }
      }),
      res
    );

    expect(moderationService.deleteModerationPlugin).toHaveBeenCalledWith({
      pluginId: 'baidu-moderation',
      source: 'local'
    });
    expect(mocks.recordModerationUninstallAudit).toHaveBeenCalledWith({
      operator: { tmbId: 'tmb-1', userId: 'user-1' },
      pluginId: 'baidu-moderation',
      source: 'local',
      snapshot: { wasEnabled: true },
      lang: undefined
    });
    expect(result).toBeUndefined();
  });

  it('propagates the service refusal for an enabled plugin without recording uninstall audit', async () => {
    mocks.deleteModerationPlugin.mockRejectedValueOnce(
      'Disable the moderation plugin before deleting it'
    );

    await expect(
      deleteHandler(makeReq({ body: { pluginId: 'baidu-moderation' } }), res)
    ).rejects.toBe('Disable the moderation plugin before deleting it');
    expect(mocks.recordModerationUninstallAudit).not.toHaveBeenCalled();
  });
});

describe('admin moderation restore handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSystemAdmin.mockResolvedValue({ tmbId: 'tmb-1' });
  });

  it('restores the selected source without passing enablement or credentials', async () => {
    await restoreHandler(makeReq({ body: { pluginId: 'keyword', source: 'system' } }));
    expect(mocks.restoreModerationPlugin).toHaveBeenCalledWith({
      pluginId: 'keyword',
      source: 'system'
    });
    expect(mocks.recordModerationRestoreAudit).toHaveBeenCalledWith({
      operator: { tmbId: 'tmb-1' },
      pluginId: 'keyword',
      source: 'system',
      lang: undefined
    });
  });

  it('rejects unauthorized restoration', async () => {
    mocks.authSystemAdmin.mockRejectedValueOnce('unAuthorization');
    await expect(restoreHandler(makeReq({ body: { pluginId: 'keyword' } }))).rejects.toBe(
      'unAuthorization'
    );
    expect(mocks.restoreModerationPlugin).not.toHaveBeenCalled();
  });
});

describe('admin moderation check handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSystemAdmin.mockResolvedValue({ tmbId: 'tmb-1', userId: 'user-1' });
    mocks.getLocale.mockReturnValue('zh-CN');
  });

  it('returns the moderation result directly', async () => {
    mocks.checkModerationForTest.mockResolvedValueOnce({
      verdict: 'block',
      keywords: ['badword'],
      hits: [{ label: 'porn', providerLabel: 'Porn' }],
      provider: 'baidu'
    });

    const result = await checkHandler(
      makeReq({
        body: { pluginId: 'baidu-moderation', input: { content: 'hello' } }
      }),
      res
    );

    expect(result.verdict).toBe('block');
    expect(result.hits).toHaveLength(1);
  });

  it('returns the error verdict as a normal result, not a thrown failure', async () => {
    mocks.checkModerationForTest.mockResolvedValueOnce({
      verdict: 'error',
      keywords: [],
      hits: [],
      provider: 'baidu',
      errorMessage: 'provider timeout'
    });

    const result = await checkHandler(
      makeReq({ body: { pluginId: 'baidu-moderation', input: { content: 'hello' } } }),
      res
    );

    expect(result.verdict).toBe('error');
    expect(result.errorMessage).toBe('provider timeout');
  });

  it('propagates framework-level failures', async () => {
    mocks.checkModerationForTest.mockRejectedValueOnce('plugin not found');

    await expect(
      checkHandler(makeReq({ body: { pluginId: 'missing', input: { content: 'hello' } } }), res)
    ).rejects.toBe('plugin not found');
  });

  it('rejects a body carrying an unsupported modality field', async () => {
    await expect(
      checkHandler(
        makeReq({
          body: { pluginId: 'baidu-moderation', input: { content: 'x', modality: 'image' } }
        }),
        res
      )
    ).rejects.toBeTruthy();
    expect(mocks.checkModerationForTest).not.toHaveBeenCalled();
  });
});

describe('admin moderation policy handler', () => {
  const createPolicyContext = (params: { method: 'GET' | 'POST'; body?: unknown }) =>
    createNextHttpContext({
      url: '/api/core/plugin/admin/moderation/policy',
      ...params
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSystemAdmin.mockResolvedValue({ tmbId: 'tmb-1', userId: 'user-1' });
    mocks.getLocale.mockReturnValue('zh-CN');
  });

  it('handles GET request and returns policy', async () => {
    vi.spyOn(moderationService, 'getModerationPolicy').mockResolvedValueOnce({
      enabled: true,
      activePluginId: 'test-plugin',
      hooks: { userInput: true, modelInput: false, finalOutput: true },
      strategy: {
        streamInterval: 50,
        suspectedRiskAction: ModerationRiskActionEnum.blockAndLog,
        serviceExceptionAction: ModerationExceptionActionEnum.pass
      }
    });

    const { req, res: policyRes } = createPolicyContext({ method: 'GET' });
    const result = await policyHandler(req, policyRes);

    expect(result.enabled).toBe(true);
    expect(result.activePluginId).toBe('test-plugin');
  });

  it('handles POST request and updates policy', async () => {
    const policy: SystemModerationPolicyReadType = {
      enabled: false,
      activePluginId: undefined,
      hooks: { userInput: true, modelInput: false, finalOutput: true },
      strategy: {
        ...DefaultSystemModerationPolicy.strategy,
        streamInterval: 50
      }
    };
    const auditSnapshot = { prevPolicy: policy, prevEnabledPluginId: 'old-plugin' };
    const updateSpy = vi.spyOn(moderationService, 'updateModerationPolicy').mockResolvedValueOnce({
      policy,
      auditSnapshot
    });

    const { req, res: policyRes } = createPolicyContext({
      method: 'POST',
      body: {
        enabled: false,
        hooks: { userInput: true, modelInput: false, finalOutput: true },
        strategy: {
          streamInterval: 50,
          suspectedRiskAction: ModerationRiskActionEnum.blockAndLog,
          serviceExceptionAction: ModerationExceptionActionEnum.pass
        }
      }
    });
    const result = await policyHandler(req, policyRes);

    expect(updateSpy).toHaveBeenCalled();
    expect(mocks.recordModerationPolicyAudit).toHaveBeenCalledWith({
      operator: { tmbId: 'tmb-1', userId: 'user-1' },
      snapshot: auditSnapshot,
      nextPolicy: expect.objectContaining({ enabled: false }),
      lang: 'zh-CN'
    });
    expect(result).toEqual(policy);
  });

  it('does not audit a failed policy transaction', async () => {
    vi.mocked(moderationService.updateModerationPolicy).mockRejectedValueOnce(
      new Error('transaction aborted')
    );
    const { req, res: policyRes } = createPolicyContext({
      method: 'POST',
      body: DefaultSystemModerationPolicy
    });
    await expect(policyHandler(req, policyRes)).rejects.toThrow('transaction aborted');
    expect(mocks.recordModerationPolicyAudit).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'unknown suspectedRiskAction',
      normalizedStrategy: {
        streamInterval: 40,
        suspectedRiskAction: UNKNOWN_ENUM_VALUE,
        serviceExceptionAction: ModerationExceptionActionEnum.pass
      },
      partialUpdateStrategy: {
        streamInterval: 40,
        serviceExceptionAction: ModerationExceptionActionEnum.pass
      },
      untrustedStrategy: {
        streamInterval: 40,
        suspectedRiskAction: 'future_risk_action',
        serviceExceptionAction: ModerationExceptionActionEnum.pass
      }
    },
    {
      label: 'unknown serviceExceptionAction',
      normalizedStrategy: {
        streamInterval: 40,
        suspectedRiskAction: ModerationRiskActionEnum.passAndLog,
        serviceExceptionAction: UNKNOWN_ENUM_VALUE
      },
      partialUpdateStrategy: {
        streamInterval: 40,
        suspectedRiskAction: ModerationRiskActionEnum.passAndLog
      },
      untrustedStrategy: {
        streamInterval: 40,
        suspectedRiskAction: ModerationRiskActionEnum.passAndLog,
        serviceExceptionAction: 'future_exception_action'
      }
    },
    {
      label: 'both unknown actions',
      normalizedStrategy: {
        streamInterval: 40,
        suspectedRiskAction: UNKNOWN_ENUM_VALUE,
        serviceExceptionAction: UNKNOWN_ENUM_VALUE
      },
      partialUpdateStrategy: {
        streamInterval: 40
      },
      untrustedStrategy: {
        streamInterval: 40,
        suspectedRiskAction: 'future_risk_action',
        serviceExceptionAction: 'future_exception_action'
      }
    }
  ])(
    'returns normalized unknown sentinel on GET, allows omitted untouched actions on POST, and rejects untrusted POST body for $label',
    async ({ normalizedStrategy, partialUpdateStrategy, untrustedStrategy }) => {
      const normalizedPolicy: SystemModerationPolicyReadType = {
        enabled: true,
        activePluginId: 'aliyun-moderation',
        hooks: { userInput: true, modelInput: false, finalOutput: true },
        strategy: normalizedStrategy
      };

      vi.spyOn(moderationService, 'getModerationPolicy').mockResolvedValueOnce(normalizedPolicy);
      const getCtx = createPolicyContext({ method: 'GET' });
      const getResult = await policyHandler(getCtx.req, getCtx.res);
      expect(getResult).toEqual(normalizedPolicy);

      // 显式提交原始未知动作或 'unknown' 哨兵都必须返回 400 输入校验错误
      for (const invalidStrategy of [untrustedStrategy, normalizedStrategy]) {
        const invalidCtx = createPolicyContext({
          method: 'POST',
          body: {
            enabled: false,
            activePluginId: 'aliyun-moderation',
            hooks: normalizedPolicy.hooks,
            strategy: invalidStrategy
          }
        });
        await expect(policyHandler(invalidCtx.req, invalidCtx.res)).rejects.toBeInstanceOf(
          ApiRequestInputParseError
        );
      }
      expect(moderationService.updateModerationPolicy).not.toHaveBeenCalled();
      expect(mocks.recordModerationPolicyAudit).not.toHaveBeenCalled();

      // 省略未编辑的未知动作允许保存其他字段，并原样返回归一化读结构
      const updatedPolicy: SystemModerationPolicyReadType = {
        ...normalizedPolicy,
        enabled: false
      };
      const updateSpy = vi
        .spyOn(moderationService, 'updateModerationPolicy')
        .mockResolvedValueOnce({
          policy: updatedPolicy,
          auditSnapshot: {
            prevPolicy: normalizedPolicy,
            prevEnabledPluginId: 'aliyun-moderation'
          }
        });
      const partialCtx = createPolicyContext({
        method: 'POST',
        body: {
          enabled: false,
          activePluginId: 'aliyun-moderation',
          hooks: normalizedPolicy.hooks,
          strategy: partialUpdateStrategy
        }
      });
      const postResult = await policyHandler(partialCtx.req, partialCtx.res);
      expect(updateSpy).toHaveBeenCalledWith({
        enabled: false,
        activePluginId: 'aliyun-moderation',
        hooks: normalizedPolicy.hooks,
        strategy: {
          suspectedRiskAction: undefined,
          serviceExceptionAction: undefined,
          ...partialUpdateStrategy
        }
      });
      expect(postResult).toEqual(updatedPolicy);
    }
  );
});

describe('admin moderation records handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSystemAdmin.mockResolvedValue({ tmbId: 'tmb-1', userId: 'user-1' });
    mocks.getLocale.mockReturnValue('zh-CN');
  });

  it('handles query and forwards parameters to service', async () => {
    const findSpy = vi.spyOn(moderationRecordService, 'findRecords').mockResolvedValueOnce({
      total: 1,
      list: [
        {
          _id: 'rec-1',
          stage: ModerationStageEnum.entry,
          content: 'test text',
          verdict: 'pass',
          keywords: [],
          hits: [],
          actionTaken: ModerationActionEnum.pass,
          createTime: new Date()
        }
      ]
    });

    const result = await recordsHandler(
      makeReq({
        body: {
          stage: ModerationStageEnum.entry,
          verdict: 'pass',
          offset: 0,
          pageSize: 10
        }
      }),
      res
    );

    expect(findSpy).toHaveBeenCalledWith({
      stage: 'entry',
      verdict: 'pass',
      offset: 0,
      limit: 10
    });
    expect(result.total).toBe(1);
    expect(result.list).toHaveLength(1);
  });
});
