import type { ApiRequestProps } from '@fastgpt/next/type';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { NextAPI } from '@/service/middleware/entry';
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
import { addPreviewUrlToChatItems } from '@fastgpt/service/core/chat/utils';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  GetRecordsV2BodySchema,
  GetRecordsV2ResponseSchema,
  type GetRecordsV2ResponseType
} from '@fastgpt/global/openapi/core/chat/record/api';

async function handler(req: ApiRequestProps): Promise<GetRecordsV2ResponseType> {
  const {
    customUid,
    authProxy,
    sourceType,
    sourceId,
    chatId,
    loadCustomFeedbacks = false,
    type = GetChatTypeEnum.normal,
    pageSize,
    initialId,
    nextId,
    prevId,
    includeDeleted = false,
    outLinkAuthData
  } = parseApiInput({ req, bodySchema: GetRecordsV2BodySchema }).body;

  if (!chatId) {
    return GetRecordsV2ResponseSchema.parse({
      list: [],
      total: 0,
      hasMorePrev: false,
      hasMoreNext: false,
      prevCursor: null,
      nextCursor: null
    });
  }

  const authRes = await authChatTargetCrud({
    customUid,
    authProxy,
    req,
    authToken: true,
    authApiKey: true,
    outLinkAuthData,
    sourceType,
    sourceId,
    chatId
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
      ? (`${commonField} customFeedbacks isFeedbackRead deleteTime` as const)
      : commonField,
    [GetChatTypeEnum.outLink]: commonField,
    [GetChatTypeEnum.home]: commonField
  } as const;

  const result = await getChatItems({
    includeDeleted,
    sourceType: resolvedSourceType,
    sourceId: resolvedSourceId,
    chatId,
    field: fieldMap[type],
    limit: pageSize,
    initialId,
    prevId,
    nextId,
    completeRound: true,
    nodeResponseMode: isPlugin ? 'full' : 'preview'
  });

  result.histories = stripInternalInteractiveFields(result.histories);
  result.histories = await reconcileTailPendingInterruptsWithCheckpoint({
    sourceType: resolvedSourceType,
    sourceId: resolvedSourceId,
    chatId,
    teamId: authRes.teamId,
    histories: result.histories,
    hasMoreNext: result.hasMoreNext
  });

  // Presign file urls
  result.histories = await addPreviewUrlToChatItems({
    histories: result.histories,
    type: isPlugin ? 'workflowTool' : 'chatFlow'
  });

  // Remove important information
  if (isOutLink && appType !== AppTypeEnum.workflowTool) {
    result.histories = result.histories.map((rawItem) => {
      if (rawItem.obj !== ChatRoleEnum.AI) return rawItem;

      const item = sanitizeOutLinkChatHistoryItem(rawItem, {
        showCite: authRes.showCite,
        showFullText: authRes.showFullText
      });
      if (authRes.showRunningStatus === false) {
        item.value = item.value.filter(
          (v) =>
            v.text?.content ||
            v.reasoning?.content ||
            v.interactive ||
            v.plan ||
            // 不返回 tool 和 skill
            (!v.tools && !v.skills)
        );
      } else if (authRes.showSkillReferences === false) {
        item.value = item.value.filter((v) => !v.skills);
      }
      return item;
    });
  } else if (isOutLink && appType === AppTypeEnum.workflowTool) {
    result.histories.forEach((item) => {
      if (item.obj === ChatRoleEnum.AI && item.responseData) {
        item.responseData = sanitizeNodeResponseQuotes({
          nodeResponses: stripModerationRecordsFromNodeResponses(item.responseData),
          isPublicShare: true,
          showCite: authRes.showCite,
          showFullText: authRes.showFullText,
          aiResponseValue: item.value
        });
      }
    });
  } else {
    result.histories.forEach((item) => {
      if (item.obj === ChatRoleEnum.AI && item.responseData) {
        const stripped = stripInternalQuoteFieldsFromNodeResponses(item.responseData);
        item.responseData =
          authRes.canWrite === false ? stripModerationRecordsFromNodeResponses(stripped) : stripped;
      }
    });
  }
  if (!authRes.showCite) {
    result.histories.forEach((item) => {
      if (item.obj === ChatRoleEnum.AI) {
        item.value = removeAIResponseCite(item.value, false);
      }
    });
  }

  const list = isPlugin
    ? result.histories
    : transformPreviewHistories(result.histories, authRes.showCite);
  const first = list[0];
  const last = list.at(-1);

  return GetRecordsV2ResponseSchema.parse({
    list: list.map((item) => ({
      ...item,
      // 已弃用的兼容别名；聊天业务使用 dataId，旧客户端暂时继续接收 id。
      id: item.dataId!
    })),
    total: result.total,
    hasMorePrev: result.hasMorePrev,
    hasMoreNext: result.hasMoreNext,
    // 分页结果已补齐轮次边界，游标只需携带 dataId，角色由翻页方向确定。
    prevCursor: result.hasMorePrev && first ? first.dataId : null,
    nextCursor: result.hasMoreNext && last ? last.dataId : null
  });
}

export default NextAPI(handler);
