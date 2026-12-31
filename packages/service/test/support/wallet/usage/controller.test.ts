import { sumUsageTokens } from '@fastgpt/global/support/wallet/usage/tools';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { recordChatTitleUsage } from '@fastgpt/service/support/wallet/usage/title';
import { submitUsage } from '@fastgpt/service/support/wallet/usage/submit';
vi.mock('@fastgpt/service/support/wallet/usage/submit', () => ({
  submitUsage: vi.fn(),
  newUsageEvent: () => ({})
}));
import { injectRepo } from '@fastgpt/dal/db/container';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import type { UsageItemRepository } from '@fastgpt/dal/db/repos/usageItem/repo.type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UsageItemTypeEnum, UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import {
  createChatUsageRecord,
  getChatUsageOrigin,
  toEvaluationGenerationItem,
  buildUsageItemIncrementInput,
  createEvaluationUsage,
  ensureTrainingUsageItems,
  pushChatItemUsage
} from '@fastgpt/service/support/wallet/usage/controller';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { afterEach, describe, expect, it, vi } from 'vitest';

const usageRepoOverrides = vi.hoisted(() => ({}));
const usageItemRepoOverrides = vi.hoisted<Partial<UsageItemRepository>>(() => ({}));

vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  return createDalRepoContainerMock({
    actual: createDalRepoContainerMock({
      actual,
      tokenName: 'UsageRepository',
      overrides: usageRepoOverrides
    }),
    tokenName: 'UsageItemRepository',
    overrides: usageItemRepoOverrides
  });
});

afterEach(() => {
  resetDalRepoOverrides(usageRepoOverrides);
  resetDalRepoOverrides(usageItemRepoOverrides);
});

const TEAM_ID = '507f1f77bcf86cd799439011';
const USAGE_ID = '507f1f77bcf86cd799439012';
const MODEL_ID = '507f1f77bcf86cd799439013';

it('keeps tool invocation inside an application distinct from debugging the tool itself', () => {
  const appId = createEntityId();
  const run = { appId, source: UsageSourceEnum.fastgpt, isWorkflowTool: true };
  expect(getChatUsageOrigin(run)).toMatchObject({
    usageCategory: 'appRun',
    usageScene: 'appUsage',
    sourceChannel: 'web',
    appId
  });
  expect(getChatUsageOrigin({ ...run, debug: true })).toMatchObject({
    usageCategory: 'debug',
    usageScene: 'tool',
    relatedObjectId: appId,
    appId
  });
});

it('normalizes uppercase entity IDs in getChatUsageOrigin(skillId) and createChatUsageRecord(usageId)', async () => {
  const skillId = createEntityId();
  const upperSkillId = skillId.toUpperCase();
  const tmbId = createEntityId();

  expect(getChatUsageOrigin({ skillId: upperSkillId, source: UsageSourceEnum.fastgpt })).toEqual({
    usageCategory: 'debug',
    usageScene: 'skill',
    skillId,
    source: 'fastgpt',
    sourceChannel: 'web',
    relatedObjectType: 'skill',
    relatedObjectId: skillId
  });

  Object.assign(usageRepoOverrides, {
    findTeamUsage: vi.fn().mockResolvedValue({
      _id: USAGE_ID,
      teamId: TEAM_ID,
      tmbId,
      skillId,
      source: 'fastgpt',
      usageCategory: 'debug',
      usageScene: 'skill',
      relatedObjectType: 'skill',
      relatedObjectId: skillId,
      sourceChannel: 'web'
    })
  });

  await expect(
    createChatUsageRecord({
      appName: 'Skill',
      teamId: TEAM_ID,
      tmbId: tmbId.toUpperCase(),
      usageId: USAGE_ID,
      usageCategory: 'debug',
      usageScene: 'skill',
      skillId: upperSkillId,
      source: 'fastgpt',
      sourceChannel: 'web',
      relatedObjectType: 'skill',
      relatedObjectId: upperSkillId
    })
  ).resolves.toBe(USAGE_ID);
});
describe('buildUsageItemIncrementInput', () => {
  it('enables upsertName and modelId for training items with a modelId', () => {
    const input = buildUsageItemIncrementInput({
      teamId: TEAM_ID,
      usageId: USAGE_ID,
      itemType: UsageItemTypeEnum.training_qa,
      modelId: MODEL_ID,
      totalPoints: 12.5,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      charsLength: 0,
      duration: 0,
      pages: 0,
      count: 0
    });

    expect(input).toEqual({
      teamId: TEAM_ID,
      usageId: USAGE_ID,
      itemType: UsageItemTypeEnum.training_qa,
      modelId: MODEL_ID,
      upsertName: 'account_usage:qa',
      amountDelta: 12.5,
      cacheReadTokensDelta: 0,
      cacheCreationTokensDelta: 0,
      durationDelta: 0,
      countDelta: 0,
      charsLengthDelta: 0,
      pagesDelta: 0,
      inputTokensDelta: 0,
      outputTokensDelta: 0
    });
  });

  it('rejects an ambiguous training increment without a model key', () => {
    expect(() =>
      buildUsageItemIncrementInput({
        teamId: TEAM_ID,
        usageId: USAGE_ID,
        itemType: UsageItemTypeEnum.training_vector,
        totalPoints: 3
      })
    ).toThrow('Missing training model');
  });

  it('updates evaluation rows by type', () => {
    const evalItem = buildUsageItemIncrementInput({
      teamId: TEAM_ID,
      usageId: USAGE_ID,
      itemType: UsageItemTypeEnum.evaluation_answerAccuracy,
      modelId: MODEL_ID,
      totalPoints: 2
    });
    expect(evalItem).toEqual({
      teamId: TEAM_ID,
      usageId: USAGE_ID,
      itemType: UsageItemTypeEnum.evaluation_answerAccuracy,
      amountDelta: 2
    });
  });
});

