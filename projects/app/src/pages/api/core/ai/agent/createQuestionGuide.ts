import { getChatUsageOrigin } from '@fastgpt/service/support/wallet/usage/controller';
import { authType2UsageSource } from '@/service/support/wallet/usage/utils';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import type { NextApiResponse } from 'next';

import { NextAPI } from '@/service/middleware/entry';
import { authOutLink } from '@fastgpt/service/support/permission/publish/authChat';
import { pushQuestionGuideUsage } from '@/service/support/wallet/usage/push';
import { type ChatCompletionMessageParam } from '@fastgpt/global/core/ai/llm/type';
import {
  CreateQuestionGuideBodySchema,
  CreateQuestionGuideResponseSchema,
  type CreateQuestionGuideResponseType
} from '@fastgpt/global/openapi/core/ai/agent/api';
import { type OutLinkChatAuthProps } from '@fastgpt/global/support/permission/chat';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { createQuestionGuide } from '@fastgpt/service/core/ai/functions/createQuestionGuide';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { getAuthorizedModelIds } from '@fastgpt/service/support/permission/model/auth';
import { type AuthModeType } from '@fastgpt/service/support/permission/type';

async function handler(
  req: ApiRequestProps,
  _res: NextApiResponse
): Promise<CreateQuestionGuideResponseType> {
  const { messages } = parseApiInput({ req, bodySchema: CreateQuestionGuideBodySchema }).body;

  const { tmbId, teamId, authType, isRoot, appId } = await authChatCert({
    req,
    authToken: true,
    authApiKey: true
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

  const { result, calls, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens } =
    await createQuestionGuide({
      messages: messages as ChatCompletionMessageParam[],
      model: qgModel,
      teamId
    });

  await pushQuestionGuideUsage({
    origin: appId
      ? getChatUsageOrigin({ appId, source: authType2UsageSource({ authType }) })
      : undefined,
    model: qgModel,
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

/*
  Abandoned
  Different chat source
  1. token (header)
  2. apikey (header)
  3. share page (body: outLinkAuthData)
*/
async function authChatCert(props: AuthModeType): Promise<{
  teamId: string;
  tmbId: string;
  authType: AuthUserTypeEnum;
  apikey: string;
  isOwner: boolean;
  canWrite: boolean;
  isRoot?: boolean;
  outLinkUid?: string;
  appId?: string;
}> {
  const { shareId, outLinkUid } =
    ((props.req as ApiRequestProps).body as { outLinkAuthData?: OutLinkChatAuthProps })
      .outLinkAuthData || {};

  if (shareId && outLinkUid) {
    const { outLinkConfig, uid } = await authOutLink({ shareId, outLinkUid, req: props.req });

    return {
      appId: String(outLinkConfig.appId),
      teamId: String(outLinkConfig.teamId),
      tmbId: String(outLinkConfig.tmbId),
      authType: AuthUserTypeEnum.outLink,
      apikey: '',
      isOwner: false,
      canWrite: false,
      outLinkUid: uid
    };
  }
  return authCert(props);
}
