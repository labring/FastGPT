import type { NextApiRequest } from 'next';
import {
  CancelChatInterruptBodySchema,
  CancelChatInterruptResponseSchema,
  type CancelChatInterruptResponse
} from '@fastgpt/global/openapi/core/chat/interrupt/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  assertChatInterruptWriteAccess,
  authChatTargetCrud
} from '@fastgpt/service/core/chat/auth';
import { cancelChatActiveInterrupts } from '@fastgpt/service/core/chat/interrupt/service';
import { NextAPI } from '@/service/middleware/entry';

/** 放弃当前会话所有未完成交互：终止在途运行并同事务删除活跃断点、闭合全部 pending 卡片。 */
async function handler(req: NextApiRequest): Promise<CancelChatInterruptResponse> {
  const { sourceType, sourceId, chatId, outLinkAuthData, customUid, authProxy } = parseApiInput({
    req,
    bodySchema: CancelChatInterruptBodySchema
  }).body;

  const auth = await authChatTargetCrud({
    req,
    sourceType,
    sourceId,
    chatId,
    outLinkAuthData,
    customUid,
    authProxy,
    authToken: true,
    authApiKey: true
  });

  if (!auth.chat) {
    return CancelChatInterruptResponseSchema.parse({
      cancelled: false,
      expiredInterruptIds: []
    });
  }

  // 校验交互写入口归属：未发布调试会话仅限写权限登录态，禁止 ReadChatLog 跨人代写或 App API Key 操作 online 会话。
  assertChatInterruptWriteAccess({
    chat: auth.chat,
    authType: auth.authType,
    apiKeyType: auth.apiKeyType,
    tmbId: auth.tmbId,
    isRoot: auth.isRoot,
    isProxy: auth.isProxy,
    canWrite: auth.canWrite
  });

  const { cancelled, expiredInterruptIds } = await cancelChatActiveInterrupts({
    sourceType,
    sourceId: auth.sourceId,
    chatId,
    teamId: auth.teamId
  });

  return CancelChatInterruptResponseSchema.parse({
    cancelled,
    expiredInterruptIds
  });
}

export default NextAPI(handler);
