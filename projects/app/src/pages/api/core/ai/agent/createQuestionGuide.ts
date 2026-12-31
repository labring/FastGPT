import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { createQuestionGuideUsageRecorder } from '@/service/support/wallet/usage/questionGuide';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import type { NextApiResponse } from 'next';

import { NextAPI } from '@/service/middleware/entry';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { type ChatCompletionMessageParam } from '@fastgpt/global/core/ai/llm/type';
import {
  CreateQuestionGuideBodySchema,
  CreateQuestionGuideResponseSchema,
  type CreateQuestionGuideResponseType
} from '@fastgpt/global/openapi/core/ai/agent/api';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { createQuestionGuide } from '@fastgpt/service/core/ai/functions/createQuestionGuide';
import { getAuthorizedModelIds } from '@fastgpt/service/support/permission/model/auth';

async function handler(
  req: ApiRequestProps,
  _res: NextApiResponse
): Promise<CreateQuestionGuideResponseType> {
  const { messages, appId, outLinkAuthData } = parseApiInput({
    req,
    bodySchema: CreateQuestionGuideBodySchema
  }).body;
  const { tmbId, teamId, authType, isRoot, sourceId, app } = await authChatTargetCrud({
    req,
    authToken: true,
    authApiKey: true,
    authAppApiKey: false,
    sourceType: ChatSourceTypeEnum.app,
    sourceId: appId,
    outLinkAuthData
  });
  const modelHandle = await getTeamModelHandle({ teamId });
  const authorizedIds = await getAuthorizedModelIds({
    actor:
      authType === AuthUserTypeEnum.outLink
        ? { source: 'outLink', teamId, tmbId }
        : { teamId, tmbId, isRoot: Boolean(isRoot) },
    handle: modelHandle
  });
  const qgModel = modelHandle.getDefaultModelData('llm', { authorizedIds });

  const recordUsage = createQuestionGuideUsageRecorder({
    teamId,
    tmbId,
    model: qgModel,
    authType,
    target: { type: ChatSourceTypeEnum.app, id: sourceId, name: app?.name }
  });
  const { result, ...usage } = await createQuestionGuide({
    messages: messages as ChatCompletionMessageParam[],
    model: qgModel,
    teamId
  });

  await recordUsage(usage);

  return CreateQuestionGuideResponseSchema.parse(result);
}

export default NextAPI(handler);
