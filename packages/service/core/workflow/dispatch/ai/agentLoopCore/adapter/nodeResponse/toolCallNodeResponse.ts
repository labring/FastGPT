import { pickUsedCacheTokens } from '@fastgpt/global/support/wallet/usage/tools';

export type CreateAgentLoopCoreToolCallNodeResponseParams = {
  totalPoints: number;
  toolCallInputTokens: number;
  toolCallOutputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  modelName: string;
  query: string;
  finishReason: string;
  requestIds: string[];
  firstTokenTime?: number;
};

/**
 * 组装 ToolCall 节点的顶层 nodeResponse。
 *
 * 这是 workflow adapter 层展示结构，不属于底层 agent-loop result；子工具详情由响应 Context 独立发布，不再内嵌到顶层响应。
 */
export const createAgentLoopCoreToolCallNodeResponse = ({
  totalPoints,
  toolCallInputTokens,
  toolCallOutputTokens,
  cacheReadTokens,
  cacheCreationTokens,
  modelName,
  query,
  finishReason,
  requestIds,
  firstTokenTime
}: CreateAgentLoopCoreToolCallNodeResponseParams): Record<string, unknown> => ({
  totalPoints,
  toolCallInputTokens,
  toolCallOutputTokens,
  ...pickUsedCacheTokens({ cacheReadTokens, cacheCreationTokens }),
  model: modelName,
  query,
  finishReason,
  llmRequestIds: requestIds,
  firstTokenTime
});
