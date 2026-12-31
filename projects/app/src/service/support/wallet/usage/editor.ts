import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { UsageItemTypeEnum, UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { modelCallCharges } from '@fastgpt/global/support/wallet/usage/tools';
import type { LLMResponse } from '@fastgpt/service/core/ai/llm/request/types';
import { submitNewUsage } from '@fastgpt/service/support/wallet/usage/submit';
import { formatModelChars2Points } from '@fastgpt/service/support/wallet/usage/utils';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { authSkill } from '@fastgpt/service/support/permission/skill/auth';
import type { NextApiRequest } from 'next';

/** 旧编辑器可无目标。仅使用鉴权返回的对象决定分类。 */
export const authEditorTarget = async ({
  req,
  appId,
  skillId
}: {
  req: NextApiRequest;
  appId?: string;
  skillId?: string;
}) => {
  const auth = { req, authToken: true, authApiKey: true, per: WritePermissionVal };
  if (skillId) {
    const { skill } = await authSkill({ ...auth, skillId });
    return {
      relatedObjectType: 'skill',
      relatedObjectId: skill._id,
      relatedObjectName: skill.name,
      skillId: skill._id
    } as const;
  }
  if (appId) {
    const { app } = await authApp({ ...auth, appId });
    return {
      relatedObjectType: 'app',
      relatedObjectId: app._id,
      relatedObjectName: app.name,
      appId: app._id
    } as const;
  }
  return {};
};

/** 编辑器的提示词优化和代码助手沿用同一计价与续写拆分规则。 */
export const submitEditorUsage = ({
  teamId,
  tmbId,
  target,
  model,
  usage,
  source
}: {
  teamId: string;
  tmbId: string;
  target: Awaited<ReturnType<typeof authEditorTarget>>;
  model: LLMModelDataType;
  usage: LLMResponse['usage'];
  source: UsageSourceEnum.optimize_prompt | UsageSourceEnum.code_copilot;
}) => {
  const { totalPoints } = formatModelChars2Points({ model, ...usage });
  const isCodeCopilot = source === UsageSourceEnum.code_copilot;
  const appName = isCodeCopilot
    ? i18nT('common:support.wallet.usage.Code Copilot')
    : i18nT('common:support.wallet.usage.Optimize Prompt');

  return submitNewUsage({
    teamId,
    tmbId,
    appName,
    totalPoints,
    usageCategory: 'buildAssist',
    usageScene: isCodeCopilot ? 'codeCopilot' : 'promptOptimization',
    sourceChannel: 'internal',
    ...target,
    source,
    list: modelCallCharges(usage, totalPoints).map(({ totalPoints: amount, ...meter }) => ({
      moduleName: appName,
      itemType: UsageItemTypeEnum.chat,
      amount,
      modelId: model.modelId,
      ...meter
    }))
  });
};
