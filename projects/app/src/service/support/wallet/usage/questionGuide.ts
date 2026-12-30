import { ChatSourceEnum, type ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { getChatUsageOrigin } from '@fastgpt/service/support/wallet/usage/controller';
import { pushQuestionGuideUsage } from './push';
import { getUsageTarget, authType2UsageSource } from './utils';

type GuideUsage = Parameters<typeof pushQuestionGuideUsage>[0];

/** 模型调用前确定归属。旧接口允许没有应用，API Key 访问调试会话仍按 API 渠道计量。 */
export const createQuestionGuideUsageRecorder = ({
  teamId,
  tmbId,
  model,
  authType,
  target
}: Pick<GuideUsage, 'teamId' | 'tmbId' | 'model'> & {
  authType?: `${AuthUserTypeEnum}`;
  target?: { type: ChatSourceTypeEnum; id: string; name?: string; source?: string };
}) => {
  const origin = target
    ? getChatUsageOrigin({
        debug: authType === AuthUserTypeEnum.token && target.source === ChatSourceEnum.test,
        relatedObjectName: target.name,
        ...getUsageTarget(target.type, target.id),
        source: authType2UsageSource({ authType })
      })
    : undefined;
  return (usage: Omit<GuideUsage, 'teamId' | 'tmbId' | 'model' | 'origin'>) =>
    pushQuestionGuideUsage({ ...usage, origin, model, teamId, tmbId });
};
