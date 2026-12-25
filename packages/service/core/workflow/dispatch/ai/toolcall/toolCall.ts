import type {
  ChatCompletionMessageParam,
  CompletionFinishReason
} from '@fastgpt/global/core/ai/llm/type';
import { ChatCompletionRequestMessageRoleEnum } from '@fastgpt/global/core/ai/constants';
import type { DispatchToolModuleProps } from './type';
import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import { normalizeAgentLoopUsages } from '../../../../ai/llm/agentLoop/interface';
import {
  PendingInterruptEntrySchema,
  type PendingInterruptEntry
} from '@fastgpt/global/core/workflow/checkpoint/type';
import type { ToolInfo } from './hooks/useToolCatalog';
import {
  createAgentLoopCoreRuntimeEnvironment,
  createAgentLoopCoreRuntimeWithEnvironment,
  buildAgentLoopCoreInput,
  runAgentLoopCoreWithSummary
} from '../agentLoopCore/interface';
import { createAgentLoopCoreToolOutputSpill } from '../agentLoopCore/application/runtime/systemTools';
import { filterAgentLoopCoreHistoryTools } from '../agentLoopCore/application/context/messages';
import { createToolCallToolProvider } from './toolProvider';
import { runtimeSummaryToNodeSummary, stripNodeSummaryErrorFields } from '../../utils/summary';
import { getDispatchModerationContext } from '../../utils/runtime';
import {
  consumeWorkflowBudgetStep,
  createWorkflowToolSchedulerScope,
  getWorkflowContext,
  getWorkflowFileContext,
  getWorkflowLeafConcurrencyLimiter
} from '../../context';
import { createWorkflowLeafConcurrencyRunner } from '../../context/concurrency';

type ResponseType = {
  requestIds: string[];
  firstTokenTime?: number;
  error?: unknown;
  /** 工具子流程实际运行次数，用于父队列扣减预算。 */
  toolRunTimes: number;
  toolCallInputTokens: number;
  toolCallOutputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  toolCallTotalPoints: number; // 每次 LLM 调用单独计价后的累计价格（用于梯度计费）
  completeMessages: ChatCompletionMessageParam[];
  assistantResponses: AIChatItemValueItemType[];
  finish_reason: CompletionFinishReason;
  pausedToolCallId?: string;
  pausedModelResponseId?: string;
  pausedFunctionName?: string;
  toolWorkflowPendingInterrupts?: PendingInterruptEntry[];
};

