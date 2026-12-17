import { getNanoid } from '@fastgpt/global/common/string/tools';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import type { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import { AgentNodeResponseDisplay } from '../../domain/constants';

export type CreateAgentLoopCoreCompressNodeResponseParams = {
  moduleName: string;
  moduleType: FlowNodeTypeEnum;
  modelName?: string;
  usage?: ChatNodeUsageType;
  requestIds: string[];
  seconds: number;
  textOutput?: string;
  moduleLogo?: string;
};

/**
 * 创建 agent-loop 内部压缩 LLM 调用的 workflow nodeResponse。
 *
 * context compress 和 tool response compress 的基础结构一致；调用方只需要决定
 * moduleName、textOutput 与图标。
 */
export const createAgentLoopCoreCompressNodeResponse = ({
  moduleName,
  moduleType,
  modelName,
  usage,
  requestIds,
  seconds,
  textOutput,
  moduleLogo = AgentNodeResponseDisplay.contextCompress.moduleLogo
}: CreateAgentLoopCoreCompressNodeResponseParams): ChatHistoryItemResType => {
  const validRequestIds = requestIds.filter(Boolean);
  const id = validRequestIds[0] || getNanoid();

  return {
    id,
    nodeId: id,
    moduleName,
    moduleType,
    moduleLogo,
    runningTime: seconds,
    modelId: usage?.modelId,
    model: modelName,
    llmRequestIds: validRequestIds.length ? validRequestIds : undefined,
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
    cacheReadTokens: usage?.cacheReadTokens,
    cacheCreationTokens: usage?.cacheCreationTokens,
    totalPoints: usage?.totalPoints,
    textOutput
  };
};
