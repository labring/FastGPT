import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import {
  ChannelInfoSchema,
  ChannelStatusEnum,
  ChannelStatusReadSchema,
  ChatUpstreamProtocolSchema
} from '@fastgpt/global/core/ai/model/channel';
import {
  AIModelDocumentDataSchema,
  ModelPricingSchema,
  ReasoningEffortLevelSchema
} from '@fastgpt/global/core/ai/model/schema';
import { ChannelTypeSchema } from '@fastgpt/global/core/ai/model/scope';
import {
  ModelStatusProbeStatusEnum,
  ModelStatusProbeStatusReadSchema,
  ModelStatusProbeStatusSchema
} from '@fastgpt/global/core/ai/model/status';
import {
  BatchChannelBodySchema,
  CHANNEL_DASHBOARD_HOUR_MAX_RANGE_MS,
  CHANNEL_DASHBOARD_MINUTE_MAX_RANGE_MS,
  ChannelListItemSchema,
  CreateChannelBodySchema,
  GetAffectedModelsQuerySchema,
  GetChannelDashboardQuerySchema,
  GetChannelLogsQuerySchema,
  ListChannelsQuerySchema,
  MAX_CHANNEL_BATCH_IDS,
  MAX_CHANNEL_MODELS_PER_WRITE,
  SYSTEM_CHANNEL_DASHBOARD_DAY_MAX_RANGE_MS,
  SYSTEM_CHANNEL_LOG_MAX_RANGE_MS,
  TEAM_CHANNEL_DASHBOARD_DAY_MAX_RANGE_MS,
  TEAM_CHANNEL_LOG_MAX_RANGE_MS,
  UpdateChannelBodySchema
} from '@fastgpt/global/openapi/core/ai/model/channel/api';
import {
  CreateModelBodySchema,
  CreateModelsFromTemplatesBodySchema
} from '@fastgpt/global/openapi/core/ai/model/api';

describe('ChatUpstreamProtocolSchema', () => {
  it.each(['auto', 'responses', 'chat_completions'])(
    'preserves the explicitly selected protocol %s',
    (value) => {
      expect(ChatUpstreamProtocolSchema.parse(value)).toBe(value);
    }
  );

  it.each(['unknown', '', null, undefined, true, 1, {}, []])(
    'falls back to auto for unsupported value %j',
    (value) => {
      expect(ChatUpstreamProtocolSchema.parse(value)).toBe('auto');
    }
  );
});

describe('channel API protocol normalization', () => {
  it('normalizes invalid protocol values in create and update while preserving other configs', () => {
    const configs = { chat_upstream_protocol: { unexpected: true }, vendor_option: false };
    const created = CreateChannelBodySchema.parse({
      channelType: 'system',
      name: 'test',
      type: 1,
      key: '',
      models: [],
      configs
    });
    const updated = UpdateChannelBodySchema.parse({ id: 1, channelType: 'system', configs });
    expect(created.configs).toEqual({ chat_upstream_protocol: 'auto', vendor_option: false });
    expect(updated.configs).toEqual(created.configs);
  });

  it('keeps omitted update fields absent so unrelated edits retain the saved protocol', () => {
    expect(UpdateChannelBodySchema.parse({ id: 1, channelType: 'system' }).configs).toBeUndefined();
    expect(
      UpdateChannelBodySchema.parse({ id: 1, channelType: 'system', configs: {} }).configs
    ).toEqual({});
  });

  it('accepts incremental model and mapping deltas and rejects mixing them with full fields', () => {
    const parsed = UpdateChannelBodySchema.parse({
      id: 1,
      channelType: 'team',
      addModels: ['gpt-4o'],
      removeModels: ['legacy-model'],
      setModelMapping: { 'gpt-4o': 'upstream/gpt-4o' },
      removeModelMappingKeys: ['legacy-model']
    });
    expect(parsed).toMatchObject({
      addModels: ['gpt-4o'],
      removeModels: ['legacy-model'],
      setModelMapping: { 'gpt-4o': 'upstream/gpt-4o' },
      removeModelMappingKeys: ['legacy-model']
    });

    expect(
      UpdateChannelBodySchema.safeParse({
        id: 1,
        channelType: 'team',
        models: ['gpt-4o'],
        addModels: ['claude-3']
      }).success
    ).toBe(false);
    expect(
      UpdateChannelBodySchema.safeParse({
        id: 1,
        channelType: 'team',
        model_mapping: { 'gpt-4o': 'up' },
        removeModelMappingKeys: ['gpt-4o']
      }).success
    ).toBe(false);
  });
});

