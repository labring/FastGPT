import '@test/mocks/common/redis';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { asRedisLogicalKey, redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { teamQpmCache } from '@fastgpt/dal/redis/caches/teamQpm';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { isNonRetryableModelError } from '@fastgpt/global/common/error/model';
import { resolveSystemInstanceConfig } from '@fastgpt/global/common/system/config/schema';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type {
  EmbeddingModelDataType,
  LLMModelDataType,
  RerankModelDataType,
  STTModelDataType,
  TTSModelDataType
} from '@fastgpt/global/core/ai/model/schema';
import type {
  TeamSubscriptionDTO,
  TeamSubscriptionRepository
} from '@fastgpt/dal/db/repos/teamSubscription/repo.type';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => vi.resetModules());
vi.unmock('@fastgpt/service/core/ai/embedding');
vi.unmock('@fastgpt/service/core/ai/embedding/index');

const fixture = vi.hoisted(() => ({
  plans: new Map<string, TeamSubscriptionDTO[]>(),
  reads: vi.fn(),
  created: vi.fn(),
  readError: null as Error | null,
  chatCreate: vi.fn(),
  embeddingsCreate: vi.fn(),
  speechCreate: vi.fn(),
  httpPost: vi.fn()
}));

vi.mock('@fastgpt/dal/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/redis/caches')>();
  return { ...actual, rateLimitCache: new actual.RateLimitCache({ now: () => Date.now() }) };
});

vi.mock('@fastgpt/service/common/string/tiktoken/index', () => ({
  countPromptTokens: vi.fn(async (text: string) => text.length),
  countPromptTokensBatch: vi.fn(async (texts: string[]) => texts.map((text) => text.length))
}));

