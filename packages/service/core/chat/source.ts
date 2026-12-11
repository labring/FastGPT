import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

export type ChatSourceParams = {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
};

/**
 * 将业务层 source 语义映射到 chat 三表的历史物理字段。
 *
 * 第一版不重命名 Mongo 字段，所有新写入仍写入 `appId`，但业务含义为
 * `sourceId`。调用方必须通过该 helper 写入，避免再次把 skillId 伪装成 appId。
 */
export function buildChatSourceWriteFields({ sourceType, sourceId }: ChatSourceParams) {
  return {
    sourceType,
    appId: sourceId
  };
}
