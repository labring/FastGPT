import { checkTeamAIPoints } from '../../../support/permission/teamLimit';
import { createChatUsageRecord, createUsageSink } from '../../../support/wallet/usage/controller';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { type UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';

type CreateAuxiliaryGenerationUsageParams = {
  teamId: string;
  tmbId: string;
  appName: string;
  relatedObjectName?: string;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  usageSource: UsageSourceEnum.fastgpt | UsageSourceEnum.assist_generate_skill;
};

/**
 * 为辅助生成建立统一的扣费上下文。
 *
 * 余额校验在生成前执行；后续 processor 只需把各模型/工具用量推入 `pushUsage`。
 */
export const createAuxiliaryGenerationUsage = async ({
  teamId,
  tmbId,
  appName,
  relatedObjectName,
  sourceType,
  sourceId,
  usageSource
}: CreateAuxiliaryGenerationUsageParams) => {
  await checkTeamAIPoints(teamId);

  const usageId = await createChatUsageRecord({
    appName,
    relatedObjectName,
    teamId,
    tmbId,
    usageCategory: 'buildAssist',
    sourceChannel: 'internal',
    ...(sourceType === ChatSourceTypeEnum.skillEdit
      ? {
          usageScene: 'skillGenerate',
          skillId: sourceId,
          relatedObjectType: 'skill',
          relatedObjectId: sourceId
        }
      : {
          usageScene: 'agentHelper',
          appId: sourceId,
          relatedObjectType: 'app',
          relatedObjectId: sourceId
        }),
    source: usageSource
  });
  const sink = createUsageSink(teamId, { usageId });
  return { usageId, pushUsage: sink.push, flush: sink.flush };
};
