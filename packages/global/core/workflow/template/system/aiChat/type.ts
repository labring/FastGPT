import z from 'zod';
import { strictEnum } from '../../../../../common/zod/enum';

export const AiChatQuoteSettingsSchema = z.object({
  replyLanguage: z
    .string()
    .trim()
    .max(64)
    .regex(/^(?=.*\S)[^<>\r\n]+$/)
    .default('与问题相同的语言'),
  showCite: z.boolean().default(true),
  additionalRules: z.string().optional()
});
export type AiChatQuoteSettingsType = z.infer<typeof AiChatQuoteSettingsSchema>;

/** @deprecated 仅兼容旧节点的引用角色。 */
export const AiChatQuoteRoleSchema = strictEnum(['user', 'system'] as const, {
  reason: 'AI 对话引用角色协议强校验，parseAiChatQuoteRole 依赖 safeParse 拒绝非法值后再回退默认值'
});
/** @deprecated 仅兼容旧节点的引用角色。 */
export type AiChatQuoteRoleType = z.infer<typeof AiChatQuoteRoleSchema>;

/** @deprecated AI 对话知识库引用的默认角色：放进 user 消息以保持前缀缓存稳定。 */
export const DEFAULT_AI_CHAT_QUOTE_ROLE: AiChatQuoteRoleType = 'user';

/** @deprecated 校验并返回合法的引用角色；非法或缺失值返回 undefined。 */
export const parseAiChatQuoteRole = (value: unknown): AiChatQuoteRoleType | undefined => {
  const parsed = AiChatQuoteRoleSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};

/** @deprecated 归一化引用角色：合法值原样保留，缺失或非法值统一回退默认 user。 */
export const resolveAiChatQuoteRole = (value: unknown): AiChatQuoteRoleType =>
  parseAiChatQuoteRole(value) ?? DEFAULT_AI_CHAT_QUOTE_ROLE;
