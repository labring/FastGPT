import { getChatUsageOrigin } from '@fastgpt/service/support/wallet/usage/controller';
import { getUsageTarget, authType2UsageSource } from '@/service/support/wallet/usage/utils';
import { NextAPI } from '@/service/middleware/entry';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { pushQuestionGuideUsage } from '@/service/support/wallet/usage/push';
import { chats2GPTMessages } from '@fastgpt/global/core/chat/adapt';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { createQuestionGuide } from '@fastgpt/service/core/ai/functions/createQuestionGuide';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import { getChatItems } from '@fastgpt/service/core/chat/controller';
import type { NextApiResponse } from 'next';

import type { AppQGConfigType } from '@fastgpt/global/core/app/type';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import {
  CreateQuestionGuideResponseSchema,
  CreateQuestionGuideV2BodySchema,
  type CreateQuestionGuideResponseType,
  type CreateQuestionGuideV2BodyType
} from '@fastgpt/global/openapi/core/ai/agent/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { authTargetModelResource } from '@fastgpt/service/core/app/resource/service';
import { getAuthorizedModelIds } from '@fastgpt/service/support/permission/model/auth';

async function handler(
  req: ApiRequestProps<CreateQuestionGuideV2BodyType>,
  _res: NextApiResponse<any>
): Promise<CreateQuestionGuideResponseType> {
  const {
    customUid,
    authProxy,
    sourceType,
    sourceId,
    chatId,
    questionGuide: inputQuestionGuide,
    outLinkAuthData
  } = parseApiInput({
    req,
    bodySchema: CreateQuestionGuideV2BodySchema
  }).body;

  const {
    tmbId,
    teamId,
    isRoot,
    authType,
    app: usageApp,
    skill: usageSkill,
    sourceType: resolvedSourceType,
    sourceId: resolvedSourceId,
    chat
  } = await authChatTargetCrud({
    customUid,
    authProxy,
    req,
    authToken: true,
    authApiKey: true,
    sourceType,
    sourceId,
    chatId,
    outLinkAuthData
  });

  const appWorkflow =
    resolvedSourceType === ChatSourceTypeEnum.app
      ? await getAppLatestVersion(resolvedSourceId)
      : undefined;
  // 未由客户端覆盖时读取持久化配置；该分支在迁移期兼容历史 model 字段。
  const persistedQuestionGuide: AppQGConfigType | undefined = inputQuestionGuide
    ? undefined
    : appWorkflow?.chatConfig.questionGuide;
  const questionGuide = inputQuestionGuide ?? persistedQuestionGuide;

  // Get histories
  const { histories } = await getChatItems({
    sourceType: resolvedSourceType,
    sourceId: resolvedSourceId,
    chatId,
    offset: 0,
    limit: 6,
    field: 'obj value time'
  });
  const messages = chats2GPTMessages({ messages: histories, reserveId: false });
  const modelHandle = await getTeamModelHandle({ teamId });
  const targetQuestionGuide =
    inputQuestionGuide?.modelId !== undefined || inputQuestionGuide?.model !== undefined
      ? inputQuestionGuide
      : persistedQuestionGuide;
  const explicitModel = modelHandle.getModelData(
    {
      modelId: targetQuestionGuide?.modelId,
      model: targetQuestionGuide?.model
    },
    { type: ModelTypeEnum.llm, optional: true }
  );
  if (explicitModel) {
    await authTargetModelResource({
      targetType: resolvedSourceType,
      targetId: resolvedSourceId,
      modelId: explicitModel.modelId,
      teamId,
      tmbId,
      isRoot,
      authType,
      handle: modelHandle,
      resources: appWorkflow?.resources
    });
  }
  const qgModelData =
    explicitModel ??
    modelHandle.getDefaultModelData('llm', {
      authorizedIds: await getAuthorizedModelIds({
        // 外链身份固定按非管理员口径计算且不读写发布者的成员模型缓存。
        actor:
          authType === AuthUserTypeEnum.outLink
            ? { source: 'outLink', teamId, tmbId }
            : { teamId, tmbId, isRoot },
        handle: modelHandle
      })
    });

  // 调试会话也可由 API Key 访问，按本次鉴权入口确定渠道。
  const origin = getChatUsageOrigin({
    debug: authType === AuthUserTypeEnum.token && chat?.source === ChatSourceEnum.test,
    relatedObjectName: usageSkill?.name || usageApp?.name || undefined,
    ...getUsageTarget(resolvedSourceType, resolvedSourceId),
    source: authType2UsageSource({ authType })
  });
  const { result, calls, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens } =
    await createQuestionGuide({
      messages,
      model: qgModelData,
      customPrompt: questionGuide?.customPrompt,
      teamId
    });

  await pushQuestionGuideUsage({
    origin,
    model: qgModelData,
    calls,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    teamId,
    tmbId
  });

  return CreateQuestionGuideResponseSchema.parse(result);
}

export default NextAPI(handler);