export const runToolCall = async (props: DispatchToolModuleProps): Promise<ResponseType> => {
  const workflowContext = getWorkflowContext();
  const { checkIsStopping, stopSignal, workflowStreamResponse, runtimeControl } = workflowContext;
  const { messages, toolNodes, toolModel, childrenInteractiveParams, ...workflowProps } = props;
  const {
    runtimeNodes,
    runtimeEdges,
    stream,
    retainDatasetCite = true,
    externalProvider,
    usagePush,
    params: {
      temperature,
      maxToken,
      aiChatVision,
      aiChatAudio,
      aiChatVideo,
      aiChatExtractFiles,
      aiChatTopP,
      aiChatStopSign,
      aiChatResponseFormat,
      aiChatJsonSchema,
      aiChatReasoning,
      aiChatReasoningEffort,
      isResponseAnswerText = true,
      useAgentSandbox,
      fileUrlList
    }
  } = workflowProps;

  // provider 在后面创建，但 nodeResponse/SSE hook 初始化时已经需要 getToolInfo。
  // 用延迟代理避免初始化环，实际事件触发一定发生在 provider 创建之后。
  let getProviderToolInfo: (name: string) => ToolInfo | undefined = () => undefined;
  const getToolInfo = (name: string) => getProviderToolInfo(name);

  const mergeChildWorkflowSummary = (
    workflowSummary: Parameters<typeof runtimeSummaryToNodeSummary>[0]
  ) => {
    props.nodeSummary.mergeNodeSummary(
      stripNodeSummaryErrorFields(runtimeSummaryToNodeSummary(workflowSummary))
    );
  };

  const runtimeEnvironment = createAgentLoopCoreRuntimeEnvironment({
    node: workflowProps.node,
    workflowStreamResponse,
    streamAnswer: isResponseAnswerText,
    streamReasoning: aiChatReasoning,
    getToolInfo
  });
  const toolProvider = await createToolCallToolProvider({
    messages,
    toolNodes,
    useAgentSandbox,
    lang: workflowProps.lang,
    workflowProps,
    runtimeNodes,
    runtimeEdges,
    onWorkflowRuntimeSummary: mergeChildWorkflowSummary
  });
  getProviderToolInfo = toolProvider.getToolInfo;
  const systemPrompt = toolProvider.finalMessages
    .filter((message) => message.role === ChatCompletionRequestMessageRoleEnum.System)
    .flatMap((message) => {
      if (typeof message.content === 'string') return [message.content];
      return (message.content ?? []).flatMap((item) => (item.type === 'text' ? [item.text] : []));
    })
    .filter(Boolean)
    .join('\n\n');
  const loopMessages = toolProvider.finalMessages.filter(
    (message) => message.role !== ChatCompletionRequestMessageRoleEnum.System
  );

  const runtime = createAgentLoopCoreRuntimeWithEnvironment<PendingInterruptEntry[]>({
    teamId: workflowProps.runningUserInfo.teamId,
    fileContext: getWorkflowFileContext(),
    environment: runtimeEnvironment,
    llmParams: {
      model: toolModel,
      maxTokens: maxToken,
      stream,
      temperature,
      topP: aiChatTopP,
      stop: aiChatStopSign,
      reasoningEffort: aiChatReasoningEffort,
      responseFormat: {
        type: aiChatResponseFormat,
        json_schema: aiChatJsonSchema
      },
      useVision: aiChatVision,
      useAudio: aiChatAudio,
      useVideo: aiChatVideo,
      extractFiles: aiChatExtractFiles,
      userKey: externalProvider.openaiAccount
    },
    responseParams: {
      retainDatasetCite
    },
    lang: workflowProps.lang,
    systemTools: {
      planEnabled: false,
      askEnabled: false,
      sandboxClient: useAgentSandbox ? workflowProps.sandboxClient : undefined,
      readFile: toolProvider.readFileExecutor
        ? {
            enabled: true,
            maxFileAmount: toolProvider.readFileMaxFileAmount,
            execute: toolProvider.readFileExecutor
          }
        : undefined,
      datasetSearch: toolProvider.datasetSearchExecutor
        ? {
            enabled: true,
            currentInputFiles: fileUrlList,
            execute: toolProvider.datasetSearchExecutor
          }
        : undefined,
      toolOutputSpill: createAgentLoopCoreToolOutputSpill({
        teamId: workflowProps.runningAppInfo?.teamId ?? workflowProps.runningUserInfo.teamId,
        sourceType: workflowProps.runningAppInfo?.sourceType,
        sourceId: workflowProps.runningAppInfo?.sourceId,
        chatId: workflowProps.chatId,
        signal: stopSignal
      })
    },
    maxRunAgentTimes: 50,
    consumeStep: () => consumeWorkflowBudgetStep(runtimeControl, 1),
    checkIsStopping,
    stopSignal,
    leafStopGraceMs: runtimeControl.leafStopGraceMs,
    enterChildScheduler: workflowContext.childSchedulerTracker?.enter,
    runInToolSchedulerScope: createWorkflowToolSchedulerScope(workflowContext),
    runWithLeafConcurrency: createWorkflowLeafConcurrencyRunner({
      limiter: getWorkflowLeafConcurrencyLimiter(runtimeControl),
      stopSignal,
      checkIsStopping
    }),
    toolRuntime: {
      toolProvider,
      context: getDispatchModerationContext(workflowProps),
      /**
       * ToolCall 节点内部工具执行依赖流式输出、交互状态和 nodeResponse 顺序，
       * 这里显式保持串行；普通 Agent 入口再按 batchToolSize 控制并发。
       */
      batchToolSize: 1,
      normalizeInteractiveUsages: normalizeAgentLoopUsages
    },
    usagePush
  });

  const { result: coreResult, summary: outputSummary } = await runAgentLoopCoreWithSummary<
    PendingInterruptEntry[]
  >({
    input: buildAgentLoopCoreInput({
      messages: filterAgentLoopCoreHistoryTools(loopMessages, runtime),
      systemPrompt,
      childrenInteractiveParams
    }),
    runtime,
    assistantResponses: {
      persistInputContext: !childrenInteractiveParams,
      showReasoning: aiChatReasoning,
      getEventToolInfo: getToolInfo
    }
  });

  const parsedPendingInterrupts = PendingInterruptEntrySchema.array().safeParse(
    outputSummary.pause?.interactive
  );
  const toolWorkflowPendingInterrupts =
    parsedPendingInterrupts.success && parsedPendingInterrupts.data.length > 0
      ? parsedPendingInterrupts.data
      : undefined;

  return {
    requestIds: outputSummary.requestIds,
    firstTokenTime: outputSummary.firstTokenTime,
    error: coreResult.status === 'error' ? coreResult.error : undefined,
    toolRunTimes: toolProvider.getToolRunTimes(),
    toolCallInputTokens: outputSummary.inputTokens,
    toolCallOutputTokens: outputSummary.outputTokens,
    cacheReadTokens: outputSummary.cacheReadTokens,
    cacheCreationTokens: outputSummary.cacheCreationTokens,
    toolCallTotalPoints: outputSummary.llmTotalPoints,
    completeMessages: outputSummary.completeMessages,
    assistantResponses: outputSummary.assistantResponses,
    finish_reason: outputSummary.finishReason,
    pausedToolCallId: toolWorkflowPendingInterrupts ? outputSummary.pause?.toolCallId : undefined,
    pausedModelResponseId: toolWorkflowPendingInterrupts
      ? outputSummary.pause?.modelResponseId
      : undefined,
    pausedFunctionName: toolWorkflowPendingInterrupts
      ? outputSummary.pause?.functionName
      : undefined,
    toolWorkflowPendingInterrupts
  };
};
