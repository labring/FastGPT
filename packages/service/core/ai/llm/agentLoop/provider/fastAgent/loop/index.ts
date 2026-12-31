import { expandUsageCalls } from '@fastgpt/global/support/wallet/usage/tools';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { ChatCompletionRequestMessageRoleEnum } from '@fastgpt/global/core/ai/constants';
import type { ChatCompletionMessageParam } from '@fastgpt/global/core/ai/llm/type';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { parseJsonArgs } from '../../../../../utils';
import { runAgentLoop } from './base';
import { parseAgentAskToolCall } from '../../../domain/systemTool/ask';
import type { AgentAskInteractive } from '@fastgpt/global/core/ai/agent/type';
import { applyPlanUpdate, applySetPlan } from '../../../domain/systemTool/plan';
import type {
  AgentLoopEvent,
  AgentLoopRuntime,
  AgentLoopToolExecutionResult,
  FastAgentLoopInput,
  FastAgentLoopResult
} from './type';
import { normalizeAgentLoopUsages, type AgentLoopUsage } from '../../../domain';
import { getToolsForFastAgentLoop, normalizeToolCatalog } from '../tools';
import { toSandboxToolName } from '../../../domain/systemTool/sandbox';
import { patchDatasetSearchParams } from '../../../domain/systemTool/datasetSearch';
import {
  createPerLoopSpillReader,
  executeReadToolOutputTool
} from '../../../domain/systemTool/toolOutput';
import { AgentUsageModuleName } from '../../../domain/usage';
import { runSandboxTools } from '../../../../../sandbox/application/toolCall';
import {
  isModerationBlockErrorMessage,
  MODERATION_BLOCKED_REPLACE_TEXT
} from '@fastgpt/global/core/plugin/moderation/constants';
import {
  checkToolResultModeration,
  isToolResultModerated,
  markToolResultModerated,
  sanitizeModeratedToolNodeResponse
} from '../../../../../../plugin/moderation/modelInput';
import {
  createPollingAbortSignal,
  isStopRequested
} from '../../../../../../../common/system/abort';

/**
 * 创建工具执行结果的最小结构。
 * 内置工具大多不需要追加 assistantMessages/usages，因此默认置空，由调用方按需覆盖。
 */
const createToolResponse = <TChildrenResponse = unknown>(
  response: string,
  extra?: Partial<AgentLoopToolExecutionResult<TChildrenResponse>>
): AgentLoopToolExecutionResult<TChildrenResponse> => ({
  response,
  assistantMessages: [],
  usages: [],
  ...extra
});

/**
 * 构造主 Agent system message，集中使用枚举值避免各处手写 role 字符串。
 */
const createSystemMessage = (content: string): ChatCompletionMessageParam => ({
  role: ChatCompletionRequestMessageRoleEnum.System,
  content
});

type PlanOperationEvent = Extract<AgentLoopEvent, { type: 'plan_operation' }>;

/**
 * 从 update_plan 参数中提取前端可展示的粗粒度 plan 操作类型。
 * 同时存在 updates/add_steps 时按步骤更新展示，避免一次调用产生两条 plan 卡片。
 */
const getPlanOperationFromArgs = (args: unknown): PlanOperationEvent['operation'] => {
  if (args && typeof args === 'object' && 'updates' in args && Array.isArray(args.updates)) {
    return 'update_steps';
  }

  return 'add_steps';
};

/**
 * 向 runtime 转发 agent-loop 事件。
 * runtime.emitEvent 是可选能力，统一经过这个 helper 让调用处保持简洁。
 */
const emitAgentLoopEvent = <TChildrenResponse = unknown>(
  runtime: AgentLoopRuntime<TChildrenResponse>,
  event: AgentLoopEvent
) => {
  runtime.emitEvent?.(event);
};

/**
 * 归一化并推送本轮 agent-loop usage。
 * 空 usage 不推送，避免 workflow 计费侧收到无意义记录。
 */
