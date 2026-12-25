import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { ChatSubagentItemRepoToken } from '@fastgpt/dal/db/repos/chatSubagentItem/repo';
import { hasVisibleAIChatValueContent } from '@fastgpt/global/core/chat/adapt';
import { removeAIResponseCite } from '@fastgpt/global/core/chat/utils';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import {
  GetSubAgentItemsQuerySchema,
  GetSubAgentItemsResponseSchema,
  type GetSubAgentItemsResponseType
} from '@fastgpt/global/openapi/core/chat/record/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { sanitizeVisibleAIResponseValues } from '@fastgpt/service/core/chat/controller';
import { hydrateSubagentRuns } from '@fastgpt/service/core/chat/offload';

/**
 * 懒加载指定子 Agent 单轮执行步骤（按根会话权限统一鉴权，与实时 SSE 流式结构同构）。
 */
export async function handler(req: ApiRequestProps): Promise<GetSubAgentItemsResponseType> {
  const {
    customUid,
    authProxy,
    sourceType,
    sourceId,
    chatId,
    subSessionId,
    runSeq,
    outLinkAuthData
  } = parseApiInput({ req, querySchema: GetSubAgentItemsQuerySchema }).query;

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

  const isOutLink = authRes.authType === AuthUserTypeEnum.outLink;
  // 外链关闭运行状态展示时直接返回空，避免泄露子 Agent 内部执行细节。
  if (isOutLink && authRes.showRunningStatus === false) {
    return GetSubAgentItemsResponseSchema.parse([]);
  }

  const [run] = await injectRepo(ChatSubagentItemRepoToken).findRunsBySubSession({
    teamId: authRes.teamId,
    rootSourceType: authRes.sourceType,
    rootSourceId: authRes.sourceId,
    rootChatId: chatId,
    subSessionId,
    runSeq
  });
  if (!run) {
    return GetSubAgentItemsResponseSchema.parse([]);
  }

  // Option A：外链及无写/日志审计权限的用户严禁查看父轮次已软删的子 Agent 轨迹；写权限或 readChatLog 对话日志角色允许回看。
  const canInspectDeleted =
    !isOutLink && (authRes.canWrite || Boolean(authRes.app?.permission?.hasReadChatLogPer));
  if (!canInspectDeleted) {
    const parentAlive = await injectRepo(ChatItemRepoToken).findByDataId({
      sourceType: authRes.sourceType,
      sourceId: authRes.sourceId,
      chatId,
      dataId: run.rootChatItemDataId,
      includeDeleted: false
    });
    if (!parentAlive) {
      return GetSubAgentItemsResponseSchema.parse([]);
    }
  }

  const [hydratedRun] = await hydrateSubagentRuns({
    runs: [run],
    sourceType: authRes.sourceType,
    sourceId: authRes.sourceId
  });
  const hideSkills = isOutLink && authRes.showSkillReferences === false;
  let steps = sanitizeVisibleAIResponseValues(hydratedRun.steps).flatMap((step) => {
    const next =
      hideSkills && step.skills?.length
        ? (() => {
            const { skills: _omitSkills, ...rest } = step;
            return rest;
          })()
        : step;
    return !next.hideInUI && hasVisibleAIChatValueContent(next) ? [next] : [];
  });

  if (!authRes.showCite) {
    steps = removeAIResponseCite(steps, false);
  }

  return GetSubAgentItemsResponseSchema.parse(steps);
}

export default NextAPI(handler);
