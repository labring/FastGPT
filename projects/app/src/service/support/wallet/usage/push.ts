import type { ModelCallUsage } from '@fastgpt/global/support/wallet/bill/type';
import { modelCallCharges } from '@fastgpt/global/support/wallet/usage/tools';
import { getAudioTokens } from '@fastgpt/service/core/ai/audio/utils';
import {
  TeamUsageOriginSchema,
  type TeamUsageOrigin
} from '@fastgpt/global/support/wallet/usage/origin';
import { UsageItemTypeEnum, UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import {
  newUsageEvent,
  submitUsage,
  submitNewUsage
} from '@fastgpt/service/support/wallet/usage/submit';
import type { DbSession } from '@fastgpt/dal/db/types';
import { formatModelChars2Points } from '@fastgpt/service/support/wallet/usage/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import type { TTSModelDataType, AIModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { calculateModelPrice, resolveTTSPricing } from '@fastgpt/global/core/ai/model/pricing';
import {
  TTSBillableUsageSchema,
  type TTSBillableUsageType
} from '@fastgpt/global/core/ai/audio/type';

export type RecordVectorUsage = (tokens: number, tx: DbSession) => Promise<void>;

/** 调用方显式选择计费。对账等后台修复不传回调，不登记消费。 */
export const createVectorUsageRecorder = ({
  teamId,
  tmbId,
  datasetId,
  usageId,
  model
}: {
  teamId: string;
  tmbId: string;
  datasetId: string;
  usageId?: string;
  model: AIModelDataType;
}): RecordVectorUsage => {
  const event = newUsageEvent();
  return async (inputTokens, tx) => {
    const { totalPoints, modelId } = formatModelChars2Points({ model, inputTokens });
    if (usageId) {
      await submitUsage(
        {
          ...event,
          teamId,
          usageId,
          detailMode: 'aggregate',
          items: [
            {
              amount: totalPoints,
              inputTokens,
              modelId,
              itemType: UsageItemTypeEnum.training_vector
            }
          ]
        },
        { tx }
      );
    } else {
      const name = i18nT('account_usage:embedding_index');
      await submitUsage(
        {
          ...event,
          teamId,
          detailMode: 'create',
          usage: {
            tmbId,
            appName: name,
            totalPoints,
            usageCategory: 'dataset',
            usageScene: 'training',
            sourceChannel: 'internal',
            relatedObjectType: 'dataset',
            relatedObjectId: datasetId,
            datasetId,
            source: UsageSourceEnum.fastgpt,
            list: [
              {
                itemType: UsageItemTypeEnum.training_vector,
                moduleName: name,
                amount: totalPoints,
                modelId,
                inputTokens
              }
            ]
          }
        },
        { tx }
      );
    }
  };
};

export const pushQuestionGuideUsage = ({
  origin,
  calls,
  model,
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheCreationTokens,
  teamId,
  tmbId
}: {
  origin?: TeamUsageOrigin;
  calls?: ModelCallUsage[];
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

  return submitNewUsage({
    teamId,
    tmbId,
    appName: i18nT('common:core.app.Question Guide'),
    totalPoints,
    ...(origin ?? { source: UsageSourceEnum.fastgpt }),
    list: modelCallCharges(
      { calls, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens },
      totalPoints
    ).map(({ totalPoints: amount, ...meter }) => ({
      itemType: UsageItemTypeEnum.questionGuide,
      moduleName: i18nT('common:core.app.Question Guide'),
      amount,
      modelId,
      ...meter
    }))
  });
};

/** 按 TTS 模型计费口径（字符或 Tokens）计算积分并记录对应明细字段。 */
export const pushAudioSpeechUsage = ({
  appName = i18nT('common:support.wallet.usage.Audio Speech'),
  model,
  usage,
  appId,
  skillId,
  relatedObjectName,
  upstream,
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
  appId?: string;
  skillId?: string;
  debug?: boolean;
  relatedObjectName?: string;
  upstream?: Parameters<typeof getAudioTokens>[0];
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

  return submitNewUsage({
    teamId,
    tmbId,
    appName,
    totalPoints,
    ...TeamUsageOriginSchema.parse({
      usageCategory: 'tts',
      source,
      appId,
      skillId,
      usageScene: 'tts',
      sourceChannel: 'internal',
      relatedObjectType: skillId ? 'skill' : appId ? 'app' : undefined,
      relatedObjectId: skillId ?? appId,
      relatedObjectName
    }),
    list: [
      {
        moduleName: appName,
        amount: totalPoints,
        itemType: UsageItemTypeEnum.tts,
        modelId: model.modelId,
        ...(billableUsage.type === 'characters' ? { charsLength: billableUsage.charsLength } : {}),
        ...getAudioTokens(upstream)
      }
    ]
  });
};