describe('pushChatItemUsage', () => {
  it('rejects an untyped workflow charge before registering it', async () => {
    await expect(
      pushChatItemUsage({
        teamId: createEntityId(),
        usageId: createEntityId(),
        nodeUsages: [{ moduleName: 'unknown', totalPoints: 2 }]
      })
    ).rejects.toThrow('Missing usage charge type');
    expect(submitUsage).not.toHaveBeenCalled();
  });

  it('preserves PDF page counts when workflow usage is persisted', async () => {
    await pushChatItemUsage({
      teamId: 'team_1',
      usageId: 'usage_1',
      nodeUsages: [
        {
          moduleName: 'PDF enhanced parse',
          itemType: UsageItemTypeEnum.pdfParse,
          totalPoints: 12,
          pages: 3
        }
      ]
    });

    expect(submitUsage).toHaveBeenCalledWith({
      teamId: 'team_1',
      usageId: 'usage_1',
      detailMode: 'append',
      items: [
        {
          moduleName: 'PDF enhanced parse',
          itemType: UsageItemTypeEnum.pdfParse,
          amount: 12,
          inputTokens: undefined,
          outputTokens: undefined,
          pages: 3
        }
      ]
    });
  });

  it('lets callers await usage registration', async () => {
    let resolved = false;
    vi.mocked(submitUsage).mockImplementationOnce(async () => {
      await Promise.resolve();
      resolved = true;
    });

    await pushChatItemUsage({
      teamId: 'team_1',
      usageId: 'usage_2',
      nodeUsages: [
        {
          moduleName: 'Plugin model invoke',
          itemType: UsageItemTypeEnum.chat,
          modelId: 'model_1',
          totalPoints: 1.5,
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 20,
          cacheCreationTokens: 10
        }
      ]
    });

    expect(resolved).toBe(true);
    expect(submitUsage).toHaveBeenCalledWith({
      teamId: 'team_1',
      usageId: 'usage_2',
      detailMode: 'append',
      items: [
        {
          moduleName: 'Plugin model invoke',
          itemType: UsageItemTypeEnum.chat,
          amount: 1.5,
          totalTokens: 150,
          modelId: 'model_1',
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 20,
          cacheCreationTokens: 10,
          pages: undefined
        }
      ]
    });
  });
});