vi.mock('@fastgpt/service/core/ai/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/core/ai/config')>();
  return {
    ...actual,
    getAIApi: () => ({
      ai: {
        chat: { completions: { create: fixture.chatCreate } },
        embeddings: { create: fixture.embeddingsCreate },
        audio: { speech: { create: fixture.speechCreate } }
      },
      requestMeta: { baseUrl: 'https://mock.upstream/v1', usedUserOpenAIKey: false }
    }),
    getModelAxiosConfig: () => ({
      url: 'https://mock.upstream/v1/mock',
      headers: {}
    }),
    getModelRequestClient: () => ({
      post: fixture.httpPost
    })
  };
});

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [
    { createDalRepoContainerMock },
    { TeamSubscriptionStandardLevelSchema, TeamSubscriptionTypeSchema },
    { optionalFallbackEnum },
    { SubModeEnum },
    { createEntityId: genEntityId },
    actual
  ] = await Promise.all([
    import('../../../utils/dalRepoMock'),
    import('@fastgpt/dal/db/repos/teamSubscription/repo.type'),
    import('@fastgpt/global/common/zod/enum'),
    import('@fastgpt/global/support/wallet/sub/constants'),
    import('@fastgpt/global/common/string/entityId'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const optionalSubModeSchema = optionalFallbackEnum(SubModeEnum);
  return createDalRepoContainerMock<Partial<TeamSubscriptionRepository>>({
    actual,
    tokenName: 'TeamSubscriptionRepository',
    overrides: {
      listByTeam: async ({ teamId }) => {
        fixture.reads(teamId);
        if (fixture.readError) {
          throw fixture.readError;
        }
        return fixture.plans.get(teamId) ?? [];
      },
      findByTeamAndStandardLevel: async ({ teamId, level }) =>
        (fixture.plans.get(teamId) ?? []).find((plan) => plan.currentSubLevel === level) ?? null,
      create: async ({ data }) => {
        const currentMode = optionalSubModeSchema.parse(data.currentMode);
        const nextMode = optionalSubModeSchema.parse(data.nextMode);
        const currentSubLevel = TeamSubscriptionStandardLevelSchema.optional().parse(
          data.currentSubLevel
        );
        const nextSubLevel = TeamSubscriptionStandardLevelSchema.optional().parse(
          data.nextSubLevel
        );
        const created: TeamSubscriptionDTO = {
          _id: data._id ?? genEntityId(),
          teamId: data.teamId,
          type: TeamSubscriptionTypeSchema.parse(data.type),
          startTime: data.startTime ?? new Date(),
          expiredTime: data.expiredTime,
          ...(currentMode !== undefined ? { currentMode } : {}),
          ...(nextMode !== undefined ? { nextMode } : {}),
          ...(currentSubLevel !== undefined ? { currentSubLevel } : {}),
          ...(nextSubLevel !== undefined ? { nextSubLevel } : {}),
          ...(data.totalPoints !== undefined ? { totalPoints: data.totalPoints } : {}),
          ...(data.surplusPoints !== undefined ? { surplusPoints: data.surplusPoints } : {})
        };
        fixture.plans.set(data.teamId, [...(fixture.plans.get(data.teamId) ?? []), created]);
        fixture.created(data.teamId);
        return created;
      }
    }
  });
});

import { requestSpeech } from '@fastgpt/service/core/ai/audio/speech';
import { aiTranscriptions } from '@fastgpt/service/core/ai/audio/transcriptions';
import { getVectors } from '@fastgpt/service/core/ai/embedding';
import { isModelRequestError } from '@fastgpt/service/core/ai/error';
import { createChatCompletion } from '@fastgpt/service/core/ai/llm/request/createChatCompletion';
import { assertTeamModelRuntimeLimit } from '@fastgpt/service/core/ai/model/rateLimit';
import { reRankRecall } from '@fastgpt/service/core/ai/rerank';
import { teamQPM } from '@fastgpt/service/support/wallet/sub/utils';

const basePlanTemplate = {
  price: 0,
  totalPoints: 100,
  maxTeamMember: 1,
  maxAppAmount: 1,
  maxDatasetAmount: 1,
  maxDatasetSize: 1,
  chatHistoryStoreDuration: 1,
  requestsPerMinute: 30
};

const ownedTeams: string[] = [];
const newTeam = () => {
  const teamId = randomUUID().replace(/-/g, '').slice(0, 24);
  ownedTeams.push(teamId);
  return teamId;
};

const makeTeamModel = (teamId: string, model = 'gpt-4o-mini') => ({
  scope: ModelScopeEnum.team,
  teamId,
  model
});

const makeLLMModel = (teamId: string): LLMModelDataType => ({
  modelId: 'llm-id',
  model: 'team-llm',
  name: 'Team LLM',
  provider: 'OpenAI',
  type: ModelTypeEnum.llm,
  scope: ModelScopeEnum.team,
  teamId,
  isActive: true,
  config: {
    maxContext: 8000,
    maxResponse: 2000,
    quoteMaxToken: 4000
  }
});

const makeEmbeddingModel = (teamId: string, batchSize = 1): EmbeddingModelDataType => ({
  modelId: 'embed-id',
  model: 'team-embed',
  name: 'Team Embed',
  provider: 'OpenAI',
  type: ModelTypeEnum.embedding,
  scope: ModelScopeEnum.team,
  teamId,
  isActive: true,
  config: {
    defaultToken: 512,
    maxToken: 3000,
    weight: 100,
    batchSize
  }
});

const makeRerankModel = (teamId: string): RerankModelDataType => ({
  modelId: 'rerank-id',
  model: 'team-rerank',
  name: 'Team Rerank',
  provider: 'OpenAI',
  type: ModelTypeEnum.rerank,
  scope: ModelScopeEnum.team,
  teamId,
  isActive: true,
  config: {
    maxToken: 4000
  }
});

const makeTTSModel = (teamId: string): TTSModelDataType => ({
  modelId: 'tts-id',
  model: 'team-tts',
  name: 'Team TTS',
  provider: 'OpenAI',
  type: ModelTypeEnum.tts,
  scope: ModelScopeEnum.team,
  teamId,
  isActive: true,
  config: {
    voices: [{ label: 'alloy', value: 'alloy' }]
  }
});

const makeSTTModel = (teamId: string): STTModelDataType => ({
  modelId: 'stt-id',
  model: 'team-stt',
  name: 'Team STT',
  provider: 'OpenAI',
  type: ModelTypeEnum.stt,
  scope: ModelScopeEnum.team,
  teamId,
  isActive: true,
  config: {}
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
  vi.clearAllMocks();
  fixture.plans.clear();
  fixture.readError = null;
  vi.stubGlobal('systemInstanceConfig', resolveSystemInstanceConfig({}));
});

afterEach(async () => {
  for (const teamId of ownedTeams.splice(0)) {
    await teamQPM.clearTeamQPMLimitCache(teamId);
    for (const key of [
      `rate-limit:team:model-qpm:team:${teamId}`,
      `cache:team_point_total:${teamId}`,
      `cache:team_point_surplus:${teamId}`
    ]) {
      await redisCacheAdapter.delete(asRedisLogicalKey(key));
    }
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('assertTeamModelRuntimeLimit', () => {
  it('skips system models, user OpenAI keys, and instances without commercial plans', async () => {
    const teamId = newTeam();
    global.systemInstanceConfig!.commercial.subPlans = {
      standard: {
        free: { ...basePlanTemplate, teamModelRequestsPerMinute: 0 }
      }
    };

    await expect(
      assertTeamModelRuntimeLimit({
        model: { scope: ModelScopeEnum.system, teamId, model: 'gpt-4o' }
      })
    ).resolves.toBeUndefined();
    await expect(
      assertTeamModelRuntimeLimit({
        model: makeTeamModel(teamId),
        userKey: { key: 'sk-user-key', baseUrl: '' }
      })
    ).resolves.toBeUndefined();
    expect(fixture.reads).not.toHaveBeenCalled();

    global.systemInstanceConfig!.commercial.subPlans = undefined;
    await expect(
      assertTeamModelRuntimeLimit({ model: makeTeamModel(teamId) })
    ).resolves.toBeUndefined();
    expect(await teamQpmCache.getCachedTeamModelPlan(teamId)).toBeNull();
  });

  it('rejects team models with non-retryable 403 when commercial plans leave teamModelRequestsPerMinute unset or 0', async () => {
    for (const configuredLimit of [undefined, 0]) {
      const teamId = newTeam();
      global.systemInstanceConfig!.commercial.subPlans = {
        standard: {
          free: {
            ...basePlanTemplate,
            ...(configuredLimit !== undefined
              ? { teamModelRequestsPerMinute: configuredLimit }
              : {})
          }
        }
      };

      const err = await assertTeamModelRuntimeLimit({ model: makeTeamModel(teamId) }).catch(
        (e: unknown) => e
      );
      expect(isModelRequestError(err)).toBe(true);
      expect(err).toMatchObject({
        message: ModelErrEnum.teamModelNotSupport,
        errorCode: ModelErrEnum.teamModelNotSupport,
        category: 'permissionDenied',
        retryable: false,
        upstreamStatus: 403
      });
      expect(isNonRetryableModelError(err)).toBe(true);
      expect(await teamQpmCache.getCachedTeamModelPlan(teamId)).toEqual({
        level: 'free',
        override: null
      });
    }
  });

  it('enforces team-scoped 60s QPM with case normalization, team isolation, and window recovery', async () => {
    const teamA = newTeam();
    const teamB = newTeam();
    global.systemInstanceConfig!.commercial.subPlans = {
      standard: {
        free: { ...basePlanTemplate, teamModelRequestsPerMinute: 2 }
      }
    };

    await expect(
      assertTeamModelRuntimeLimit({ model: makeTeamModel(teamA, 'llm-a') })
    ).resolves.toBeUndefined();
    await expect(
      assertTeamModelRuntimeLimit({ model: makeTeamModel(teamA.toUpperCase(), 'embed-a') })
    ).resolves.toBeUndefined();

    const rateErr = await assertTeamModelRuntimeLimit({
      model: makeTeamModel(teamA, 'rerank-a')
    }).catch((e: unknown) => e);
    expect(isModelRequestError(rateErr)).toBe(true);
    expect(rateErr).toMatchObject({
      message: ModelErrEnum.rateLimited,
      errorCode: ModelErrEnum.rateLimited,
      category: 'rateLimited',
      retryable: true,
      upstreamStatus: 429
    });
    expect(isNonRetryableModelError(rateErr)).toBe(false);
    expect((rateErr as { retryAfterMs?: number }).retryAfterMs).toBeGreaterThanOrEqual(1000);

    // 另一团队配额完全独立。
    await expect(
      assertTeamModelRuntimeLimit({ model: makeTeamModel(teamB, 'llm-b') })
    ).resolves.toBeUndefined();

    // 窗口未过期前仍拒绝，推进 60s 后恢复放行。
    vi.setSystemTime(Date.now() + 59_000);
    await expect(
      assertTeamModelRuntimeLimit({ model: makeTeamModel(teamA) })
    ).rejects.toMatchObject({ errorCode: ModelErrEnum.rateLimited });

    vi.setSystemTime(Date.now() + 1001);
    await expect(
      assertTeamModelRuntimeLimit({ model: makeTeamModel(teamA) })
    ).resolves.toBeUndefined();
  });

  it('fails closed with retryable 503 when authoritative plan lookup fails, and only fails open on Redis counter errors after plan approval', async () => {
    const teamId = newTeam();
    global.systemInstanceConfig!.commercial.subPlans = {
      standard: {
        free: { ...basePlanTemplate, teamModelRequestsPerMinute: 0 }
      }
    };
    fixture.readError = new Error('MongoDB primary unreachable');

    const dbErr = await assertTeamModelRuntimeLimit({ model: makeTeamModel(teamId) }).catch(
      (e: unknown) => e
    );
    expect(isModelRequestError(dbErr)).toBe(true);
    expect(dbErr).toMatchObject({
      message: ModelErrEnum.serviceUnavailable,
      errorCode: ModelErrEnum.serviceUnavailable,
      category: 'upstreamUnavailable',
      retryable: true,
      upstreamStatus: 503
    });

    // 套餐已确认支持后，仅 Redis 限流计数异常按 fail-open 放行。
    fixture.readError = null;
    global.systemInstanceConfig!.commercial.subPlans.standard!.free!.teamModelRequestsPerMinute = 1;
    const spy = vi
      .spyOn(redisCacheAdapter, 'consumeFixedWindow')
      .mockRejectedValueOnce(new Error('Redis down'));
    try {
      await expect(
        assertTeamModelRuntimeLimit({ model: makeTeamModel(teamId) })
      ).resolves.toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    {
      name: 'LLM (createChatCompletion)',
      invoke: (teamId: string, onRequestStart: () => void) =>
        createChatCompletion({
          modelData: makeLLMModel(teamId),
          body: { model: 'team-llm', messages: [{ role: 'user', content: 'hi' }] },
          onRequestStart
        })
    },
    {
      name: 'Embedding (getVectors)',
      invoke: (teamId: string, onRequestStart: () => void) =>
        getVectors({
          model: makeEmbeddingModel(teamId),
          inputs: [{ type: 'text', input: 'hello' }],
          onRequestStart
        })
    },
    {
      name: 'Rerank (reRankRecall)',
      invoke: (teamId: string, onRequestStart: () => void) =>
        reRankRecall({
          model: makeRerankModel(teamId),
          query: 'hello',
          documents: [{ id: 'doc-1', text: 'world' }],
          onRequestStart
        })
    },
    {
      name: 'TTS (requestSpeech)',
      invoke: (teamId: string, onRequestStart: () => void) =>
        requestSpeech({
          model: makeTTSModel(teamId),
          voice: 'alloy',
          input: 'hello',
          onRequestStart
        })
    },
    {
      name: 'STT (aiTranscriptions)',
      invoke: (teamId: string, onRequestStart: () => void) =>
        aiTranscriptions({
          model: makeSTTModel(teamId),
          fileStream: Readable.from(Buffer.from('audio')),
          filename: 'sample.mp3',
          onRequestStart
        })
    }
  ])(
    'blocks real $name entry before onRequestStart and upstream calls on quota=0 (403) and plan lookup failure (503)',
    async ({ invoke }) => {
      const teamZero = newTeam();
      const onRequestStart = vi.fn();
      global.systemInstanceConfig!.commercial.subPlans = {
        standard: {
          free: { ...basePlanTemplate, teamModelRequestsPerMinute: 0 }
        }
      };

      const zeroErr = await invoke(teamZero, onRequestStart).catch((e: unknown) => e);
      expect(isModelRequestError(zeroErr)).toBe(true);
      expect(zeroErr).toMatchObject({
        errorCode: ModelErrEnum.teamModelNotSupport,
        retryable: false,
        upstreamStatus: 403
      });
      expect(onRequestStart).not.toHaveBeenCalled();
      expect(fixture.chatCreate).not.toHaveBeenCalled();
      expect(fixture.embeddingsCreate).not.toHaveBeenCalled();
      expect(fixture.speechCreate).not.toHaveBeenCalled();
      expect(fixture.httpPost).not.toHaveBeenCalled();

      const teamDbFail = newTeam();
      fixture.readError = new Error('subscription repo unavailable');
      const dbErr = await invoke(teamDbFail, onRequestStart).catch((e: unknown) => e);
      expect(isModelRequestError(dbErr)).toBe(true);
      expect(dbErr).toMatchObject({
        errorCode: ModelErrEnum.serviceUnavailable,
        retryable: true,
        upstreamStatus: 503
      });
      expect(onRequestStart).not.toHaveBeenCalled();
      expect(fixture.chatCreate).not.toHaveBeenCalled();
      expect(fixture.embeddingsCreate).not.toHaveBeenCalled();
      expect(fixture.speechCreate).not.toHaveBeenCalled();
      expect(fixture.httpPost).not.toHaveBeenCalled();
    }
  );

  it('resumes chunked getVectors from the unfinished batch across QPM windows without repeating completed chunks or losing order', async () => {
    const teamId = newTeam();
    global.systemInstanceConfig!.commercial.subPlans = {
      standard: {
        free: { ...basePlanTemplate, teamModelRequestsPerMinute: 1 }
      }
    };
    const model = makeEmbeddingModel(teamId, 1);

    fixture.embeddingsCreate.mockImplementation(async ({ input }: { input: string[] }) => {
      const tag = input[0] === 'first' ? 1 : 2;
      return {
        data: [{ embedding: [tag, 0, 0] }],
        usage: { total_tokens: tag * 10 }
      };
    });

    // 无等待器（在线调用）：第 2 批命中 QPM=1 时立即抛可重试 429。
    const fastFailErr = await getVectors({
      model,
      inputs: [
        { type: 'text', input: 'first' },
        { type: 'text', input: 'second' }
      ]
    }).catch((e: unknown) => e);
    expect(isModelRequestError(fastFailErr)).toBe(true);
    expect(fastFailErr).toMatchObject({
      errorCode: ModelErrEnum.rateLimited,
      retryable: true,
      upstreamStatus: 429
    });
    expect(fixture.embeddingsCreate).toHaveBeenCalledTimes(1);

    // 推进到下一窗口后，传入训练等待器：第 1 批完成后第 2 批等待剩余窗口续跑，上游仅收到 first 和 second 各一次。
    vi.setSystemTime(Date.now() + 61_000);
    fixture.embeddingsCreate.mockClear();
    const waitedCalls: Array<{ retryAfterMs: number; attempt: number }> = [];
    const result = await getVectors({
      model,
      inputs: [
        { type: 'text', input: 'first' },
        { type: 'text', input: 'second' }
      ],
      waitForRateLimit: async ({ retryAfterMs, attempt }) => {
        waitedCalls.push({ retryAfterMs, attempt });
        vi.setSystemTime(Date.now() + retryAfterMs + 1);
        return true;
      }
    });

    expect(waitedCalls).toHaveLength(1);
    expect(waitedCalls[0]).toMatchObject({ attempt: 0 });
    expect(waitedCalls[0]!.retryAfterMs).toBeGreaterThanOrEqual(60_000);
    expect(fixture.embeddingsCreate).toHaveBeenCalledTimes(2);
    expect(fixture.embeddingsCreate.mock.calls.map(([body]) => body.input)).toEqual([
      ['first'],
      ['second']
    ]);
    expect(result.tokens).toBe(30);
    expect(result.vectors).toHaveLength(2);
    expect(result.vectors[0]?.[0]).toBe(1);
    expect(result.vectors[1]?.[0]).toBe(2);
  });
});
