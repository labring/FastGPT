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
  buildUsageItemIncrementInput,
  createEvaluationUsage,
  ensureTrainingUsageItems,
  pushChatItemUsage
} from '@fastgpt/service/support/wallet/usage/controller';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { afterEach, describe, expect, it, vi } from 'vitest';

const usageItemRepoOverrides = vi.hoisted<Partial<UsageItemRepository>>(() => ({}));

vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'UsageItemRepository',
    overrides: usageItemRepoOverrides
  });
});

afterEach(() => {
  resetDalRepoOverrides(usageItemRepoOverrides);
});

const TEAM_ID = '507f1f77bcf86cd799439011';
const USAGE_ID = '507f1f77bcf86cd799439012';
const MODEL_ID = '507f1f77bcf86cd799439013';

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
      inputTokensDelta: 0,
      outputTokensDelta: 0
    });
  });

  it('omits upsertName and modelId for legacy training calls without modelId or evaluation itemType', () => {
    const legacyTraining = buildUsageItemIncrementInput({
      teamId: TEAM_ID,
      usageId: USAGE_ID,
      itemType: UsageItemTypeEnum.training_vector,
      totalPoints: 3,
      cacheReadTokens: 20,
      cacheCreationTokens: 10,
      charsLength: 100
    });
    expect(legacyTraining).toEqual({
      teamId: TEAM_ID,
      usageId: USAGE_ID,
      itemType: UsageItemTypeEnum.training_vector,
      amountDelta: 3,
      cacheReadTokensDelta: 20,
      cacheCreationTokensDelta: 10,
      charsLengthDelta: 100
    });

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
  it('preserves PDF page counts when workflow usage is persisted', () => {
    pushChatItemUsage({
      teamId: 'team_1',
      usageId: 'usage_1',
      nodeUsages: [
        {
          moduleName: 'PDF enhanced parse',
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
          amount: 12,
          model: undefined,
          inputTokens: undefined,
          outputTokens: undefined,
          pages: 3
        }
      ]
    });
  });

  it('returns the underlying pushUsageItems promise so callers can await settlement dispatch', async () => {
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
          amount: 1.5,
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
  it('reuses matching lines and reserves only missing models once per bill, including retries', async () => {
    const teamId = createEntityId();
    const time = new Date(Date.now() - 60000);
    const bill = {
      teamId,
      time,
      tmbId: createEntityId(),
      source: UsageSourceEnum.training,
      totalPoints: 12
    };
    const [full, partial] = await injectRepo(UsageRepoToken).createMany({ items: [bill, bill] });
    const repo = injectRepo(UsageItemRepoToken);
    const line = {
      teamId,
      name: 'Vector',
      itemType: UsageItemTypeEnum.training_vector,
      amount: 12
    };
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
      source: UsageSourceEnum.training,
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
  it('creates evaluation bill and both usage items inside one Mongo transaction', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const modelId = createEntityId().toUpperCase();

    const { usageId } = await createEvaluationUsage({
      teamId,
      tmbId,
      appName: 'Eval App',
      modelId
    });

    const bill = await connectionMongo.connection.db
      ?.collection('usages')
      .findOne({ _id: new Types.ObjectId(usageId) });
    expect(bill).toMatchObject({
      appName: 'Eval App',
      source: UsageSourceEnum.evaluation,
      totalPoints: 0
    });
    expect(String(bill?.teamId)).toBe(teamId);
    expect(String(bill?.tmbId)).toBe(tmbId);

    const items = await injectRepo(UsageItemRepoToken).listByUsageIds({
      teamId,
      usageIds: [usageId]
    });
    expect(items).toHaveLength(2);
    expect(items).toEqual([
      expect.objectContaining({
        teamId,
        usageId,
        itemType: UsageItemTypeEnum.evaluation_generateAnswer,
        name: 'account_usage:generate_answer',
        amount: 0,
        count: 0
      }),
      expect.objectContaining({
        teamId,
        usageId,
        itemType: UsageItemTypeEnum.evaluation_answerAccuracy,
        name: 'account_usage:answer_accuracy',
        amount: 0,
        inputTokens: 0,
        outputTokens: 0,
        modelId: modelId.toLowerCase()
      })
    ]);
  });

  it('rolls back parent usage bill when UsageItemRepository.createMany fails', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const modelId = createEntityId();

    usageItemRepoOverrides.createMany = vi
      .fn<UsageItemRepository['createMany']>()
      .mockRejectedValueOnce(new Error('Injected evaluation item write failure'));

    await expect(
      createEvaluationUsage({
        teamId,
        tmbId,
        appName: 'Rollback Eval App',
        modelId
      })
    ).rejects.toThrow('Injected evaluation item write failure');

    expect(
      await connectionMongo.connection.db
        ?.collection('usages')
        .countDocuments({ teamId: new Types.ObjectId(teamId) })
    ).toBe(0);
  });
});
