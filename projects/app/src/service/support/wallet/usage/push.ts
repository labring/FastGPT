import { UsageItemTypeEnum, UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { createUsage, concatUsage } from '@fastgpt/service/support/wallet/usage/controller';
import { formatModelChars2Points } from '@fastgpt/service/support/wallet/usage/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import type { TTSModelDataType, AIModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { calculateModelPrice, resolveTTSPricing } from '@fastgpt/global/core/ai/model/pricing';
import {
  TTSBillableUsageSchema,
  type TTSBillableUsageType
} from '@fastgpt/global/core/ai/audio/type';

export const pushGenerateVectorUsage = ({
  usageId,
  teamId,
  tmbId,
  inputTokens,
  model,
  source = UsageSourceEnum.fastgpt,
  extensionModel,
  extensionInputTokens,
  extensionOutputTokens
}: {
  usageId?: string;
  teamId: string;
  tmbId: string;
  inputTokens: number;
  model: AIModelDataType;
  source?: UsageSourceEnum;

  extensionModel?: AIModelDataType;
  extensionInputTokens?: number;
  extensionOutputTokens?: number;
}) => {
  const { totalPoints: totalVector, modelId: vectorModelId } = formatModelChars2Points({
    model,
    inputTokens
  });

  const { extensionTotalPoints, extensionModelId } = (() => {
    if (!extensionModel || !extensionInputTokens)
      return {
        extensionTotalPoints: 0,
        extensionModelId: undefined
      };
    const { totalPoints, modelId } = formatModelChars2Points({
      model: extensionModel,
      inputTokens: extensionInputTokens,
      outputTokens: extensionOutputTokens
    });
    return {
      extensionTotalPoints: totalPoints,
      extensionModelId: modelId
    };
  })();
  const totalPoints = totalVector + extensionTotalPoints;

  // 插入 Bill 记录
  if (usageId) {
    concatUsage({
      teamId,
      totalPoints,
      usageId,
      inputTokens,
      modelId: vectorModelId,
      itemType: UsageItemTypeEnum.training_vector
    });
  } else {
    createUsage({
      teamId,
      tmbId,
      appName: i18nT('account_usage:embedding_index'),
      totalPoints,
      source,
      list: [
        {
          moduleName: i18nT('account_usage:embedding_index'),
          amount: totalVector,
          modelId: vectorModelId,
          inputTokens
        },
        ...(extensionModel !== undefined
          ? [
              {
                moduleName: i18nT('common:core.module.template.Query extension'),
                amount: extensionTotalPoints,
                modelId: extensionModelId,
                inputTokens: extensionInputTokens,
                outputTokens: extensionOutputTokens
              }
            ]
          : [])
      ]
    });
  }
  return { totalPoints };
};

export const pushQuestionGuideUsage = ({
  model,
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheCreationTokens,
  teamId,
  tmbId
}: {
  model: AIModelDataType;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  teamId: string;
  tmbId: string;
}) => {
  const { totalPoints, modelId } = formatModelChars2Points({
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    model
  });

  createUsage({
    teamId,
    tmbId,
    appName: i18nT('common:core.app.Question Guide'),
    totalPoints,
    source: UsageSourceEnum.fastgpt,
    list: [
      {
        moduleName: i18nT('common:core.app.Question Guide'),
        amount: totalPoints,
        modelId,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens
      }
    ]
  });
};

/** 按 TTS 模型计费口径（字符或 Tokens）计算积分并记录对应明细字段。 */
export const pushAudioSpeechUsage = ({
  appName = i18nT('common:support.wallet.usage.Audio Speech'),
  model,
  usage,
  teamId,
  tmbId,
  source = UsageSourceEnum.fastgpt
}: {
  appName?: string;
  model: TTSModelDataType;
  usage: TTSBillableUsageType;
  teamId: string;
  tmbId: string;
  source: UsageSourceEnum;
}) => {
  const pricing = resolveTTSPricing(model.pricing);
  const billableUsage = TTSBillableUsageSchema.parse(usage);
  if (pricing.type !== billableUsage.type) {
    throw new Error('TTS pricing and usage types do not match');
  }
  const { totalPoints } = calculateModelPrice({
    config: model,
    ttsUsage: billableUsage
  });

  createUsage({
    teamId,
    tmbId,
    appName,
    totalPoints,
    source,
    list: [
      {
        moduleName: appName,
        amount: totalPoints,
        modelId: model.modelId,
        ...(billableUsage.type === 'characters'
          ? { charsLength: billableUsage.charsLength }
          : { inputTokens: billableUsage.inputTokens, outputTokens: billableUsage.outputTokens })
      }
    ]
  });
};