const pushAgentLoopUsages = <TChildrenResponse = unknown>(
  runtime: AgentLoopRuntime<TChildrenResponse>,
  usages?: Array<AgentLoopUsage | undefined>
) => {
  const normalizedUsages = normalizeAgentLoopUsages(usages);
  if (normalizedUsages.length > 0) {
    runtime.usagePush?.(normalizedUsages.flatMap(expandUsageCalls));
  }
};

/**
 * 移除外部传入的 system message。
 * fastAgent 模式由本文件统一生成主 Agent system prompt，避免多个 system prompt 叠加导致约束冲突。
 */
const stripSystemMessages = (messages: ChatCompletionMessageParam[]) =>
  messages.filter((message) => message.role !== ChatCompletionRequestMessageRoleEnum.System);

/**
 * 构建进入主 Agent 的初始消息链。
 * systemPrompt 是调用方已经组装完成的最终提示词；messages 中的 system message 不再重复注入。
 */
const buildInitialMessages = ({ input }: { input: FastAgentLoopInput }) => [
  ...(input.systemPrompt ? [createSystemMessage(input.systemPrompt)] : []),
  ...stripSystemMessages(input.messages)
];

/**
 * 单主 Agent Loop。
 * Main Agent 在同一条消息链中直接使用 runtime tools、ask_user、set_plan 和 update_plan；
 * answer/reasoning delta 和 plan 状态始终实时透传给前端。
 */
