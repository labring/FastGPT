import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import {
  getChatGenerationLeaseState,
  getChatGenerationStatuses
} from '@fastgpt/service/core/chat/generationLease';
import type { NextApiRequest, NextApiResponse } from 'next';
import { NextAPI } from '@/service/middleware/entry';
import {
  assertChatInterruptWriteAccess,
  authChatTargetCrud
} from '@fastgpt/service/core/chat/auth';
import { setAgentRuntimeStop } from '@fastgpt/service/core/chat/stop';
import {
  StopV2ChatSchema,
  StopV2ChatResponseSchema,
  type StopV2ChatResponse
} from '@fastgpt/global/openapi/core/chat/controler/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { ChatGenerateStatusEnum } from '@fastgpt/global/core/chat/constants';

async function handler(req: NextApiRequest, _res: NextApiResponse): Promise<StopV2ChatResponse> {
  const {
    body: { customUid, authProxy, sourceType, sourceId, chatId, outLinkAuthData }
  } = parseApiInput({ req, bodySchema: StopV2ChatSchema });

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
  assertChatInterruptWriteAccess({
    chat: authRes.chat,
    authType: authRes.authType,
    apiKeyType: authRes.apiKeyType,
    tmbId: authRes.tmbId,
    isRoot: authRes.isRoot,
    isProxy: authRes.isProxy,
    canWrite: authRes.canWrite
  });
  const resolvedSourceId = authRes.sourceId;

  // Stop API 写入停止标记后同步尽力按 runId 清理热通道 activeRun，阻断停止瞬间并发热提交假成功返回 200。
  await setAgentRuntimeStop({
    sourceType,
    sourceId: resolvedSourceId,
    chatId
  });
  const leaseState = await getChatGenerationLeaseState({
    sourceType,
    sourceId: resolvedSourceId,
    chatId
  }).catch(() => undefined);
  if (leaseState?.status === ChatGenerateStatusEnum.generating && leaseState.runId) {
    await injectRepo(ChatCheckpointRepoToken)
      .clearActiveRun?.({
        sourceType,
        sourceId: resolvedSourceId,
        chatId,
        runId: leaseState.runId
      })
      .catch(() => undefined);
  }

  const generationStatuses = await getChatGenerationStatuses({
    sourceType,
    sourceId: resolvedSourceId,
    chatIds: [chatId]
  });

  return StopV2ChatResponseSchema.parse({
    success: true,
    // 兼容旧客户端字段：接口不再等待后台收尾，因此不确认 completed。
    completed: false,
    chatGenerateStatus: generationStatuses.get(chatId) ?? ChatGenerateStatusEnum.done
  });
}

export default NextAPI(handler);
