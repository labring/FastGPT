import { AgentAskInteractiveSchema } from '@fastgpt/global/core/ai/agent/type';
import { parseAgentAskArguments } from '@fastgpt/global/core/ai/agent/utils';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import type { AgentLoopEvent } from '../../../../../../ai/llm/agentLoop/interface';
import { AgentNodeResponseDisplay } from '../../domain/constants';
import { parseJsonArgs } from '../../../../../../ai/utils';
import { getOptionalToolInput } from '../../../../utils/toolInput';
import { stripAgentLoopCoreChildTotalPoints } from './children';
import { createAgentLoopCoreCompressNodeResponse } from './compress';
import type { AgentLoopCoreToolDisplayInfo } from '../../domain/toolInfo';

type ToolRunEndEvent = Extract<AgentLoopEvent, { type: 'tool_run_end' }>;
type PlanOperationEvent = Extract<AgentLoopEvent, { type: 'plan_operation' }>;
type ToolInteractiveEvent = Extract<AgentLoopEvent, { type: 'tool_interactive' }>;
type ToolResponseCompressEvent = NonNullable<ToolRunEndEvent['toolResponseCompress']>;
type AgentPlanStatus = NonNullable<ChatHistoryItemResType['agentPlanStatus']>;

type PendingToolResult = {
  usages: ChatNodeUsageType[];
  nodeResponse?: ChatHistoryItemResType;
};

export type CreateAgentLoopCoreNodeResponseEventCollectorParams = {
  node: {
    nodeId: string;
    flowNodeType: FlowNodeTypeEnum;
    catchError?: boolean;
  };
  nodeResponses?: ChatHistoryItemResType[];
  appendNodeResponse?: (nodeResponse: ChatHistoryItemResType) => void;
  /** ToolCall 的主模型 response 由外层 nodeResponse 承载，内部 loop 只收集工具相关 response。 */
  collectAgentCallNodeResponse?: boolean;
  getToolInfo: (name: string) => AgentLoopCoreToolDisplayInfo;
};

const getUsageTotalPoints = (usages: ChatNodeUsageType[] = []) =>
  usages.reduce((sum, item) => sum + (item.totalPoints || 0), 0);

const getFirstUsage = (event: { usages?: ChatNodeUsageType[] }) => event.usages?.find(Boolean);

/**
 * 创建 agent-loop event 到 workflow nodeResponses 的收集器。
 *
 * 这个 collector 只维护运行详情，不处理 SSE 和 assistantResponses。调用方需要在
 * executeTool 返回后先 cacheToolResult，再把后续 tool_run_end 事件交给 emitEvent。
 */
