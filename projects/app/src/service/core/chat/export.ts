import { z } from 'zod';
import { ChatSourceTypeSchema } from '@fastgpt/global/core/chat/schema';
import { ChatAuthProxySchema } from '@fastgpt/global/support/permission/chat';
import { parseHeaderCert } from '@fastgpt/service/support/permission/auth/common';
import { readRequestSessionCredentials } from '@fastgpt/service/support/user/session/http';
import type { ApiRequestProps } from '@fastgpt/next/type';

// 只持久化已验证的会话目标，禁止将 outLinkAuthData 原始凭据带入 Redis。
export const ExportChatTargetSchema = z.object({
  sourceType: ChatSourceTypeSchema,
  sourceId: z.string().min(1),
  chatId: z.string().min(1),
  customUid: z.string().optional(),
  authProxy: ChatAuthProxySchema.optional(),
  verifiedShare: z.object({ shareId: z.string().min(1), uid: z.string().min(1) }).optional()
});
export type ExportChatTarget = z.output<typeof ExportChatTargetSchema>;

export async function getExportSessionScope(req: ApiRequestProps) {
  if (readRequestSessionCredentials(req).channel === 'none') return [];
  const { teamId, tmbId } = await parseHeaderCert({ req, authToken: true });
  return [teamId, tmbId];
}