describe('AI model channel, scope, status, and schema enum boundaries', () => {
  it('normalizes unknown numeric channel statuses to ChannelStatusUnknown (0) without string fallback', () => {
    for (const valid of [
      ChannelStatusEnum.ChannelStatusUnknown,
      ChannelStatusEnum.ChannelStatusEnabled,
      ChannelStatusEnum.ChannelStatusDisabled,
      ChannelStatusEnum.ChannelStatusAutoDisabled
    ]) {
      expect(ChannelStatusReadSchema.parse(valid)).toBe(valid);
    }

    for (const invalid of [99, -1, '1', 'ChannelStatusEnabled', null, undefined]) {
      expect(ChannelStatusReadSchema.parse(invalid)).toBe(ChannelStatusEnum.ChannelStatusUnknown);
    }

    expect(
      ChannelInfoSchema.parse({
        id: 1,
        name: 'openai',
        type: 1,
        key: '',
        models: [],
        status: 99
      }).status
    ).toBe(ChannelStatusEnum.ChannelStatusUnknown);

    expect(
      ChannelListItemSchema.parse({
        id: 1,
        name: 'openai',
        type: 1,
        status: 99,
        models: [],
        relatedModelCount: 0
      }).status
    ).toBe(ChannelStatusEnum.ChannelStatusUnknown);
  });

  it('strictly validates ChannelTypeSchema, log codeType filter, and channel dashboard timespan', () => {
    expect(ChannelTypeSchema.parse('system')).toBe('system');
    expect(ChannelTypeSchema.parse('team')).toBe('team');
    for (const invalid of ['org', '', null, undefined]) {
      expect(ChannelTypeSchema.safeParse(invalid).success).toBe(false);
    }
    expect(ListChannelsQuerySchema.parse({}).channelType).toBeUndefined();
    expect(ListChannelsQuerySchema.safeParse({ channelType: 'org' }).success).toBe(false);

    const baseLogQuery = {
      channelType: 'team',
      startTimestamp: 1787500800000,
      endTimestamp: 1787673599999,
      pageSize: 20
    };
    expect(GetChannelLogsQuerySchema.parse(baseLogQuery).codeType).toBeUndefined();
    expect(GetChannelLogsQuerySchema.parse({ ...baseLogQuery, codeType: 'error' }).codeType).toBe(
      'error'
    );
    for (const invalidCodeType of ['future_filter', '', null]) {
      expect(
        GetChannelLogsQuerySchema.safeParse({ ...baseLogQuery, codeType: invalidCodeType }).success
      ).toBe(false);
    }

    const baseDashboardQuery = {
      channelType: 'system',
      timezone: 'Asia/Shanghai'
    };
    expect(
      GetChannelDashboardQuerySchema.parse({ ...baseDashboardQuery, timespan: 'hour' }).timespan
    ).toBe('hour');
    for (const invalidTimespan of ['week', '', undefined]) {
      expect(
        GetChannelDashboardQuerySchema.safeParse({
          ...baseDashboardQuery,
          timespan: invalidTimespan
        }).success
      ).toBe(false);
    }
  });

  it('splits ModelStatusProbeStatus strict write validation from unknown read fallback', () => {
    expect(ModelStatusProbeStatusSchema.parse(ModelStatusProbeStatusEnum.green)).toBe(
      ModelStatusProbeStatusEnum.green
    );
    expect(ModelStatusProbeStatusSchema.safeParse('blue').success).toBe(false);
    expect(ModelStatusProbeStatusSchema.safeParse(UNKNOWN_ENUM_VALUE).success).toBe(false);

    expect(ModelStatusProbeStatusReadSchema.parse(ModelStatusProbeStatusEnum.yellow)).toBe(
      ModelStatusProbeStatusEnum.yellow
    );
    for (const invalid of ['blue', '', null, undefined, 1]) {
      expect(ModelStatusProbeStatusReadSchema.parse(invalid)).toBe(UNKNOWN_ENUM_VALUE);
    }
  });

  it('keeps model schema reasoningEffort, pricing type, and scope strict while preserving omitted scope default', () => {
    expect(ReasoningEffortLevelSchema.parse('medium')).toBe('medium');
    expect(ReasoningEffortLevelSchema.safeParse('ultra').success).toBe(false);

    expect(ModelPricingSchema.parse({ type: 'duration', unitPrice: 1 }).type).toBe('duration');
    expect(ModelPricingSchema.safeParse({ type: 'per_call', unitPrice: 1 }).success).toBe(false);

    const baseLlm = {
      type: ModelTypeEnum.llm,
      provider: 'OpenAI',
      model: 'gpt-5',
      name: 'GPT-5',
      config: { maxContext: 128000, maxResponse: 16000, quoteMaxToken: 100000 }
    };
    expect(AIModelDocumentDataSchema.parse(baseLlm).scope).toBe(ModelScopeEnum.system);
    expect(AIModelDocumentDataSchema.parse({ ...baseLlm, scope: ModelScopeEnum.team }).scope).toBe(
      ModelScopeEnum.team
    );
    for (const invalidScope of ['org', 'unknown', '', null, 1]) {
      expect(AIModelDocumentDataSchema.safeParse({ ...baseLlm, scope: invalidScope }).success).toBe(
        false
      );
    }
  });

  it('enforces write payload size caps on channel and model binding APIs while keeping read schemas tolerant', () => {
    const baseChannel = {
      channelType: 'team' as const,
      name: 'ch-ok',
      type: 1,
      key: 'sk-ok',
      models: ['gpt-4o']
    };
    const oversizedModels = Array.from(
      { length: MAX_CHANNEL_MODELS_PER_WRITE + 1 },
      (_, i) => `m-${i}`
    );
    const oversizedMapping = Object.fromEntries(oversizedModels.map((m) => [m, `up/${m}`]));

    expect(
      CreateChannelBodySchema.safeParse({ ...baseChannel, name: 'a'.repeat(129) }).success
    ).toBe(false);
    expect(
      CreateChannelBodySchema.safeParse({
        ...baseChannel,
        base_url: 'https://a.com/' + 'x'.repeat(500)
      }).success
    ).toBe(false);
    expect(
      CreateChannelBodySchema.safeParse({ ...baseChannel, models: oversizedModels }).success
    ).toBe(false);
    expect(
      CreateChannelBodySchema.safeParse({ ...baseChannel, model_mapping: oversizedMapping }).success
    ).toBe(false);
    expect(
      CreateChannelBodySchema.safeParse({
        ...baseChannel,
        sets: Array.from({ length: 51 }, (_, i) => `s-${i}`)
      }).success
    ).toBe(false);
    expect(
      UpdateChannelBodySchema.safeParse({ id: 1, channelType: 'team', addModels: oversizedModels })
        .success
    ).toBe(false);

    // 读取侧保持宽松，不破坏已存在的历史大渠道
    expect(
      ChannelInfoSchema.safeParse({
        id: 1,
        name: 'a'.repeat(200),
        type: 1,
        key: '',
        models: oversizedModels,
        status: 1
      }).success
    ).toBe(true);

    const oversizedIds = Array.from({ length: MAX_CHANNEL_BATCH_IDS + 1 }, (_, i) => i + 1);
    expect(
      BatchChannelBodySchema.safeParse({
        action: 'delete',
        ids: oversizedIds,
        channelType: 'team'
      }).success
    ).toBe(false);
    expect(
      BatchChannelBodySchema.safeParse({
        action: 'status',
        ids: oversizedIds,
        status: 2,
        channelType: 'team'
      }).success
    ).toBe(false);
    expect(
      GetAffectedModelsQuerySchema.safeParse({
        ids: oversizedIds,
        channelType: 'team'
      }).success
    ).toBe(false);

    expect(
      CreateModelBodySchema.safeParse({
        channelType: 'team',
        channelIds: oversizedIds,
        modelData: {
          type: ModelTypeEnum.llm,
          provider: 'OpenAI',
          model: 'gpt-5',
          name: 'GPT-5',
          config: { maxContext: 128000, maxResponse: 16000, quoteMaxToken: 100000 }
        }
      }).success
    ).toBe(false);
    expect(
      CreateModelsFromTemplatesBodySchema.safeParse({
        channelType: 'team',
        channelIds: oversizedIds,
        templates: [{ type: ModelTypeEnum.llm, model: 'gpt-5' }]
      }).success
    ).toBe(false);
  });
});