export const runFastAgentMainLoop = async <TChildrenResponse = unknown>({
  runtime,
  input
}: {
  runtime: AgentLoopRuntime<TChildrenResponse>;
  input: FastAgentLoopInput<TChildrenResponse>;
}): Promise<FastAgentLoopResult<TChildrenResponse>> => {
  // 格式化工具目录，保证后续 control/runtime/internal 工具集合都基于去重后的工具列表。
  const normalized = normalizeToolCatalog(runtime.toolCatalog);
  runtime = {
    ...runtime,
    toolCatalog: normalized
  };

  const messages = buildInitialMessages({ input });
  let activePlan = input.activePlan;
  // control 工具只影响 Agent 内部状态，不作为普通工具卡片向前端展示。
  // read_files/sandbox 是内置执行器，但需要走普通工具事件链路供前端和运行详情展示。
  const askToolName = runtime.toolCatalog.askTool?.function.name;
  const setPlanToolName = runtime.toolCatalog.setPlanTool?.function.name;
  const updatePlanToolName = runtime.toolCatalog.updatePlanTool?.function.name;
  const readFileToolName = runtime.toolCatalog.readFileTool?.function.name;
  const datasetSearchToolName = runtime.toolCatalog.datasetSearchTool?.function.name;
  const readToolOutputToolName = runtime.toolCatalog.readToolOutputTool?.function.name;
  const spillReader = runtime.toolOutputSpillStore
    ? createPerLoopSpillReader({ store: runtime.toolOutputSpillStore })
    : undefined;
  const sandboxToolNames = new Set(
    (runtime.toolCatalog.sandboxTools ?? []).map((tool) => tool.function.name)
  );
  const controlToolNames = new Set(
    [askToolName, setPlanToolName, updatePlanToolName].filter(Boolean)
  );
  const internalToolNames = new Set(
    [
      askToolName,
      setPlanToolName,
      updatePlanToolName,
      readFileToolName,
      datasetSearchToolName,
      readToolOutputToolName,
      ...sandboxToolNames
    ].filter(Boolean)
  );
  const isSandboxSystemTool = (name: string) => sandboxToolNames.has(name);

  // 统一普通工具与交互工具的结果审核及敏感字段脱敏，避免两处入口规则分叉
  const moderateFastAgentToolResult = async <TResult>(
    toolResult: AgentLoopToolExecutionResult<TResult> | undefined
  ) => {
    if (!toolResult || isToolResultModerated(toolResult)) {
      return;
    }

    const applyModerationBlock = () => {
      toolResult.response = MODERATION_BLOCKED_REPLACE_TEXT;
      toolResult.content = undefined;
      toolResult.errorMessage = undefined;
      toolResult.assistantMessages = [];
      toolResult.assistantResponses = undefined;
      toolResult.subAgentRef = undefined;
      toolResult.formatModelResponse = undefined;
      toolResult.skipResponseCompress = true;
      toolResult.metadata = sanitizeModeratedToolNodeResponse(toolResult.metadata);
    };

    if (isModerationBlockErrorMessage(toolResult.errorMessage)) {
      applyModerationBlock();
      markToolResultModerated(toolResult);
      return;
    }

    if (isStopRequested(runtime)) {
      return;
    }

    const originalResponse = toolResult.response;
    const moderatedResponse = originalResponse
      ? await checkToolResultModeration({
          response: originalResponse,
          context: { teamId: runtime.teamId },
          signal: runtime.stopSignal
        })
      : originalResponse;
    if (isStopRequested(runtime)) {
      return;
    }
    if (moderatedResponse !== originalResponse) {
      applyModerationBlock();
    }
    markToolResultModerated(toolResult);
  };

  const result = await runAgentLoop<TChildrenResponse>({
    maxRunAgentTimes: runtime.maxRunAgentTimes ?? 100,
    consumeStep: runtime.consumeStep,
    lang: runtime.lang,
    completionPolicy: runtime.completionPolicy,
    getCheckpointContext: runtime.getCheckpointContext,
    batchToolSize: runtime.batchToolSize ?? 5,
    fileContext: runtime.fileContext,
    childrenInteractiveParams: input.childrenInteractiveParams,
    body: {
      model: runtime.model,
      reasoning_effort: runtime.reasoningEffort,
      stream: runtime.stream ?? true,
      temperature: runtime.temperature,
      max_tokens: runtime.maxTokens,
      top_p: runtime.topP,
      stop: runtime.stop,
      response_format: runtime.responseFormat,
      retainDatasetCite: runtime.retainDatasetCite,
      useVision: runtime.useVision,
      useAudio: runtime.useAudio,
      useVideo: runtime.useVideo,
      extractFiles: runtime.extractFiles,
      messages,
      tools: getToolsForFastAgentLoop({
        catalog: runtime.toolCatalog
      }),
      parallel_tool_calls: true
    },
    teamId: runtime.teamId,
    userKey: runtime.userKey,
    isAborted: runtime.checkIsStopping,
    stopSignal: runtime.stopSignal,
    leafStopGraceMs: runtime.leafStopGraceMs,
    enterChildScheduler: runtime.enterChildScheduler,
    runInToolSchedulerScope: runtime.runInToolSchedulerScope,
    runWithLeafConcurrency: runtime.runWithLeafConcurrency,
    getActivePlan: () => activePlan,
    toolOutputSpillStore: runtime.toolOutputSpillStore,
    getToolVisibility: runtime.getToolVisibility,
    onPrimeSpillCache: spillReader?.prime,
    // read_tool_output 是无状态只读工具且内部有并发去重，允许并发批处理；其他内置工具保持串行。
    canBatchTool: (call) =>
      call.function.name === readToolOutputToolName || !internalToolNames.has(call.function.name),
    onReasoning: ({ text }) => runtime.emitEvent?.({ type: 'reasoning_delta', text }),
    onStreaming: ({ text }) => runtime.emitEvent?.({ type: 'answer_delta', text }),
    onAfterCompressContext: ({
      usage,
      requestIds,
      seconds,
      contextCheckpoint,
      contextCheckpointTail
    }) => {
      pushAgentLoopUsages(runtime, [usage]);
      emitAgentLoopEvent(runtime, {
        type: 'after_message_compress',
        modelName: runtime.model.name,
        usages: normalizeAgentLoopUsages([usage]),
        requestIds,
        seconds,
        contextCheckpoint,
        contextCheckpointTail
      });
    },
    onAfterContextPrune: ({
      prunedToolCount,
      offloadedMediaCount,
      beforeTokens,
      afterTokens,
      prunedToolCalls
    }) => {
      emitAgentLoopEvent(runtime, {
        type: 'after_context_prune',
        prunedToolCount,
        offloadedMediaCount,
        beforeTokens,
        afterTokens,
        prunedToolCalls
      });
    },
    onLLMRequestStart: ({ requestIndex, modelName, responseId }) =>
      runtime.emitEvent?.({
        type: 'llm_request_start',
        responseId,
        requestIndex,
        modelName
      }),
    onLLMRequestEnd: ({
      requestIndex,
      modelName,
      requestId,
      finishReason,
      answerText,
      reasoningText,
      toolCalls,
      calls,
      usage,
      seconds,
      firstTokenTime,
      error,
      responseId,
      assistantMessage
    }) => {
      const agentCallUsage = usage
        ? {
            itemType: UsageItemTypeEnum.agentCall,
            moduleName: AgentUsageModuleName.agentCall,
            modelId: runtime.model.modelId,
            totalPoints: usage.totalPoints,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            cacheCreationTokens: usage.cacheCreationTokens
          }
        : undefined;
      pushAgentLoopUsages(
        runtime,
        calls?.map((call) => ({
          ...call,
          moduleName: AgentUsageModuleName.agentCall,
          itemType: UsageItemTypeEnum.agentCall,
          modelId: runtime.model.modelId
        })) ?? [agentCallUsage]
      );
      emitAgentLoopEvent(runtime, {
        type: 'llm_request_end',
        responseId,
        assistantMessage,
        requestIndex,
        modelName,
        requestId,
        finishReason: finishReason ?? 'stop',
        answerText,
        reasoningText,
        toolCalls,
        usages: normalizeAgentLoopUsages([agentCallUsage]),
        seconds,
        firstTokenTime,
        error
      });
    },
    onToolCall: ({ call }) => {
      if (controlToolNames.has(call.function.name)) return;

      emitAgentLoopEvent(runtime, { type: 'tool_call', call });
    },
    onToolParam: ({ call, argsDelta }) => {
      if (controlToolNames.has(call.function.name)) return;

      emitAgentLoopEvent(runtime, {
        type: 'tool_params',
        callId: call.id,
        argsDelta
      });
    },
    onToolRunStart: ({ call }) => {
      if (controlToolNames.has(call.function.name)) return;
      emitAgentLoopEvent(runtime, {
        type: 'tool_run_start',
        call
      });
    },
    onUserMessage: (event) => emitAgentLoopEvent(runtime, { type: 'user_message', ...event }),
    onToolRunEnd: ({
      call,
      response,
      content,
      assistantMessages,
      assistantResponses,
      seconds,
      errorMessage,
      usages,
      toolResponseCompress,
      metadata,
      subAgentRef,
      hideInUI,
      internalOnly,
      resumed,
      modelResponseId,
      interactive
    }) => {
      pushAgentLoopUsages(runtime, usages);
      if (interactive) emitAgentLoopEvent(runtime, { type: 'tool_interactive', call, interactive });
      emitAgentLoopEvent(runtime, {
        type: 'tool_run_end',
        resumed,
        ...(modelResponseId ? { modelResponseId } : {}),
        hideInUI: hideInUI || controlToolNames.has(call.function.name),
        ...(internalOnly ? { internalOnly: true } : {}),
        call,
        response,
        content,
        assistantMessages,
        assistantResponses,
        seconds,
        errorMessage,
        usages,
        toolResponseCompress,
        metadata,
        subAgentRef
      });
    },
    onRunTool: async ({ call, messages, attachedMediaUrls }) => {
      const toolResult = await (async (): Promise<
        AgentLoopToolExecutionResult<TChildrenResponse | AgentAskInteractive>
      > => {
        // 先处理会改变 agent-loop 本地状态的内置工具，再落到外部 runtime tool。
        if (call.function.name === askToolName) {
          const parsed = parseAgentAskToolCall(call);
          if (!parsed.success) {
            return createToolResponse(parsed.error, { skipResponseCompress: true });
          }

          const validationError = await runtime.systemTools?.ask?.validate?.(parsed.ask);
          if (validationError) {
            return createToolResponse(validationError, { skipResponseCompress: true });
          }

          return createToolResponse<AgentAskInteractive>('Waiting for user answer.', {
            interactive: {
              type: 'agentAsk',
              params: { toolCallId: call.id, arguments: call.function.arguments }
            },
            skipResponseCompress: true
          });
        }

        if (call.function.name === setPlanToolName || call.function.name === updatePlanToolName) {
          const args = parseJsonArgs(call.function.arguments);
          const updateResult =
            call.function.name === setPlanToolName
              ? applySetPlan({ input: args })
              : applyPlanUpdate({
                  plan: activePlan,
                  update: args
                });
          const operation =
            call.function.name === setPlanToolName ? 'set_plan' : getPlanOperationFromArgs(args);

          if (updateResult.success) {
            activePlan = updateResult.plan;
            emitAgentLoopEvent(runtime, {
              type: 'plan_operation',
              operation,
              success: true,
              message: updateResult.message,
              id: call.id,
              params: call.function.arguments,
              seconds: 0,
              plan: updateResult.plan
            });
          } else {
            emitAgentLoopEvent(runtime, {
              type: 'plan_operation',
              operation,
              success: false,
              message: updateResult.message,
              id: call.id,
              params: call.function.arguments,
              seconds: 0
            });
          }

          return createToolResponse(updateResult.message, { skipResponseCompress: true });
        }

        if (isSandboxSystemTool(call.function.name)) {
          const sandboxToolName = toSandboxToolName(call.function.name);

          if (!runtime.sandboxToolContext) {
            const response = 'Sandbox client is not available.';
            return createToolResponse(response, { skipResponseCompress: true });
          }

          const { checkIsStopping, sandboxToolContext, stopSignal } = runtime;
          const { signal: effectiveSignal, cleanup: cleanupSignalBridge } =
            createPollingAbortSignal({
              stopSignal,
              checkIsStopping,
              pollIntervalMs: 100
            });

          const sandboxResult = await runSandboxTools({
            toolName: sandboxToolName,
            args: call.function.arguments ?? '',
            sandboxClient: sandboxToolContext.client,
            validate: sandboxToolContext.validate,
            signal: effectiveSignal
          }).finally(cleanupSignalBridge);
          return createToolResponse(sandboxResult.response, {
            skipResponseCompress: true,
            errorMessage: sandboxResult.success ? undefined : sandboxResult.response,
            content: sandboxResult.content
          });
        }

        if (call.function.name === readFileToolName) {
          if (!runtime.executeReadFileTool) {
            const response = 'Read file executor is not available.';
            return createToolResponse(response, { skipResponseCompress: true });
          }

          const fileResult = await runtime.executeReadFileTool({
            call,
            messages,
            ...(attachedMediaUrls ? { attachedMediaUrls } : {})
          });

          return createToolResponse(fileResult.response, {
            usages: fileResult.usages,
            // 启用外置快照后允许超大 read_files 结果进入 L1 落盘+预览，避免单次大文件直接撑爆上下文。
            skipResponseCompress: !runtime.toolOutputSpillStore,
            errorMessage: fileResult.error ? getErrText(fileResult.error) : undefined,
            metadata: fileResult.metadata
          });
        }

        if (call.function.name === readToolOutputToolName) {
          if (!spillReader) {
            const response = 'Tool output snapshot store is not available.';
            return createToolResponse(response, {
              skipResponseCompress: true,
              errorMessage: response
            });
          }

          const readResult = await executeReadToolOutputTool({
            rawArgs: call.function.arguments ?? '',
            reader: spillReader
          });

          return createToolResponse(readResult.response, {
            skipResponseCompress: true,
            errorMessage: readResult.errorMessage,
            ...(readResult.internalOnly ? { internalOnly: true } : {}),
            ...(readResult.hideInUI ? { hideInUI: true } : {})
          });
        }

        if (call.function.name === datasetSearchToolName) {
          if (!runtime.executeDatasetSearchTool) {
            const response = 'Dataset search executor is not available.';
            return createToolResponse(response, { skipResponseCompress: true });
          }

          const patchedArgs = patchDatasetSearchParams({
            args: call.function.arguments ?? '',
            currentInputFiles: runtime.datasetSearchCurrentInputFiles
          });
          const patchedCall = {
            ...call,
            function: {
              ...call.function,
              arguments: JSON.stringify(patchedArgs)
            }
          };
          const datasetResult = await runtime.executeDatasetSearchTool({
            call: patchedCall,
            messages
          });

          return createToolResponse(datasetResult.response, {
            usages: datasetResult.usages,
            skipResponseCompress: true,
            errorMessage: datasetResult.error ? getErrText(datasetResult.error) : undefined,
            metadata: datasetResult.metadata
          });
        }

        const toolResult = await runtime.executeTool({
          call,
          messages
        });

        return toolResult;
      })();

      await moderateFastAgentToolResult(toolResult);

      return toolResult;
    },
    onRunInteractiveTool: async (params) => {
      const result = runtime.executeInteractiveTool
        ? await runtime.executeInteractiveTool(params)
        : createToolResponse<TChildrenResponse>(
            'Interactive tool is not supported in fastAgent loop yet.'
          );

      await moderateFastAgentToolResult(result);

      return result;
    }
  });

  const isModerationBlocked = isModerationBlockErrorMessage(getErrText(result.error, ''));

  // 用户 abort；内容审核阻断优先级高于用户停止。
  if (!isModerationBlocked && isStopRequested(runtime)) {
    return {
      status: 'aborted',
      activePlan,
      completeMessages: result.completeMessages,
      assistantMessages: result.assistantMessages,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      cacheReadTokens: result.cacheReadTokens,
      cacheCreationTokens: result.cacheCreationTokens,
      llmTotalPoints: result.llmTotalPoints,
      finishReason: result.finish_reason,
      requestIds: result.requestIds,
      contextCheckpoint: result.contextCheckpoint,
      contextCheckpointTail: result.contextCheckpointTail
    };
  }

  if (result.pause) {
    return {
      status: 'paused',
      pause: result.pause,
      activePlan,
      completeMessages: result.completeMessages,
      assistantMessages: result.assistantMessages,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      cacheReadTokens: result.cacheReadTokens,
      cacheCreationTokens: result.cacheCreationTokens,
      llmTotalPoints: result.llmTotalPoints,
      finishReason: result.finish_reason,
      requestIds: result.requestIds,
      contextCheckpoint: result.contextCheckpoint,
      contextCheckpointTail: result.contextCheckpointTail
    };
  }

  if (result.error) {
    return {
      status: 'error',
      error: result.error,
      activePlan,
      completeMessages: result.completeMessages,
      assistantMessages: result.assistantMessages,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      cacheReadTokens: result.cacheReadTokens,
      cacheCreationTokens: result.cacheCreationTokens,
      llmTotalPoints: result.llmTotalPoints,
      finishReason: result.finish_reason,
      requestIds: result.requestIds,
      contextCheckpoint: result.contextCheckpoint,
      contextCheckpointTail: result.contextCheckpointTail
    };
  }

  return {
    status: 'done',
    activePlan,
    completeMessages: result.completeMessages,
    assistantMessages: result.assistantMessages,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    cacheReadTokens: result.cacheReadTokens,
    cacheCreationTokens: result.cacheCreationTokens,
    llmTotalPoints: result.llmTotalPoints,
    finishReason: result.finish_reason,
    requestIds: result.requestIds,
    contextCheckpoint: result.contextCheckpoint,
    contextCheckpointTail: result.contextCheckpointTail
  };
};
