export type WorkflowNodeResponseWriteConfig = {
  /** 是否把本轮 nodeResponse rows 持久化到 chat_item_responses。 */
  persistToDb: boolean;
  /** 是否在请求内保留 flat nodeResponses，供接口最终返回 responseData。 */
  retainInMemory: boolean;
  /** 入口工厂默认按 `Boolean(chatId) && persistToDb && !isSkipSaveChatId(chatId)` fail-closed 开启，内联/回退落库走父行 touchActiveRoundForPersist 互斥锁；独立无 chats 表单测可显式传 false。 */
  guardParentChat?: boolean;
};
