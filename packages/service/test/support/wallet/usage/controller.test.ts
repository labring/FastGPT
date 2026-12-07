import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import {
  buildUsageItemIncrementInput,
  pushChatItemUsage
} from '@fastgpt/service/support/wallet/usage/controller';
import { describe, expect, it, vi } from 'vitest';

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
    const pushUsageItemsHandler = vi.fn();
    global.pushUsageItemsHandler = pushUsageItemsHandler;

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

    expect(pushUsageItemsHandler).toHaveBeenCalledWith({
      teamId: 'team_1',
      usageId: 'usage_1',
      list: [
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
    global.pushUsageItemsHandler = vi.fn().mockImplementation(async () => {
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
    expect(global.pushUsageItemsHandler).toHaveBeenCalledWith({
      teamId: 'team_1',
      usageId: 'usage_2',
      list: [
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
