import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import {
  sanitizeOutLinkChatHistoryItem,
  transformPreviewHistories
} from '@/global/core/chat/utils';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getChatItems } from '@fastgpt/service/core/chat/controller';
import { stripInternalInteractiveFields } from '@fastgpt/service/core/chat/interactiveCard';
import { reconcileTailPendingInterruptsWithCheckpoint } from '@fastgpt/service/core/chat/interrupt/service';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import {
  ChatRoleEnum,
  ChatSourceTypeEnum,
  GetChatTypeEnum
} from '@fastgpt/global/core/chat/constants';
import {
  sanitizeNodeResponseQuotes,
  stripInternalQuoteFieldsFromNodeResponses,
  stripModerationRecordsFromNodeResponses,
  removeAIResponseCite
} from '@fastgpt/global/core/chat/utils';
import { parsePaginationRequest } from '@fastgpt/service/common/api/pagination';
import { addPreviewUrlToChatItems } from '@fastgpt/service/core/chat/utils';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  GetPaginationRecordsBodySchema,
  GetPaginationRecordsResponseSchema,
  type GetPaginationRecordsResponseType
} from '@fastgpt/global/openapi/core/chat/record/api';
import { getChatItemValueType } from '@/service/core/chat/utils';

export async function handler(req: ApiRequestProps): Promise<GetPaginationRecordsResponseType> {
  const {
    customUid,
    authProxy,
    sourceType,
    sourceId,
    chatId,
    loadCustomFeedbacks = false,
    type = GetChatTypeEnum.normal,
    outLinkAuthData
  } = parseApiInput({ req, bodySchema: GetPaginationRecordsBodySchema }).body;

  const { offset, pageSize } = parsePaginationRequest(req);

  if (!chatId) {
    return {
      list: [],
      total: 0
    };
  }

  const authRes = await authChatTargetCrud({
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
  // 后续查询统一使用鉴权解析后的来源，避免分享链接请求体缺少 sourceType 时降级为普通对话。
  const resolvedSourceType = authRes.sourceType;
  const resolvedSourceId = authRes.sourceId;

  const appType =
    resolvedSourceType === ChatSourceTypeEnum.app
      ? await injectRepo(AppRepoToken).findTypeById({ id: resolvedSourceId })
      : null;

  if (resolvedSourceType === ChatSourceTypeEnum.app && !appType) {
    return Promise.reject(AppErrEnum.unExist);
  }
  const isPlugin = appType === AppTypeEnum.workflowTool;
  const isOutLink = authRes.authType === GetChatTypeEnum.outLink;

  const commonField =
    'obj value adminFeedback userGoodFeedback userBadFeedback time hideInUI durationSeconds errorMsg';
  const fieldMap = {
    [GetChatTypeEnum.normal]: loadCustomFeedbacks
      ? (`${commonField} customFeedbacks` as const)
      : commonField,
    [GetChatTypeEnum.outLink]: commonField,
    [GetChatTypeEnum.home]: commonField
  } as const;

  const {
    total,
    histories: rawHistories,
    hasMoreNext
  } = await getChatItems({
    sourceType: resolvedSourceType,
    sourceId: resolvedSourceId,
    chatId,
    field: fieldMap[type],
    offset,
    limit: pageSize,
    nodeResponseMode: isPlugin ? 'full' : 'preview'
  });

  const sourceHistories = await reconcileTailPendingInterruptsWithCheckpoint({
    sourceType: resolvedSourceType,
    sourceId: resolvedSourceId,
    chatId,
    teamId: authRes.teamId,
    histories: stripInternalInteractiveFields(rawHistories),
    hasMoreNext
  });

  // Presign file urls
  const histories = (
    await addPreviewUrlToChatItems({
      histories: sourceHistories,
      type: isPlugin ? 'workflowTool' : 'chatFlow'
    })
  ).map((rawItem) => {
    let item = rawItem;
    // Remove important information
    if (isOutLink && appType !== AppTypeEnum.workflowTool) {
      if (item.obj === ChatRoleEnum.AI) {
        item = sanitizeOutLinkChatHistoryItem(item, {
          showCite: authRes.showCite,
          showFullText: authRes.showFullText
        });

        if (authRes.showRunningStatus === false) {
          item.value = item.value.filter((v) => !('tool' in v) && !v.tools && !v.skills);
        } else if (authRes.showSkillReferences === false) {
          item.value = item.value.filter((v) => !v.skills);
        }
      }
    } else if (isOutLink && appType === AppTypeEnum.workflowTool) {
      if (item.obj === ChatRoleEnum.AI && item.responseData) {
        item.responseData = sanitizeNodeResponseQuotes({
          nodeResponses: stripModerationRecordsFromNodeResponses(item.responseData),
          isPublicShare: true,
          showCite: authRes.showCite,
          showFullText: authRes.showFullText,
          aiResponseValue: item.value
        });
      }
    } else if (item.obj === ChatRoleEnum.AI && item.responseData) {
      const stripped = stripInternalQuoteFieldsFromNodeResponses(item.responseData);
      item.responseData =
        authRes.canWrite === false ? stripModerationRecordsFromNodeResponses(stripped) : stripped;
    }

    if (!authRes.showCite) {
      if (item.obj === ChatRoleEnum.AI) {
        item.value = removeAIResponseCite(item.value, false);
      }
    }

    // Add value type(适配旧版)
    item.value = item.value.map((value) => ({
      ...value,
      type: getChatItemValueType(value)
    }));
    return item;
  });

  return GetPaginationRecordsResponseSchema.parse({
    list: isPlugin ? histories : transformPreviewHistories(histories, authRes.showCite),
    total
  });
}

export default NextAPI(handler);
