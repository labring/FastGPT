import { z } from 'zod';
import { ChatSourceTypeSchema } from '@fastgpt/global/core/chat/schema';
import { ChatAuthProxySchema } from '@fastgpt/global/support/permission/chat';

// 只持久化已验证的会话目标，禁止将 outLinkAuthData 原始凭据带入 Redis。
export const ExportChatTargetSchema = z.object({
  sourceType: ChatSourceTypeSchema,
  sourceId: z.string().min(1),
  chatId: z.string().min(1),
  customUid: z.string().optional(),
  authProxy: ChatAuthProxySchema.optional(),
  // 外链鉴权已将受保护链接绑定到成员，匿名链接仅绑定访客，不依赖站点登录态。
  verifiedShare: z.object({ shareId: z.string().min(1), uid: z.string().min(1) }).optional()
});