export const createAgentLoopCoreNodeResponseEventCollector = ({
  node,
  nodeResponses,
  appendNodeResponse,
  collectAgentCallNodeResponse = true,
  getToolInfo
}: CreateAgentLoopCoreNodeResponseEventCollectorParams) => {
  const appendedCallIds = new Set<string>();
  const appendedLlmRequestIds = new Set<string>();
  const appendedCompressRequestKeys = new Set<string>();
  const pendingToolResultMap = new Map<string, PendingToolResult>();
  const append =
    appendNodeResponse ??
    ((nodeResponse: ChatHistoryItemResType) => nodeResponses?.push(nodeResponse));

  const cacheToolResult = ({
    callId,
    usages,
    nodeResponse
  }: {
    callId: string;
    usages: ChatNodeUsageType[];
    nodeResponse?: ChatHistoryItemResType;
  }) => {
    pendingToolResultMap.set(callId, {
      usages,
      nodeResponse
    });
  };

  const createToolResponseCompressNodeResponse = (
    compress: ToolResponseCompressEvent
  ): ChatHistoryItemResType => {
    return createAgentLoopCoreCompressNodeResponse({
      moduleName: AgentNodeResponseDisplay.toolResponseCompress.moduleName,
      moduleType: node.flowNodeType,
      moduleLogo: AgentNodeResponseDisplay.toolResponseCompress.moduleLogo,
      modelName: compress.modelName,
      usage: compress.usage,
      requestIds: compress.requestIds,
      seconds: compress.seconds,
      textOutput: compress.response
    });
  };

  const getPlanOperationStatus = (event: PlanOperationEvent): AgentPlanStatus => {
    if (event.operation === 'set_plan') {
      return 'set_plan';
    }

    return 'update_plan';
  };

  const createFallbackToolNodeResponse = ({
    call,
    response,
    usages,
    seconds,
    errorMessage
  }: {
    call: ToolRunEndEvent['call'];
    response: string;
    usages?: ChatNodeUsageType[];
    seconds: number;
    errorMessage?: string;
  }): ChatHistoryItemResType => {
    const toolInfo = getToolInfo(call.function.name);
    const parsedInput = parseJsonArgs(call.function.arguments);

    return {
      id: call.id,
      nodeId: call.id,
      moduleType: FlowNodeTypeEnum.tool,
      moduleName: toolInfo.name || call.function.name,
      moduleLogo: toolInfo.avatar,
      runningTime: seconds,
      ...getOptionalToolInput(parsedInput),
      toolRes: response,
      totalPoints: getUsageTotalPoints(usages),
      ...(errorMessage ? { errorText: errorMessage } : {})
    };
  };

  const appendPlanOperationNodeResponse = (event: PlanOperationEvent) => {
    if (!event.id) return;
    if (appendedCallIds.has(event.id)) return;
    appendedCallIds.add(event.id);

    append(
      stripAgentLoopCoreChildTotalPoints({
        id: `${node.nodeId}-plan-${event.id}`,
        nodeId: `${node.nodeId}-plan-${event.id}`,
        moduleName: AgentNodeResponseDisplay.plan.moduleName,
        moduleType: node.flowNodeType,
        moduleLogo: AgentNodeResponseDisplay.plan.moduleLogo,
        runningTime: event.seconds,
        agentPlanResult: event.message,
        agentPlanStatus: getPlanOperationStatus(event)
      })
    );
  };

  const appendAskNodeResponse = (event: ToolInteractiveEvent) => {
    const parsed = AgentAskInteractiveSchema.safeParse(event.interactive);
    if (!parsed.success || parsed.data.params.toolCallId !== event.call.id) return;
    const ask = parseAgentAskArguments(parsed.data.params.arguments);
    if (!ask || appendedCallIds.has(event.call.id)) return;
    appendedCallIds.add(event.call.id);

    append(
      stripAgentLoopCoreChildTotalPoints({
        id: `${node.nodeId}-ask-${event.call.id}`,
        nodeId: `${node.nodeId}-ask-${event.call.id}`,
        moduleName: AgentNodeResponseDisplay.ask.moduleName,
        moduleType: node.flowNodeType,
        moduleLogo: AgentNodeResponseDisplay.ask.moduleLogo,
        runningTime: 0,
        textOutput: ask.questions.map((question) => question.question).join('\n')
      })
    );
  };

  const appendAgentCallNodeResponse = (
    event: Extract<AgentLoopEvent, { type: 'llm_request_end' }>
  ) => {
    if (!collectAgentCallNodeResponse) return;
    if (appendedLlmRequestIds.has(event.requestId)) return;
    appendedLlmRequestIds.add(event.requestId);

    const usage = getFirstUsage(event);
    append({
      id: `${node.nodeId}-${event.requestIndex}-${event.requestId}`,
      nodeId: `${node.nodeId}-main_agent-${event.requestIndex}`,
      moduleName: AgentNodeResponseDisplay.master.moduleName,
      moduleType: node.flowNodeType,
      moduleLogo: AgentNodeResponseDisplay.master.moduleLogo,
      runningTime: event.seconds,
      modelId: usage?.modelId,
      model: event.modelName,
      llmRequestIds: [event.requestId],
      inputTokens: usage?.inputTokens,
      outputTokens: usage?.outputTokens,
      cacheReadTokens: usage?.cacheReadTokens,
      cacheCreationTokens: usage?.cacheCreationTokens,
      totalPoints: usage?.totalPoints,
      finishReason: event.finishReason,
      textOutput: event.answerText,
      reasoningText: event.reasoningText,
      firstTokenTime: event.firstTokenTime,
      ...(event.error
        ? {
            errorText: getErrText(event.error),
            ...(node.catchError ? { errorCaptured: true } : {})
          }
        : {})
    });
  };

  const appendMessageCompressNodeResponse = (
    event: Extract<AgentLoopEvent, { type: 'after_message_compress' }>
  ) => {
    const requestKey = event.requestIds.join(',') || event.contextCheckpoint;
    if (requestKey && appendedCompressRequestKeys.has(requestKey)) return;
    if (requestKey) appendedCompressRequestKeys.add(requestKey);

    append(
      createAgentLoopCoreCompressNodeResponse({
        moduleName: AgentNodeResponseDisplay.contextCompress.moduleName,
        moduleType: node.flowNodeType,
        moduleLogo: AgentNodeResponseDisplay.contextCompress.moduleLogo,
        modelName: event.modelName,
        usage: getFirstUsage(event),
        requestIds: event.requestIds,
        seconds: event.seconds
      })
    );
  };

  const createToolNodeResponse = (event: ToolRunEndEvent): ChatHistoryItemResType => {
    const pendingResult = pendingToolResultMap.get(event.call.id);
    const usages = pendingResult?.usages || event.usages;
    const toolNodeResponse =
      (event.metadata as ChatHistoryItemResType | undefined) ||
      pendingResult?.nodeResponse ||
      createFallbackToolNodeResponse({
        call: event.call,
        response: event.response,
        usages,
        seconds: event.seconds,
        errorMessage: event.errorMessage
      });
    return {
      ...toolNodeResponse,
      runningTime: toolNodeResponse.runningTime ?? event.seconds,
      toolRes: toolNodeResponse.toolRes ?? event.response,
      totalPoints: toolNodeResponse.totalPoints ?? getUsageTotalPoints(usages),
      ...(event.errorMessage ? { errorText: event.errorMessage } : {})
    };
  };

  const appendToolNodeResponse = (event: ToolRunEndEvent) => {
    if (appendedCallIds.has(event.call.id)) return;
    appendedCallIds.add(event.call.id);

    const toolNodeResponse = createToolNodeResponse(event);
    append(toolNodeResponse);
    if (event.toolResponseCompress) {
      append({
        ...createToolResponseCompressNodeResponse(event.toolResponseCompress),
        parentId: toolNodeResponse.id
      });
    }
    pendingToolResultMap.delete(event.call.id);
  };

  const emitEvent = (event: AgentLoopEvent) => {
    switch (event.type) {
      case 'llm_request_end':
        appendAgentCallNodeResponse(event);
        return;
      case 'after_message_compress':
        appendMessageCompressNodeResponse(event);
        return;
      case 'tool_run_end':
        appendToolNodeResponse(event);
        return;
      case 'plan_operation':
        appendPlanOperationNodeResponse(event);
        return;
      case 'tool_interactive':
        appendAskNodeResponse(event);
        return;
      default:
        return;
    }
  };

  return {
    cacheToolResult,
    emitEvent
  };
};
