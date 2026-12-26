import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall
} from '@fastgpt/global/core/ai/llm/type';

// agentLoop 位于 LLM 底层，不直接依赖 workflow 的交互 schema。
// 恢复子工具时通过 toolCallId 定位断点作用域，并携带 modelResponseId/functionName 保留父响应归属。
export type AgentLoopChildrenInteractiveParams = {
  toolCallId: string;
  modelResponseId?: string;
  functionName?: string;
  /**
   * 仍有同批次未恢复的兄弟暂停工具时置为 true：
   * 恢复完当前 toolCallId 并回填其 tool result 后直接返回（不发起下一轮 LLM 请求），
   * 由上层 Agent 节点从 queuedPausedTools 弹出下一项继续等待用户输入。
   */
  hasRemainingPausedTools?: boolean;
};

/**
 * 恢复交互工具时的运行时参数。
 *
 * toolCallId 来自断点 nodeState；call/messages 由 provider 在本轮
 * 已重建的上下文中补齐，只用于执行工具，不需要进入持久化结构。
 */
export type AgentLoopInteractiveToolExecuteParams = AgentLoopChildrenInteractiveParams & {
  call: ChatCompletionMessageToolCall;
  messages: ChatCompletionMessageParam[];
};
