import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { getChatGenerationStatuses } from '@fastgpt/service/core/chat/generationLease';
import { getOutLinkBranding } from '@fastgpt/service/support/outLink/branding/service';
import {
  getTeamCanHideShareBrand,
  getTeamFileUploadLimits
} from '@fastgpt/service/support/wallet/sub/service';
import type { NextApiRequest } from 'next';
import { getAppChatConfig } from '@fastgpt/global/common/app/chat';
import { authOutLink } from '@fastgpt/service/support/permission/publish/authChat';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { NextAPI } from '@/service/middleware/entry';
import { getRandomUserAvatar } from '@fastgpt/global/support/user/utils';
import { presignVariablesFileUrls } from '@fastgpt/service/core/chat/utils';
import {
  InitOutLinkChatQuerySchema,
  InitOutLinkChatResponseSchema,
  type InitOutLinkChatResponseType
} from '@fastgpt/global/openapi/core/chat/outLink/api';
import { ChatGenerateStatusEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getActiveChatInterruptCards } from '@fastgpt/service/core/chat/interrupt/service';
import { buildChatTargetResponse } from '@fastgpt/global/openapi/core/chat/api';

export async function handler(req: NextApiRequest): Promise<InitOutLinkChatResponseType> {
  const { chatId, outLinkAuthData } = parseApiInput({
    req,
    querySchema: InitOutLinkChatQuerySchema
  }).query;
  const { shareId, outLinkUid } = outLinkAuthData;

  // auth link permission
  const { uid, appId, outLinkConfig } = await authOutLink({ shareId, outLinkUid, req });

  const chatRepo = injectRepo(ChatRepoToken);

  // auth app permission
  const [chat, app] = await Promise.all([
    chatId
      ? chatRepo.findInitDetailBySourceChatId({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: String(appId),
          chatId
        })
      : Promise.resolve(null),
    injectRepo(AppRepoToken).findById({ id: appId })
  ]);

  if (!app) {
    throw new Error(AppErrEnum.unExist);
  }

  // auth chat permission
  if (chat && chat.outLinkUid !== uid) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  const generationStatuses = await getChatGenerationStatuses({
    sourceType: ChatSourceTypeEnum.app,
    sourceId: String(appId),
    chatIds: chatId ? [chatId] : []
  });
  const chatGenerateStatus = generationStatuses.get(chatId ?? '') ?? ChatGenerateStatusEnum.done;
  if (chat?.hasBeenRead === false && chatGenerateStatus !== ChatGenerateStatusEnum.generating) {
    await chatRepo.markAsRead({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: String(appId),
      chatId: chat.chatId
    });
    chat.hasBeenRead = true;
  }

  const { nodes, chatConfig } = await getAppLatestVersion(app._id, app);
  const appChatConfig = getAppChatConfig({
    chatConfig,
    storeVariables: chat?.variableList,
    storeWelcomeText: chat?.welcomeText,
    isPublicFetch: false
  });
  const pluginInputs =
    chat?.pluginInputs ??
    nodes?.find((node) => node.flowNodeType === FlowNodeTypeEnum.pluginInput)?.inputs ??
    [];

  const variables = await presignVariablesFileUrls({
    variables: chat?.variables,
    variableConfig: appChatConfig.variables
  });

  const [branding, uploadLimits, activeInterrupts] = await Promise.all([
    getOutLinkBranding({
      outLink: outLinkConfig,
      getTeamCanHideShareBrand
    }),
    getTeamFileUploadLimits(String(outLinkConfig.teamId)),
    chatId
      ? getActiveChatInterruptCards({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: String(appId),
          chatId,
          teamId: String(outLinkConfig.teamId)
        })
      : Promise.resolve([])
  ]);
  return InitOutLinkChatResponseSchema.parse({
    branding,
    uploadLimits,
    chatId,
    ...buildChatTargetResponse({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: app._id
    }),
    title: chat?.customTitle || chat?.title || '',
    userAvatar: getRandomUserAvatar(),
    variables,
    chatGenerateStatus,
    hasBeenRead: chat?.hasBeenRead,
    ...(activeInterrupts.length > 0 ? { activeInterrupts } : {}),
    app: {
      chatConfig: appChatConfig,
      name: app.name,
      avatar: app.avatar ?? undefined,
      intro: app.intro ?? '',
      type: app.type,
      pluginInputs
    }
  });
}

export default NextAPI(handler);