describe('ensureTrainingUsageItems', () => {
  const datasetId = createEntityId();
  const training = {
    source: UsageSourceEnum.training,
    usageCategory: 'dataset',
    usageScene: 'training',
    sourceChannel: 'internal',
    datasetId,
    relatedObjectType: 'dataset',
    relatedObjectId: datasetId
  } as const;
  it('reuses matching lines and reserves only missing models once per bill, including retries', async () => {
    const teamId = createEntityId();
    const time = new Date(Date.now() - 60000);
    const bill = {
      teamId,
      time,
      tmbId: createEntityId(),
      ...training,
      totalPoints: 12
    };
    const [full, partial] = await injectRepo(UsageRepoToken).createMany({ items: [bill, bill] });
    const repo = injectRepo(UsageItemRepoToken);
    const line = {
      teamId,
      name: 'Vector',
      itemType: UsageItemTypeEnum.training_vector,
      amount: 12
    } as const;
    await repo.createMany({
      items: [
        { ...line, usageId: full, modelId: MODEL_ID },
        { ...line, usageId: partial, modelId: 'old-model' }
      ]
    });

    const input = {
      teamId,
      vectorModelId: MODEL_ID.toUpperCase(),
      usageIds: [full, partial, partial.toUpperCase()]
    };
    await ensureTrainingUsageItems(input);
    await ensureTrainingUsageItems(input);

    const rows = await repo.listByUsageIds(input);
    expect(rows).toHaveLength(3);
    expect(rows.filter((row) => row.usageId === partial)).toMatchObject([
      { modelId: 'old-model', amount: 12 },
      { modelId: MODEL_ID, amount: 0, inputTokens: 0 }
    ]);
    const bills = connectionMongo.connection.db!.collection('usages');
    expect(await bills.findOne({ _id: new Types.ObjectId(full) })).toMatchObject({
      totalPoints: 12,
      time,
      __v: 0
    });
    expect(await bills.findOne({ _id: new Types.ObjectId(partial) })).toMatchObject({
      totalPoints: 12,
      time,
      __v: 1
    });
  });

  it('rolls back every parent lock when one bill belongs to a different team', async () => {
    const teamId = createEntityId();
    const bill = {
      teamId,
      tmbId: createEntityId(),
      ...training,
      totalPoints: 0
    };
    const usageIds = await injectRepo(UsageRepoToken).createMany({
      items: [bill, { ...bill, teamId: createEntityId() }]
    });
    await expect(
      ensureTrainingUsageItems({ teamId, usageIds, vectorModelId: MODEL_ID })
    ).rejects.toThrow('Document training usage no longer exists');
    expect(await injectRepo(UsageItemRepoToken).listByUsageIds({ teamId, usageIds })).toEqual([]);
    const first = await connectionMongo.connection
      .db!.collection('usages')
      .findOne({ _id: new Types.ObjectId(usageIds[0]) });
    expect(first).toMatchObject({ __v: 0 });
  });
});

describe('createEvaluationUsage', () => {
  it('links the app and evaluation and pre-creates exactly two summary rows', async () => {
    const teamId = createEntityId(),
      tmbId = createEntityId(),
      appId = createEntityId(),
      evaluationId = createEntityId();
    const { usageId } = await runInTransaction(
      (tx) =>
        createEvaluationUsage({
          teamId,
          tmbId,
          appId,
          evaluationId,
          tx,
          evalModelId: MODEL_ID,
          evaluationName: 'Evaluation',
          appName: 'Eval App'
        }),
      { repos: [UsageRepoToken, UsageItemRepoToken] }
    );
    expect(await injectRepo(UsageRepoToken).findTeamUsage?.({ teamId, usageId })).toMatchObject({
      appId,
      relatedObjectId: evaluationId,
      relatedObjectName: 'Evaluation',
      tmbId,
      source: UsageSourceEnum.evaluation,
      usageCategory: 'evaluation',
      totalPoints: 0
    });
    expect(
      await injectRepo(UsageItemRepoToken).listByUsageIds({ teamId, usageIds: [usageId] })
    ).toMatchObject([
      { itemType: UsageItemTypeEnum.evaluation_generateAnswer, amount: 0, count: 0 },
      { itemType: UsageItemTypeEnum.evaluation_answerAccuracy, modelId: MODEL_ID, amount: 0 }
    ]);
  });
  it('rolls back the bill when evaluation creation fails', async () => {
    const teamId = createEntityId();
    await expect(
      runInTransaction(
        async (tx) => {
          await createEvaluationUsage({
            teamId,
            tmbId: createEntityId(),
            appId: createEntityId(),
            evaluationId: createEntityId(),
            tx,
            evalModelId: MODEL_ID,
            evaluationName: 'Evaluation',
            appName: 'Eval App'
          });
          throw new Error('Injected evaluation failure');
        },
        { repos: [UsageRepoToken, UsageItemRepoToken] }
      )
    ).rejects.toThrow('Injected evaluation failure');
    expect(
      await connectionMongo.connection.db
        ?.collection('usages')
        .countDocuments({ teamId: new Types.ObjectId(teamId) })
    ).toBe(0);
  });
});

