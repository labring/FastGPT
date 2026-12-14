import { getErrText } from '@fastgpt/global/common/error/utils';
import {
  InteractivePromptPayloadSchema,
  type InteractivePromptPayload
} from '@fastgpt/global/core/workflow/template/system/interactive/type';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import {
  AgentUsageModuleName,
  type AgentLoopPause
} from '../../../../../../ai/llm/agentLoop/interface';
import type { AgentLoopCoreResult } from '../../domain/result';
import { agentLoopUsagesToChatNodeUsages } from '../../adapter/usage';
import {
  getAgentLoopCoreFinalMessageReasoning,
  getAgentLoopCoreFinalMessageText
} from './messages';

export type AgentLoopCoreOutputSummary<TChildrenResponse = unknown> = {
  status: AgentLoopCoreResult<TChildrenResponse>['status'];
  requestIds: string[];
  firstTokenTime?: number;
  completeMessages: AgentLoopCoreResult<TChildrenResponse>['completeMessages'];
  assistantResponses: AgentLoopCoreResult<TChildrenResponse>['assistantResponses'];
  finishReason: AgentLoopCoreResult<TChildrenResponse>['finishReason'];
  usages: ChatNodeUsageType[];
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  llmTotalPoints: number;
  errorText?: string;
  finalText?: string;
  reasoningText?: string;
  /** 叶子直调交互（agentAsk / workflowBuilderPreview）；子工具挂起通过 pause 透传。 */
  interactive?: InteractivePromptPayload;
  /** 完整底层暂停对象（含并发批次多工具暂停 pausedTools）。 */
  pause?: AgentLoopPause<TChildrenResponse>;
};

const summarizeAgentCallUsages = (usages: ChatNodeUsageType[] = []) =>
  usages
    .filter((usage) => usage.moduleName === AgentUsageModuleName.agentCall)
    .reduce(
      (summary, usage) => ({
        inputTokens: summary.inputTokens + (usage.inputTokens || 0),
        outputTokens: summary.outputTokens + (usage.outputTokens || 0),
        cacheReadTokens: summary.cacheReadTokens + (usage.cacheReadTokens ?? 0),
        cacheCreationTokens: summary.cacheCreationTokens + (usage.cacheCreationTokens ?? 0),
        llmTotalPoints: summary.llmTotalPoints + (usage.totalPoints || 0)
      }),
      {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        llmTotalPoints: 0
      }
    );

/**
 * 归一化 agent-loop core result 的通用输出字段。
 *
 * 这里只处理 loop 结果语义：token/积分、finishReason、errorText、finalText、
 * ask 和 tool pause。具体 workflow 节点要返回哪些 key，仍由节点外壳决定。
 */
export const summarizeAgentLoopCoreResult = <TChildrenResponse = unknown>(
  result: AgentLoopCoreResult<TChildrenResponse>
): AgentLoopCoreOutputSummary<TChildrenResponse> => {
  // result.usages 保留本轮所有实际 push 记录；节点的 LLM 字段只统计父 Agent 模型调用，
  // 工具和压缩积分由各自 nodeResponse/tool detail 汇总，避免 ToolCall 父节点重复计分。
  const usages = agentLoopUsagesToChatNodeUsages(result.usages);
  const usageSummary = summarizeAgentCallUsages(usages);
  // 叶子直调交互通过 InteractivePromptPayloadSchema 校验，子工具挂起通过 pause 透传给节点外壳。
  const parsedInteractive = InteractivePromptPayloadSchema.safeParse(result.pause?.interactive);
  // abort 既用于用户主动停止，也可能是 provider 结束暂停轮次的控制信号，不应展示为错误。
  // 失败原因由 errorText 与 nodeResponse.errorText 独立承载，不再混入普通答复正文 finalText。
  const errorText = result.status === 'error' ? getErrText(result.error) : undefined;
  const messageText = getAgentLoopCoreFinalMessageText(result.assistantMessages);
  const finalText = messageText || undefined;

  return {
    status: result.status,
    requestIds: result.requestIds,
    firstTokenTime: result.firstTokenTime,
    completeMessages: result.completeMessages,
    assistantResponses: result.assistantResponses,
    finishReason: result.finishReason,
    usages,
    inputTokens: usageSummary.inputTokens,
    outputTokens: usageSummary.outputTokens,
    cacheReadTokens: usageSummary.cacheReadTokens,
    cacheCreationTokens: usageSummary.cacheCreationTokens,
    llmTotalPoints: usageSummary.llmTotalPoints,
    errorText,
    finalText,
    reasoningText: getAgentLoopCoreFinalMessageReasoning(result.assistantMessages),
    interactive: parsedInteractive.success ? parsedInteractive.data : undefined,
    ...(result.pause ? { pause: result.pause } : {})
  };
};
