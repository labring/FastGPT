import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { authSandboxSession } from '@/service/core/sandbox/auth';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  SandboxCheckExistBodySchema,
  SandboxCheckExistResponseSchema,
  type SandboxCheckExistResponse
} from '@fastgpt/global/openapi/core/ai/sandbox/api';
import { checkSandboxSessionExist } from '@fastgpt/service/core/ai/sandbox/interface/session';
import { buildSandboxClientQueryFromChatSource } from '@fastgpt/service/core/ai/sandbox/interface/runtime';
import { resolveSandboxSessionAvailability } from '@/service/core/sandbox/access';

async function handler(req: ApiRequestProps): Promise<SandboxCheckExistResponse> {
  const { customUid, authProxy, sourceType, sourceId, chatId, outLinkAuthData } = parseApiInput({
    req,
    bodySchema: SandboxCheckExistBodySchema
  }).body;

  const authResult = await authSandboxSession({
    customUid,
    authProxy,
    req,
    sourceType,
    sourceId,
    chatId,
    outLinkAuthData,
    allowMissingChat: true
  });
  const { uid, sourceType: resolvedSourceType, sourceId: resolvedSourceId } = authResult;
  const availability = await resolveSandboxSessionAvailability(authResult);

  // 当前会话在产品态不可用（如父应用未开沙箱而子 Agent 复用同一物理容器）时，
  // 对外固定返回 exists: false 并保留 unavailableReason，避免顶栏误亮或跨空白会话污染。
  if (!availability.available) {
    return SandboxCheckExistResponseSchema.parse({
      exists: false,
      unavailableReason: availability.reason
    });
  }

  // 新空白 App 会话尚未落库时不查询物理沙盒实例，避免存在性探测且防止误亮旧沙盒图标。
  if (resolvedSourceType === ChatSourceTypeEnum.app && !authResult.chat) {
    return SandboxCheckExistResponseSchema.parse({
      exists: false
    });
  }
  if (!uid) {
    throw ChatErrEnum.unAuthChat;
  }

  const sandboxQuery = buildSandboxClientQueryFromChatSource({
    sourceType: resolvedSourceType,
    sourceId: resolvedSourceId,
    userId: uid,
    chatId
  });

  return SandboxCheckExistResponseSchema.parse({
    exists: await checkSandboxSessionExist(sandboxQuery)
  });
}

export default NextAPI(handler);