describe('recordChatTitleUsage', () => {
  const model: LLMModelDataType = {
    modelId: 'llm',
    name: 'Title',
    model: 'test',
    type: ModelTypeEnum.llm,
    provider: 'test',
    scope: ModelScopeEnum.system,
    isActive: true,
    config: { maxContext: 1000, maxResponse: 100, quoteMaxToken: 500 },
    pricing: { tiers: [{ inputPrice: 3, outputPrice: 6 }] }
  };
  it('does not submit a platform order to a team-only store', async () => {
    const createMany = vi.fn();
    Object.assign(usageRepoOverrides, { hasPlatformTitle: null, createMany });
    await recordChatTitleUsage({ usageId: createEntityId(), model, usage: { totalTokens: 7 } });
    expect(createMany).not.toHaveBeenCalled();
  });
  it('keeps title continuations on one platform order with one row per call', async () => {
    const usageId = createEntityId();
    await recordChatTitleUsage({
      usageId,
      model,
      usage: {
        inputTokens: 6,
        outputTokens: 4,
        calls: [{ inputTokens: 2, outputTokens: 1 }, { totalTokens: 7 }]
      }
    });
    const db = connectionMongo.connection.db!;
    const order = await db.collection('usages').findOne({ _id: new Types.ObjectId(usageId) });
    expect(order?.totalTokens).toBe(10);
    expect(order?.totalPoints).toBeCloseTo(0.000012, 8);
    const rows = await db.collection('usage_items').find({ usageId: order?._id }).toArray();
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ inputTokens: 2, outputTokens: 1 }),
        expect.objectContaining({ totalTokens: 7 })
      ])
    );
  });
  it('keeps zero distinct from missing usage and writes no team identifiers', async () => {
    const usageId = createEntityId();
    const bills = connectionMongo.connection.db!.collection('usages');
    const filter = { _id: new Types.ObjectId(usageId) };
    await recordChatTitleUsage({ usageId, model, usage: {} });
    expect(await bills.countDocuments(filter)).toBe(0);
    await recordChatTitleUsage({ usageId, model, usage: { inputTokens: 0, outputTokens: 0 } });
    await recordChatTitleUsage({ usageId, model, usage: { inputTokens: 0, outputTokens: 0 } });
    expect(
      await connectionMongo.connection
        .db!.collection('usage_items')
        .countDocuments({ usageId: filter._id })
    ).toBe(1);
    const bill = await bills.findOne(filter);
    expect(bill).toMatchObject({ usageCategory: 'platform', totalTokens: 0, totalPoints: 0 });
    for (const key of ['teamId', 'source', 'tmbId']) expect(bill).not.toHaveProperty(key);
    const row = await connectionMongo.connection
      .db!.collection('usage_items')
      .findOne({ usageId: bill?._id });
    expect(row).toMatchObject({ itemType: UsageItemTypeEnum.chatTitle, inputTokens: 0, amount: 0 });
    expect(row).not.toHaveProperty('teamId');
    expect(
      await injectRepo(UsageRepoToken).listOwnersByIds({ usageIds: [String(bill?._id)] })
    ).toEqual([]);
  });
});

it.each([UsageItemTypeEnum.appCall, UsageItemTypeEnum.workflowSummary, UsageItemTypeEnum.toolCall])(
  'does not recompute missing totals after converting summary %i to evaluation',
  (itemType) => {
    const event = toEvaluationGenerationItem({
      moduleName: 'child',
      itemType,
      totalPoints: 0,
      modelId: 'm',
      inputTokens: 8,
      outputTokens: 2
    });
    expect(sumUsageTokens([event])).toBeUndefined();
    expect(sumUsageTokens([event, { totalTokens: 15 }])).toBe(15);
  }
);
