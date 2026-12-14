import { requiresExplicitChatSourceType } from '@fastgpt/global/common/chat/source';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ChatSourceTypeSchema } from '@fastgpt/global/core/chat/schema';

/** chats、chatitems 与 chat_item_responses 共用的物理来源范围。只有缺失字段兼容历史 App，显式 null 不归属任何来源。 */
export const buildChatSourceTypeFilter = (sourceType: ChatSourceTypeEnum) => {
  const validSourceType = ChatSourceTypeSchema.parse(sourceType);
  if (validSourceType === ChatSourceTypeEnum.app) {
    return { $or: [{ sourceType: ChatSourceTypeEnum.app }, { sourceType: { $exists: false } }] };
  }
  if (requiresExplicitChatSourceType(validSourceType)) {
    return { sourceType: validSourceType };
  }
  const exhaustiveCheck: never = validSourceType;
  throw new Error(`Unsupported chat source type: ${exhaustiveCheck}`);
};
