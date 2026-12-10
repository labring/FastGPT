import { describe, expect, it } from 'vitest';

import { ModerationCheckInputSchema, ModerationResultSchema } from '@fastgpt-plugin/sdk-client';
import { UNKNOWN_ENUM_VALUE } from '../../../../common/zod/enum';
import {
  ModerationExceptionActionEnum,
  ModerationRiskActionEnum
} from '../../../../core/plugin/moderation/constants';
import {
  DefaultSystemModerationPolicy,
  ModerationPluginConfigSchema,
  SystemModerationPolicyReadSchema,
  SystemModerationPolicySchema,
  SystemModerationPolicyUpdateSchema
} from '../../../../core/plugin/moderation/type';
import {
  DeleteModerationPluginBodySchema,
  GetModerationPluginListQuerySchema,
  GetModerationRecordsBodySchema,
  GetModerationRecordsResponseSchema,
  RawModerationCheckBodySchema,
  RawModerationCheckReadResponseSchema,
  SaveModerationConfigBodySchema
} from '../../../../openapi/core/plugin/admin/moderation/api';
import { PluginPath } from '../../../../openapi/core/plugin/index';

describe('moderation admin OpenAPI contracts', () => {
  it('registers the four admin moderation routes', () => {
    expect(PluginPath['/core/plugin/admin/moderation/list']?.get).toBeDefined();
    expect(PluginPath['/core/plugin/admin/moderation/config']?.post).toBeDefined();
    expect(PluginPath['/core/plugin/admin/moderation/check']?.post).toBeDefined();
    expect(PluginPath['/core/plugin/admin/moderation/delete']?.post).toBeDefined();
    expect(PluginPath['/core/plugin/admin/moderation/policy']?.get).toBeDefined();
    expect(PluginPath['/core/plugin/admin/moderation/policy']?.post).toBeDefined();
    expect(PluginPath['/core/plugin/admin/moderation/records']?.post).toBeDefined();
  });

  it('reuses the plugin-side moderation result schema instead of redefining it', () => {
    // 标准结构只有一份：FastGPT 不重复定义 verdict / hits / label
    expect(
      ModerationResultSchema.safeParse({
        verdict: 'block',
        keywords: ['badword'],
        hits: [{ label: 'porn', providerLabel: 'Porn', score: 80, keywords: ['badword'] }],
        provider: 'baidu'
      }).success
    ).toBe(true);

    // 不在四档内的裁决必须被拒绝
    expect(
      ModerationResultSchema.safeParse({
        verdict: 'unknown',
        keywords: [],
        hits: [],
        provider: 'baidu'
      }).success
    ).toBe(false);

    // error 档是正常结果，不是失败
    expect(
      ModerationResultSchema.safeParse({
        verdict: 'error',
        keywords: [],
        hits: [],
        provider: 'baidu',
        errorMessage: 'provider timeout'
      }).success
    ).toBe(true);

    // 客户端读边界派生契约保留 SDK 字段并将未知裁决降级为 unknown
    expect(
      RawModerationCheckReadResponseSchema.parse({
        verdict: 'future_verdict',
        keywords: [],
        hits: [],
        provider: 'baidu'
      }).verdict
    ).toBe(UNKNOWN_ENUM_VALUE);
  });

  it('rejects unknown fields in the check input', () => {
    expect(ModerationCheckInputSchema.safeParse({ content: 'hello' }).success).toBe(true);
    expect(
      ModerationCheckInputSchema.safeParse({ content: 'hello', modality: 'image' }).success
    ).toBe(false);
  });

  it('validates admin request bodies', () => {
    expect(
      RawModerationCheckBodySchema.safeParse({
        pluginId: 'baidu-moderation',
        input: { content: 'hello' }
      }).success
    ).toBe(true);

    expect(SaveModerationConfigBodySchema.safeParse({ pluginId: 'baidu-moderation' }).success).toBe(
      true
    );
    expect(SaveModerationConfigBodySchema.safeParse({}).success).toBe(false);

    expect(DeleteModerationPluginBodySchema.safeParse({ pluginId: 'x' }).success).toBe(true);
    expect(GetModerationPluginListQuerySchema.safeParse({ includeDeleted: 'true' }).data).toEqual({
      includeDeleted: true
    });
    expect(GetModerationPluginListQuerySchema.safeParse({ includeDeleted: {} }).success).toBe(
      false
    );
  });

  it('keeps deleted and enabled as independent flags on the config record', () => {
    const base = { _id: '1', pluginId: 'x' };

    expect(ModerationPluginConfigSchema.safeParse({ ...base, enabled: true }).success).toBe(true);
    expect(ModerationPluginConfigSchema.safeParse({ ...base, deleted: true }).success).toBe(true);
    // 软删除的记录可以保留 enabled 原值，由 service 层负责先停用再删除
    expect(
      ModerationPluginConfigSchema.safeParse({ ...base, enabled: true, deleted: true }).success
    ).toBe(true);
  });

  it('validates moderation policy schema and defaults', () => {
    expect(DefaultSystemModerationPolicy.hooks).toEqual({
      userInput: true,
      modelInput: true,
      finalOutput: true
    });
    expect(DefaultSystemModerationPolicy.strategy.streamInterval).toBe(100);
    const parsedDefault = SystemModerationPolicySchema.parse({ hooks: {}, strategy: {} });
    expect(parsedDefault.hooks).toEqual({
      userInput: true,
      modelInput: true,
      finalOutput: true
    });
    expect(parsedDefault.strategy.streamInterval).toBe(100);
    expect(SystemModerationPolicySchema.safeParse(DefaultSystemModerationPolicy).success).toBe(
      true
    );
    expect(
      SystemModerationPolicySchema.safeParse({
        enabled: true,
        activePluginId: 'baidu-moderation',
        hooks: {
          userInput: true,
          modelInput: true,
          finalOutput: false
        },
        strategy: {
          streamInterval: 30,
          suspectedRiskAction: 'passAndLog',
          serviceExceptionAction: 'block'
        }
      }).success
    ).toBe(true);

    expect(
      GetModerationRecordsBodySchema.safeParse({
        stage: 'entry',
        verdict: 'block',
        offset: 0,
        limit: 10
      }).success
    ).toBe(true);
  });

  it('splits policy read unknown sentinel from strict write validation while preserving missing defaults and omitted updates', () => {
    expect(SystemModerationPolicyReadSchema.parse({ hooks: {}, strategy: {} })).toEqual(
      DefaultSystemModerationPolicy
    );

    const enabledPolicyWithUnknownActions = {
      enabled: true,
      activePluginId: 'baidu-moderation',
      hooks: {
        userInput: true,
        modelInput: false,
        finalOutput: true
      },
      strategy: {
        streamInterval: 40,
        suspectedRiskAction: 'future_risk_action',
        serviceExceptionAction: 'future_exception_action'
      }
    };

    expect(SystemModerationPolicyReadSchema.parse(enabledPolicyWithUnknownActions)).toEqual({
      enabled: true,
      activePluginId: 'baidu-moderation',
      hooks: {
        userInput: true,
        modelInput: false,
        finalOutput: true
      },
      strategy: {
        streamInterval: 40,
        suspectedRiskAction: UNKNOWN_ENUM_VALUE,
        serviceExceptionAction: UNKNOWN_ENUM_VALUE
      }
    });

    // 单个字段为未知动作时，保留同级合法字段与缺省字段语义（缺省 serviceExceptionAction 仍为 pass）
    expect(
      SystemModerationPolicyReadSchema.parse({
        ...enabledPolicyWithUnknownActions,
        strategy: {
          streamInterval: 40,
          suspectedRiskAction: 'future_risk_action'
        }
      }).strategy
    ).toEqual({
      streamInterval: 40,
      suspectedRiskAction: UNKNOWN_ENUM_VALUE,
      serviceExceptionAction: ModerationExceptionActionEnum.pass
    });
    expect(
      SystemModerationPolicyReadSchema.parse({
        ...enabledPolicyWithUnknownActions,
        strategy: {
          streamInterval: 40,
          suspectedRiskAction: ModerationRiskActionEnum.passAndLog,
          serviceExceptionAction: 'future_exception_action'
        }
      }).strategy
    ).toEqual({
      streamInterval: 40,
      suspectedRiskAction: ModerationRiskActionEnum.passAndLog,
      serviceExceptionAction: UNKNOWN_ENUM_VALUE
    });

    // 写路径允许省略未编辑的动作字段，但显式传入任何未知值或 'unknown' 必须严格拒绝
    expect(
      SystemModerationPolicyUpdateSchema.parse({
        enabled: false,
        activePluginId: 'baidu-moderation',
        hooks: enabledPolicyWithUnknownActions.hooks,
        strategy: { streamInterval: 40 }
      }).strategy
    ).toEqual({
      streamInterval: 40,
      suspectedRiskAction: undefined,
      serviceExceptionAction: undefined
    });
    expect(SystemModerationPolicySchema.safeParse(enabledPolicyWithUnknownActions).success).toBe(
      false
    );
    expect(
      SystemModerationPolicyUpdateSchema.safeParse(enabledPolicyWithUnknownActions).success
    ).toBe(false);
    expect(
      SystemModerationPolicyUpdateSchema.safeParse({
        ...enabledPolicyWithUnknownActions,
        strategy: {
          streamInterval: 40,
          suspectedRiskAction: UNKNOWN_ENUM_VALUE,
          serviceExceptionAction: ModerationExceptionActionEnum.pass
        }
      }).success
    ).toBe(false);
    expect(
      SystemModerationPolicyUpdateSchema.safeParse({
        ...enabledPolicyWithUnknownActions,
        strategy: {
          streamInterval: 40,
          suspectedRiskAction: ModerationRiskActionEnum.passAndLog,
          serviceExceptionAction: UNKNOWN_ENUM_VALUE
        }
      }).success
    ).toBe(false);
  });
});