describe('channel observability query time-range bounds', () => {
  const baseStart = 1787500800000;

  const expectValidationIssue = (
    result: {
      success: boolean;
      error?: { issues: Array<{ path: PropertyKey[]; message: string }> };
    },
    expected: { path: PropertyKey[]; message: string | RegExp }
  ) => {
    expect(result.success).toBe(false);
    if (result.success || !result.error) return;
    expect(result.error.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: expected.path,
          message:
            typeof expected.message === 'string'
              ? expected.message
              : expect.stringMatching(expected.message)
        })
      ])
    );
  };

  describe('GetChannelLogsQuerySchema', () => {
    it.each([
      { channelType: 'team' as const, maxRangeMs: TEAM_CHANNEL_LOG_MAX_RANGE_MS },
      { channelType: 'system' as const, maxRangeMs: SYSTEM_CHANNEL_LOG_MAX_RANGE_MS }
    ])(
      'accepts equal and exact max-range timestamps for $channelType logs',
      ({ channelType, maxRangeMs }) => {
        expect(
          GetChannelLogsQuerySchema.parse({
            channelType,
            startTimestamp: baseStart,
            endTimestamp: baseStart,
            pageSize: 20
          })
        ).toMatchObject({ startTimestamp: baseStart, endTimestamp: baseStart });

        expect(
          GetChannelLogsQuerySchema.parse({
            channelType,
            startTimestamp: baseStart,
            endTimestamp: baseStart + maxRangeMs,
            pageSize: 20
          })
        ).toMatchObject({
          startTimestamp: baseStart,
          endTimestamp: baseStart + maxRangeMs
        });
      }
    );

    it.each([
      {
        channelType: 'team' as const,
        maxRangeMs: TEAM_CHANNEL_LOG_MAX_RANGE_MS,
        expectedMessage: 'Query time range cannot exceed 7 days for team channel logs'
      },
      {
        channelType: 'system' as const,
        maxRangeMs: SYSTEM_CHANNEL_LOG_MAX_RANGE_MS,
        expectedMessage: 'Query time range cannot exceed 31 days for system channel logs'
      }
    ])(
      'rejects $channelType log queries exceeding max range by 1ms',
      ({ channelType, maxRangeMs, expectedMessage }) => {
        const result = GetChannelLogsQuerySchema.safeParse({
          channelType,
          startTimestamp: baseStart,
          endTimestamp: baseStart + maxRangeMs + 1,
          pageSize: 20
        });
        expectValidationIssue(result, {
          path: ['endTimestamp'],
          message: expectedMessage
        });
      }
    );

    it.each(['team', 'system'] as const)(
      'rejects reversed, negative, zero, and half-zero timestamps for %s logs',
      (channelType) => {
        expectValidationIssue(
          GetChannelLogsQuerySchema.safeParse({
            channelType,
            startTimestamp: baseStart + 1000,
            endTimestamp: baseStart,
            pageSize: 20
          }),
          {
            path: ['endTimestamp'],
            message: 'endTimestamp must be greater than or equal to startTimestamp'
          }
        );

        expectValidationIssue(
          GetChannelLogsQuerySchema.safeParse({
            channelType,
            startTimestamp: -1,
            endTimestamp: baseStart,
            pageSize: 20
          }),
          { path: ['startTimestamp'], message: />=0|>=1000000000000/ }
        );

        expectValidationIssue(
          GetChannelLogsQuerySchema.safeParse({
            channelType,
            startTimestamp: baseStart,
            endTimestamp: -1,
            pageSize: 20
          }),
          { path: ['endTimestamp'], message: />=0|>=1000000000000/ }
        );

        const bothZero = GetChannelLogsQuerySchema.safeParse({
          channelType,
          startTimestamp: 0,
          endTimestamp: 0,
          pageSize: 20
        });
        expectValidationIssue(bothZero, { path: ['startTimestamp'], message: />=1000000000000/ });
        expectValidationIssue(bothZero, { path: ['endTimestamp'], message: />=1000000000000/ });

        expectValidationIssue(
          GetChannelLogsQuerySchema.safeParse({
            channelType,
            startTimestamp: 0,
            endTimestamp: baseStart,
            pageSize: 20
          }),
          { path: ['startTimestamp'], message: />=1000000000000/ }
        );

        expectValidationIssue(
          GetChannelLogsQuerySchema.safeParse({
            channelType,
            startTimestamp: baseStart,
            endTimestamp: 0,
            pageSize: 20
          }),
          { path: ['endTimestamp'], message: />=1000000000000/ }
        );
      }
    );

    it('rejects 10-digit second and 16-digit microsecond timestamps while enforcing millisecond limits on equivalent spans', () => {
      // 9 天跨度在秒级下仅差 777_600，必须因非 13 位毫秒被拒；换算为毫秒后按作用域上限（team 7d 拒 / system 31d 放）处理。
      const nineDayStartSec = 1_787_500_800;
      const nineDayEndSec = 1_788_278_400;
      for (const channelType of ['team', 'system'] as const) {
        const secResult = GetChannelLogsQuerySchema.safeParse({
          channelType,
          startTimestamp: nineDayStartSec,
          endTimestamp: nineDayEndSec,
          pageSize: 20
        });
        expectValidationIssue(secResult, { path: ['startTimestamp'], message: />=1000000000000/ });
        expectValidationIssue(secResult, { path: ['endTimestamp'], message: />=1000000000000/ });

        const microResult = GetChannelLogsQuerySchema.safeParse({
          channelType,
          startTimestamp: nineDayStartSec * 1_000_000,
          endTimestamp: (nineDayStartSec + 60) * 1_000_000,
          pageSize: 20
        });
        expectValidationIssue(microResult, {
          path: ['startTimestamp'],
          message: /<=9999999999999/
        });
        expectValidationIssue(microResult, {
          path: ['endTimestamp'],
          message: /<=9999999999999/
        });
      }

      expectValidationIssue(
        GetChannelLogsQuerySchema.safeParse({
          channelType: 'team',
          startTimestamp: nineDayStartSec * 1000,
          endTimestamp: nineDayEndSec * 1000,
          pageSize: 20
        }),
        {
          path: ['endTimestamp'],
          message: 'Query time range cannot exceed 7 days for team channel logs'
        }
      );

      expect(
        GetChannelLogsQuerySchema.parse({
          channelType: 'system',
          startTimestamp: nineDayStartSec * 1000,
          endTimestamp: nineDayEndSec * 1000,
          offset: 40,
          pageSize: 20
        })
      ).toMatchObject({
        startTimestamp: nineDayStartSec * 1000,
        endTimestamp: nineDayEndSec * 1000,
        offset: 40,
        pageSize: 20
      });

      expectValidationIssue(
        GetChannelLogsQuerySchema.safeParse({
          channelType: 'system',
          startTimestamp: nineDayStartSec * 1000,
          endTimestamp: nineDayEndSec * 1000,
          offset: 15,
          pageSize: 20
        }),
        {
          path: ['offset'],
          message: 'offset must be a multiple of pageSize'
        }
      );
    });
  });

  describe('GetChannelDashboardQuerySchema', () => {
    const baseDashboard = { timezone: 'Asia/Shanghai' };

    it.each(['hour', 'day'] as const)(
      'allows omitting both timestamps for system %s dashboard queries',
      (timespan) => {
        const parsed = GetChannelDashboardQuerySchema.parse({
          ...baseDashboard,
          channelType: 'system',
          timespan
        });
        expect(parsed.startTimestamp).toBeUndefined();
        expect(parsed.endTimestamp).toBeUndefined();
      }
    );

    it.each([
      {
        channelType: 'team' as const,
        timespan: 'minute' as const,
        maxRangeMs: CHANNEL_DASHBOARD_MINUTE_MAX_RANGE_MS,
        days: 2
      },
      {
        channelType: 'system' as const,
        timespan: 'minute' as const,
        maxRangeMs: CHANNEL_DASHBOARD_MINUTE_MAX_RANGE_MS,
        days: 2
      },
      {
        channelType: 'team' as const,
        timespan: 'hour' as const,
        maxRangeMs: CHANNEL_DASHBOARD_HOUR_MAX_RANGE_MS,
        days: 8
      },
      {
        channelType: 'system' as const,
        timespan: 'hour' as const,
        maxRangeMs: CHANNEL_DASHBOARD_HOUR_MAX_RANGE_MS,
        days: 8
      },
      {
        channelType: 'team' as const,
        timespan: 'day' as const,
        maxRangeMs: TEAM_CHANNEL_DASHBOARD_DAY_MAX_RANGE_MS,
        days: 90
      },
      {
        channelType: 'system' as const,
        timespan: 'day' as const,
        maxRangeMs: SYSTEM_CHANNEL_DASHBOARD_DAY_MAX_RANGE_MS,
        days: 366
      }
    ])(
      'accepts equal and exact $days-day window and rejects +1ms for $channelType/$timespan dashboard',
      ({ channelType, timespan, maxRangeMs, days }) => {
        expect(
          GetChannelDashboardQuerySchema.parse({
            ...baseDashboard,
            channelType,
            timespan,
            startTimestamp: baseStart,
            endTimestamp: baseStart
          })
        ).toMatchObject({ startTimestamp: baseStart, endTimestamp: baseStart });

        expect(
          GetChannelDashboardQuerySchema.parse({
            ...baseDashboard,
            channelType,
            timespan,
            startTimestamp: baseStart,
            endTimestamp: baseStart + maxRangeMs
          })
        ).toMatchObject({
          startTimestamp: baseStart,
          endTimestamp: baseStart + maxRangeMs
        });

        expectValidationIssue(
          GetChannelDashboardQuerySchema.safeParse({
            ...baseDashboard,
            channelType,
            timespan,
            startTimestamp: baseStart,
            endTimestamp: baseStart + maxRangeMs + 1
          }),
          {
            path: ['endTimestamp'],
            message: `Query time range cannot exceed ${days} days for ${channelType} channel dashboard (${timespan})`
          }
        );
      }
    );

    it('requires paired positive timestamps for team scope and minute timespan, and rejects half-missing, reversed, zero, or negative bounds', () => {
      for (const timespan of ['minute', 'hour', 'day'] as const) {
        expectValidationIssue(
          GetChannelDashboardQuerySchema.safeParse({
            ...baseDashboard,
            channelType: 'team',
            timespan
          }),
          {
            path: ['startTimestamp'],
            message: 'startTimestamp and endTimestamp are required for team channel dashboard'
          }
        );
      }

      expectValidationIssue(
        GetChannelDashboardQuerySchema.safeParse({
          ...baseDashboard,
          channelType: 'system',
          timespan: 'minute'
        }),
        {
          path: ['startTimestamp'],
          message: 'startTimestamp and endTimestamp are required when timespan is minute'
        }
      );

      expectValidationIssue(
        GetChannelDashboardQuerySchema.safeParse({
          ...baseDashboard,
          channelType: 'system',
          timespan: 'hour',
          startTimestamp: baseStart
        }),
        {
          path: ['endTimestamp'],
          message: 'startTimestamp and endTimestamp must be provided together'
        }
      );

      expectValidationIssue(
        GetChannelDashboardQuerySchema.safeParse({
          ...baseDashboard,
          channelType: 'system',
          timespan: 'hour',
          endTimestamp: baseStart
        }),
        {
          path: ['startTimestamp'],
          message: 'startTimestamp and endTimestamp must be provided together'
        }
      );

      expectValidationIssue(
        GetChannelDashboardQuerySchema.safeParse({
          ...baseDashboard,
          channelType: 'team',
          timespan: 'hour',
          startTimestamp: baseStart + 1000,
          endTimestamp: baseStart
        }),
        {
          path: ['endTimestamp'],
          message: 'endTimestamp must be greater than or equal to startTimestamp'
        }
      );

      expectValidationIssue(
        GetChannelDashboardQuerySchema.safeParse({
          ...baseDashboard,
          channelType: 'system',
          timespan: 'hour',
          startTimestamp: 0,
          endTimestamp: baseStart
        }),
        { path: ['startTimestamp'], message: />=1000000000000/ }
      );

      expectValidationIssue(
        GetChannelDashboardQuerySchema.safeParse({
          ...baseDashboard,
          channelType: 'team',
          timespan: 'hour',
          startTimestamp: -10,
          endTimestamp: baseStart
        }),
        { path: ['startTimestamp'], message: />=0|>=1000000000000/ }
      );
    });

    it('rejects 10-digit second and 16-digit microsecond dashboard timestamps while enforcing limits on equivalent millisecond spans', () => {
      // 9 天跨度在秒级下为 777_600（小于 8 天毫秒），必须先被 13 位毫秒约束拦截；等价毫秒在 team/hour 下因超过 8 天被拒，在 team/day 下放行。
      const nineDayStartSec = 1_787_500_800;
      const nineDayEndSec = 1_788_278_400;

      const secResult = GetChannelDashboardQuerySchema.safeParse({
        ...baseDashboard,
        channelType: 'team',
        timespan: 'hour',
        startTimestamp: nineDayStartSec,
        endTimestamp: nineDayEndSec
      });
      expectValidationIssue(secResult, { path: ['startTimestamp'], message: />=1000000000000/ });
      expectValidationIssue(secResult, { path: ['endTimestamp'], message: />=1000000000000/ });

      const microResult = GetChannelDashboardQuerySchema.safeParse({
        ...baseDashboard,
        channelType: 'system',
        timespan: 'day',
        startTimestamp: nineDayStartSec * 1_000_000,
        endTimestamp: (nineDayStartSec + 60) * 1_000_000
      });
      expectValidationIssue(microResult, {
        path: ['startTimestamp'],
        message: /<=9999999999999/
      });
      expectValidationIssue(microResult, {
        path: ['endTimestamp'],
        message: /<=9999999999999/
      });

      expectValidationIssue(
        GetChannelDashboardQuerySchema.safeParse({
          ...baseDashboard,
          channelType: 'team',
          timespan: 'hour',
          startTimestamp: nineDayStartSec * 1000,
          endTimestamp: nineDayEndSec * 1000
        }),
        {
          path: ['endTimestamp'],
          message: 'Query time range cannot exceed 8 days for team channel dashboard (hour)'
        }
      );

      expect(
        GetChannelDashboardQuerySchema.parse({
          ...baseDashboard,
          channelType: 'team',
          timespan: 'day',
          startTimestamp: nineDayStartSec * 1000,
          endTimestamp: nineDayEndSec * 1000
        })
      ).toMatchObject({
        startTimestamp: nineDayStartSec * 1000,
        endTimestamp: nineDayEndSec * 1000
      });
    });
  });
});
