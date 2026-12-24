import { getChatGenerationLeaseState } from '@fastgpt/service/core/chat/generationLease';
import type { NextApiRequest, NextApiResponse } from 'next';
import { NextAPI } from '@/service/middleware/entry';
import {
  assertTestChatWriteAccess,
  authChatTargetCrud,
  isTestChatRecord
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
  assertTestChatWriteAccess({
    isTestChat: isTestChatRecord(authRes.chat),
    authType: authRes.authType,
    isProxy: authRes.isProxy,
    canWrite: authRes.canWrite
  });
  const resolvedSourceId = authRes.sourceId;

  // 先读取当前活跃租约中的 runId，将停止信号绑定到目标运行轮次，防止旧代次清理误删新一轮停止信号。
  const leaseBeforeStop = await getChatGenerationLeaseState({
    sourceType,
    sourceId: resolvedSourceId,
    chatId
  });

  // Stop API 只负责可靠写入停止标记；客户端收到确认后会主动断开当前流。
  await setAgentRuntimeStop({
    sourceType,
    sourceId: resolvedSourceId,
    chatId,
    ...(leaseBeforeStop.runId ? { runId: leaseBeforeStop.runId } : {})
  });

  const leaseAfterStop = await getChatGenerationLeaseState({
    sourceType,
    sourceId: resolvedSourceId,
    chatId
  });

  return StopV2ChatResponseSchema.parse({
    success: true,
    // 兼容旧客户端字段：接口不再等待后台收尾，因此不确认 completed。
    completed: false,
    chatGenerateStatus: leaseAfterStop.status ?? ChatGenerateStatusEnum.done
  });
}

export default NextAPI(handler);
