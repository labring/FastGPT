import type { DbSession } from '@fastgpt/dal/db/types';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { isProVersion } from '../../../common/system/constants';
import { pushLLMTrainingUsage } from './controller';
import { enqueueUsageSettlement, newUsageEvent } from './submit';

type TrainingInput = Parameters<typeof pushLLMTrainingUsage>[0];
export type TrainingModelUsage = Omit<TrainingInput, 'teamId' | 'usageId' | 'model' | 'type'>;

const parseTypes = {
  paragraph: UsageItemTypeEnum.training_paragraph,
  audio: UsageItemTypeEnum.training_audioParse,
  video: UsageItemTypeEnum.training_videoParse
} as const;

/** 跳过 AI 解析或命中缓存时不要求模型存在。产生消耗后必须有模型才能计价。 */
export const prepareParseUsage = ({
  stage,
  teamId,
  usageId,
  model,
  usage: { calls, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens }
}: Pick<TrainingInput, 'teamId' | 'usageId'> & {
  stage: keyof typeof parseTypes;
  model?: TrainingInput['model'];
  usage: TrainingModelUsage;
}): TrainingInput | undefined => {
  if (!calls?.length && !inputTokens && !outputTokens && !cacheReadTokens && !cacheCreationTokens)
    return;
  if (!model) throw new Error('AI paragraph model metadata unavailable for billing');
  return {
    teamId,
    usageId,
    model,
    type: parseTypes[stage],
    calls,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens
  };
};

/** 在事务外生成事件，事务重试时沿用同一事件。 */
export const createTrainingUsageRecorder = (input: TrainingInput) => {
  const event = newUsageEvent();
  return (tx: DbSession) => pushLLMTrainingUsage(input, { event, tx });
};

export const createQaUsageRecorder = ({
  teamId,
  usageId,
  model,
  usage
}: Pick<TrainingInput, 'teamId' | 'usageId' | 'model'> & { usage: TrainingModelUsage }) =>
  createTrainingUsageRecorder({
    ...usage,
    teamId,
    usageId,
    model,
    type: UsageItemTypeEnum.training_qa
  });

export const createParseUsageRecorder = ({
  paragraphUsage,
  mediaParseUsage
}: {
  paragraphUsage?: TrainingInput;
  mediaParseUsage?: TrainingInput;
}) => {
  const inputs = [paragraphUsage, mediaParseUsage].filter((input) => input !== undefined);
  if (!inputs.length) return;
  const recorders = inputs.map(createTrainingUsageRecorder);
  return {
    async record(tx: DbSession) {
      for (const record of recorders) await record(tx);
    },
    async wakeAfterConfirmedCommit() {
      if (isProVersion()) await enqueueUsageSettlement(inputs[0].teamId);
    }
  };
};
