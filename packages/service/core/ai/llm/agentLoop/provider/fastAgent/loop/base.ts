import { createHash } from 'node:crypto';
import type { AgentLoopPause } from '../../../domain/result';
import { workflowScheduleMessages } from '../../../../../../workflow/dispatch/schedule/messages';
import type { AgentAskInteractive, AgentPlanType } from '@fastgpt/global/core/ai/agent/type';
import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionTool,
  ChatCompletionToolMessageContentPart,
  CompletionFinishReason
} from '@fastgpt/global/core/ai/llm/type';
import {
  ChatCompletionRequestMessageRoleEnum,
  LLM_TOOL_CALL_ARGUMENTS_INVALID_RESPONSE,
  LLM_TOOL_CALL_ARGUMENTS_TRUNCATED_RESPONSE
} from '@fastgpt/global/core/ai/constants';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import type { CreateLLMResponseProps } from '../../../../request';
import { createLLMResponse } from '../../../../request';
import type { BlockedToolCallReason } from '../../../../request/types';
import { compressRequestMessages, compressToolResponse } from '../../../../compress';
import { repeatedBatchError, repeatedBatchLimit, repeatedBatchReminder } from './constants';
import { filterEmptyAssistantMessages } from './message';
import { countGptMessagesTokens } from '../../../../../../../common/string/tiktoken';
import { formatModelChars2Points } from '../../../../../../../support/wallet/usage/utils';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { AgentLoopAssistantResponse } from '../../../domain/tool';
import { buildToolMessageContent } from '../../../domain/tool';
import type {
  AgentLoopChildrenInteractiveParams,
  AgentLoopCompletionPolicy,
  AgentLoopInteractiveToolExecuteParams,
  AgentLoopToolExecutionResult,
  AgentLoopUsage
} from './type';
import type { AgentLoopLeafConcurrencyRunner } from '../../../domain/runtime';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { batchRun } from '@fastgpt/global/common/system/utils';
import { normalizeToolResponseContent } from '@fastgpt/global/core/ai/llm/utils';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import {
  isModerationBlockErrorMessage,
  MODERATION_BLOCKED_REPLACE_TEXT
} from '@fastgpt/global/core/plugin/moderation/constants';
import {
  createFileClassificationContext,
  type FileClassificationContext
} from '../../../../../../../common/file/classification';
import {
  isStopRequested,
  raceWithLeafStopGrace,
  STOPPED_TOOL_RESPONSE_TEXT,
  type RaceWithLeafStopGraceResult,
  type StopChildSchedulerTracker
} from '../../../../../../../common/system/abort';

type RunAgentCallProps<TChildrenResponse = unknown> = {
  maxRunAgentTimes: number;
  consumeStep?: () => boolean;
  lang?: localeType;
  completionPolicy?: AgentLoopCompletionPolicy;
  getCheckpointContext?: () => Promise<string>;
  batchToolSize?: number;
  fileContext?: FileClassificationContext;
  body: CreateLLMResponseProps['body'] & {
    tools: ChatCompletionTool[];
    temperature?: number;
    top_p?: number;
    stream?: boolean;
  };

  isAborted: CreateLLMResponseProps['isAborted'];
  stopSignal?: AbortSignal;
  leafStopGraceMs?: number;
  enterChildScheduler?: () => () => void;
  runInToolSchedulerScope?: <T>(
    fn: (childTracker: StopChildSchedulerTracker) => Promise<T>
  ) => Promise<T>;
  runWithLeafConcurrency?: AgentLoopLeafConcurrencyRunner;
  userKey?: CreateLLMResponseProps['userKey'];
  teamId: string;

  childrenInteractiveParams?: AgentLoopChildrenInteractiveParams<TChildrenResponse>;
  /** 每轮压缩时读取最新 plan，避免传入 loop 启动时的过期快照。 */
  getActivePlan?: () => AgentPlanType | undefined;
  // LLM 压缩后回调
  onAfterCompressContext?: (e: {
    usage?: AgentLoopUsage;
    requestIds: string[];
    seconds: number;
    contextCheckpoint?: string;
  }) => void;
  // 处理交互工具
  onRunInteractiveTool: (
    e: AgentLoopInteractiveToolExecuteParams<TChildrenResponse>
  ) => Promise<AgentLoopToolExecutionResult<TChildrenResponse>>;
  // 处理工具响应
  onRunTool: (e: {
    call: ChatCompletionMessageToolCall;
    messages: ChatCompletionMessageParam[];
    assistantMessage?: ChatCompletionMessageParam;
  }) => Promise<AgentLoopToolExecutionResult<TChildrenResponse | AgentAskInteractive>>;
  // 返回 false 的工具会按 toolCalls 顺序串行执行，用于 plan/ask_user 这类有状态内部工具。
  canBatchTool?: (call: ChatCompletionMessageToolCall) => boolean;
  // 每次 createLLMResponse 的生命周期回调。
  // workflow adapter 用它向客户端展示模型运行状态，并增量收集 requestId。
  onLLMRequestStart?: (e: { requestIndex: number; modelName: string; responseId: string }) => void;
  onLLMRequestEnd?: (e: {
    responseId: string;
    assistantMessage?: ChatCompletionMessageParam;
    requestIndex: number;
    modelName: string;
    requestId: string;
    finishReason?: CompletionFinishReason;
    answerText?: string;
    reasoningText?: string;
    toolCalls?: ChatCompletionMessageToolCall[];
    usage?: {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheCreationTokens?: number;
      totalPoints: number;
    };
    firstTokenTime?: number;
    seconds: number;
    error?: unknown;
  }) => void;
  onToolRunEnd?: (e: {
    resumed?: boolean;
    hideInUI?: boolean;
    call: ChatCompletionMessageToolCall;
    response: string;
    content?: string | ChatCompletionToolMessageContentPart[];
    assistantMessages?: ChatCompletionMessageParam[];
    assistantResponses?: AgentLoopAssistantResponse[];
    errorMessage?: string;
    seconds: number;
    usages?: AgentLoopUsage[];
    metadata?: unknown;
    interactive?: TChildrenResponse | AgentAskInteractive;
    toolResponseCompress?: {
      response: string;
      modelName: string;
      usage: AgentLoopUsage;
      requestIds: string[];
      seconds: number;
    };
  }) => void;
  onUserMessage?: (e: { content: string; source: 'server' }) => void;
  onToolCall?: (e: { call: ChatCompletionMessageToolCall }) => void;
  onToolParam?: (e: { call: ChatCompletionMessageToolCall; argsDelta: string }) => void;
  onToolRunStart?: (e: { call: ChatCompletionMessageToolCall }) => void;
  onStreaming?: (e: { text: string }) => void;
  onReasoning?: (e: { text: string }) => void;
};

type RunAgentResponse<TChildrenResponse = unknown> = {
  requestIds: string[];
  error?: any;
  completeMessages: ChatCompletionMessageParam[]; // Loop request complete messages
  assistantMessages: ChatCompletionMessageParam[]; // Loop assistant response messages
  pause?: AgentLoopPause<TChildrenResponse>;

  // Usage
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  llmTotalPoints: number; // 每次 LLM 调用单独计价后的累计价格（用于梯度计费）
  contextCheckpoint?: string;

  finish_reason: CompletionFinishReason | undefined;
};

/** 按原顺序比较工具名和参数内容。被拦截的参数可能已替换为 {}，不能与修正后的合法空参混淆。 */
const buildToolCallSignature = (
  toolCalls: ChatCompletionMessageToolCall[],
  blockedToolCalls: Record<string, BlockedToolCallReason>
): string =>
  toolCalls
    .map((toolCall) => {
      const argHash = createHash('sha256')
        .update(toolCall.function.arguments ?? '')
        .digest('hex')
        .slice(0, 16);
      return `${toolCall.function.name}:${argHash}:${blockedToolCalls[toolCall.id] ?? ''}`;
    })
    .join(',');

/**
 * 上下文压缩，内部会判断是否需要压缩
 */
export const onCompressContext = async ({
  activePlan,
  getCheckpointContext,
  isAborted,
  stopSignal,
  messageTokens,
  requestMessages,
  modelData,
  reasoningEffort,
  tools,
  userKey,
  teamId
}: {
  activePlan?: AgentPlanType;
  getCheckpointContext?: () => Promise<string>;
  isAborted: RunAgentCallProps['isAborted'];
  stopSignal?: AbortSignal;
  messageTokens?: number;
  requestMessages: ChatCompletionMessageParam[];
  modelData: LLMModelDataType;
  reasoningEffort?: CreateLLMResponseProps['body']['reasoning_effort'];
  tools?: ChatCompletionTool[];
  userKey: RunAgentCallProps['userKey'];
  teamId: RunAgentCallProps['teamId'];
}) => {
  const compressStartTime = Date.now();
  const result = await compressRequestMessages({
    activePlan,
    getCheckpointContext,
    checkIsStopping: isAborted,
    signal: stopSignal,
    messageTokens,
    messages: requestMessages,
    model: modelData,
    reasoningEffort,
    tools,
    userKey,
    teamId
  });
  if (result.usage || result.contextCheckpoint || result.messages !== requestMessages) {
    return {
      messages: result.messages,
      messageTokens: result.messageTokens,
      hasCompressedContext: true,
      usage: result.usage,
      requestIds: result.requestIds ?? [],
      seconds: +((Date.now() - compressStartTime) / 1000).toFixed(2),
      contextCheckpoint: result.contextCheckpoint
    };
  }

  return {
    messages: result.messages,
    messageTokens: result.messageTokens,
    hasCompressedContext: false,
    requestIds: result.requestIds ?? [],
    seconds: +((Date.now() - compressStartTime) / 1000).toFixed(2)
  };
};

/**
 * 一个循环调用工具的 LLM 请求封装。
 * 每次循环会进行以下操作：
 * 1. 压缩请求消息: 如果满足条件则压缩请求消息
 * 2. 请求 LLM
 * 3. 调用工具（如有）： Call、Compress response
 * 4. 检查是否循环结束
 */
export const runAgentLoop = async <TChildrenResponse = unknown>({
  maxRunAgentTimes,
  consumeStep,
  lang,
  completionPolicy,
  getCheckpointContext,
  batchToolSize = 1,
  // 同次 Agent 运行的各轮模型请求共享分类缓存，支持上层传入已有上下文（如 WorkflowFileContext）。
  fileContext = createFileClassificationContext(),
  body: { model, messages, max_tokens, ...body },

  userKey,
  teamId,
  isAborted,
  stopSignal,
  leafStopGraceMs,
  enterChildScheduler,
  runInToolSchedulerScope,
  runWithLeafConcurrency,

  onAfterCompressContext,
  getActivePlan,
  childrenInteractiveParams,
  onRunInteractiveTool,

  onToolCall,
  onToolParam,
  onToolRunStart,
  onToolRunEnd,
  onUserMessage,
  onRunTool,
  canBatchTool = () => true,
  onLLMRequestStart,
  onLLMRequestEnd,

  onReasoning,
  onStreaming
}: RunAgentCallProps<TChildrenResponse>): Promise<RunAgentResponse<TChildrenResponse>> => {
  const modelData = model;
  const isStopping = () => isStopRequested({ stopSignal, checkIsStopping: isAborted });
  const exitScheduler = enterChildScheduler?.();

  /** 统一给 LLM 调用、压缩与叶子工具叠加请求级并发约束与 1s 停止兜底；子工作流工具在进入子调度时提前还卡。 */
  const runWithLeafGraceAndConcurrency = async <T>({
    task,
    childTracker
  }: {
    task: () => Promise<T>;
    childTracker?: StopChildSchedulerTracker;
  }): Promise<RaceWithLeafStopGraceResult<T>> => {
    if (isStopping()) {
      return { status: 'detached' };
    }
    const runGraced = () =>
      raceWithLeafStopGrace({
        task,
        stopSignal,
        checkIsStopping: isAborted,
        childTracker,
        graceMs: leafStopGraceMs
      });
    if (!runWithLeafConcurrency) {
      return runGraced();
    }
    const concurrencyResult = await runWithLeafConcurrency({
      task: runGraced,
      childTracker
    });
    return concurrencyResult.status === 'aborted'
      ? { status: 'detached' }
      : concurrencyResult.value;
  };

  const runWithToolLeafGrace = async <T>(execute: () => Promise<T>) => {
    if (isStopping()) {
      return { status: 'detached' as const };
    }
    const executeWithTracker = (childTracker?: StopChildSchedulerTracker) =>
      runWithLeafGraceAndConcurrency({
        task: execute,
        childTracker
      });
    return runInToolSchedulerScope
      ? runInToolSchedulerScope(executeWithTracker)
      : executeWithTracker();
  };

  /**
   * 统一交互恢复工具与普通工具的叶子 1s 兜底、主动停止降噪与审核阻断归一化，
   * 避免两条工具执行链路出现边界分叉。
   */
  const executeToolWithStopGrace = async <TInteractive>(
    execute: () => Promise<AgentLoopToolExecutionResult<TInteractive>>,
    options?: { skipResponseCompressOnFallback?: boolean }
  ): Promise<{
    result: AgentLoopToolExecutionResult<TInteractive>;
    caughtErrorMessage?: string;
  }> => {
    const fallbackExtra = options?.skipResponseCompressOnFallback
      ? { skipResponseCompress: true }
      : {};
    try {
      const race = await runWithToolLeafGrace(execute);
      if (race.status === 'detached') {
        return {
          result: {
            response: STOPPED_TOOL_RESPONSE_TEXT,
            assistantMessages: [],
            usages: [],
            stop: false,
            ...fallbackExtra
          }
        };
      }
      if (
        isStopping() &&
        race.value.errorMessage &&
        !isModerationBlockErrorMessage(race.value.errorMessage)
      ) {
        return {
          result: {
            ...race.value,
            response: STOPPED_TOOL_RESPONSE_TEXT,
            content: undefined,
            errorMessage: undefined,
            ...fallbackExtra
          }
        };
      }
      return { result: race.value };
    } catch (error) {
      const errText = getErrText(error);
      if (isModerationBlockErrorMessage(errText)) {
        return {
          result: {
            response: MODERATION_BLOCKED_REPLACE_TEXT,
            assistantMessages: [],
            usages: [],
            stop: false,
            ...fallbackExtra
          }
        };
      }
      if (isStopping()) {
        return {
          result: {
            response: STOPPED_TOOL_RESPONSE_TEXT,
            assistantMessages: [],
            usages: [],
            stop: false,
            ...fallbackExtra
          }
        };
      }
      const caughtErrorMessage = `Tool error: ${errText}`;
      return {
        result: {
          response: caughtErrorMessage,
          assistantMessages: [],
          usages: [],
          stop: false
        },
        caughtErrorMessage
      };
    }
  };

  try {
    let runTimes = 0;
    let pause: AgentLoopPause<TChildrenResponse> | undefined;

    // Init messages
    // 本轮产生的 assistantMessages，包括 tool 内产生的
    const assistantMessages: ChatCompletionMessageParam[] = [];
    // 多轮运行时候的请求 messages
    let requestMessages = messages.map((item) => {
      if (item.role === 'assistant' && item.tool_calls) {
        return {
          ...item,
          tool_calls: item.tool_calls.map((tool) => ({
            id: tool.id,
            type: tool.type,
            function: tool.function
          }))
        };
      }
      return item;
    });
    let requestMessagesTokenCount: number | undefined;

    /**
     * requestMessages 在未压缩时主要是 append-only。
     * 已知基线 token 后，只统计新增 message，避免每轮压缩判断都重复统计完整历史。
     */
    const appendRequestMessages = async (...newMessages: ChatCompletionMessageParam[]) => {
      requestMessages.push(...newMessages);
      if (requestMessagesTokenCount !== undefined && newMessages.length > 0) {
        requestMessagesTokenCount += await countGptMessagesTokens({
          source: 'agent_context',
          messages: newMessages
        });
      }
    };

    /** 服务端续跑指令与普通 User 消息使用同一条上下文，并以隐藏消息持久化。 */
    const appendContinuationMessage = async (content: string) => {
      const message: ChatCompletionMessageParam = {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content,
        hideInUI: true
      };
      assistantMessages.push(message);
      await appendRequestMessages(message);
      onUserMessage?.({ content, source: 'server' });
      return message;
    };

    let inputTokens: number = 0;
    let outputTokens: number = 0;
    let cacheReadTokens = 0;
    let cacheCreationTokens = 0;
    let llmTotalPoints: number = 0; // 每次 LLM 调用单独计价后累加，避免梯度计费错误
    let finish_reason: CompletionFinishReason | undefined;
    let requestError: any;
    // Latest checkpoint text generated in this loop; caller persists it as hidden history.
    let contextCheckpoint: string | undefined;

    // 处理 tool 里的交互
    if (childrenInteractiveParams) {
      let interactiveToolActiveMs = 0;
      let interactiveToolStartTime: number | undefined;
      const resumedToolCall = requestMessages
        .flatMap((message) =>
          message.role === ChatCompletionRequestMessageRoleEnum.Assistant
            ? message.tool_calls || []
            : []
        )
        .find((call) => call.id === childrenInteractiveParams.toolCallId) ||
        // 兼容缺少 assistant tool_call 的旧交互快照；callId 仍能用于回填原工具卡片。
        {
          id: childrenInteractiveParams.toolCallId,
          type: 'function' as const,
          function: {
            name: '',
            arguments: ''
          }
        };
      const {
        result: {
          response,
          assistantMessages: toolAssistantMessages,
          assistantResponses: toolAssistantResponses,
          usages: toolUsages,
          interactive,
          stop,
          errorMessage,
          metadata,
          content: toolContentParts
        },
        caughtErrorMessage: interactiveToolErrorMessage
      } = await executeToolWithStopGrace(async () => {
        const startTime = Date.now();
        interactiveToolStartTime = startTime;
        try {
          return await onRunInteractiveTool({
            ...childrenInteractiveParams,
            call: resumedToolCall,
            messages: requestMessages
          });
        } finally {
          interactiveToolActiveMs += Date.now() - startTime;
          interactiveToolStartTime = undefined;
        }
      });
      const interactiveExecActiveMs =
        interactiveToolActiveMs +
        (interactiveToolStartTime === undefined ? 0 : Date.now() - interactiveToolStartTime);

      const toolContent = buildToolMessageContent({
        content: toolContentParts,
        text: normalizeToolResponseContent(response)
      });
      onToolRunEnd?.({
        resumed: true,
        call: resumedToolCall,
        response: normalizeToolResponseContent(response),
        content: toolContent,
        assistantMessages: toolAssistantMessages,
        assistantResponses: toolAssistantResponses,
        errorMessage: interactiveToolErrorMessage || errorMessage,
        seconds: +(interactiveExecActiveMs / 1000).toFixed(2),
        usages: toolUsages,
        metadata,
        interactive: isStopping() ? undefined : interactive
      });

      // FastAgent 只使用 ChatItem 重建的上下文，旧交互中的 memory 快照不再参与恢复。
      // 与普通工具执行路径保持一致：结构化 parts 与最终文本统一通过 buildToolMessageContent 组装。
      requestMessages = requestMessages.map((item) =>
        item.role === 'tool' && item.tool_call_id === childrenInteractiveParams.toolCallId
          ? {
              ...item,
              content: toolContent
            }
          : item
      );

      // child interactive 的 tool_call 在上一轮已经产生；恢复后需要把 tool response
      // 放进本轮 transcript，外层才能回填旧工具卡并保证后续 history 重建使用真实结果。
      assistantMessages.push({
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: childrenInteractiveParams.toolCallId,
        content: toolContent
      });
      assistantMessages.push(...filterEmptyAssistantMessages(toolAssistantMessages));
      // 相同 tool 触发了多次交互, 调用的 toolId 认为是相同的
      if (interactive && !isStopping()) {
        pause = {
          interactive,
          toolCallId: childrenInteractiveParams.toolCallId
        };
      }

      if (pause || stop || isStopping()) {
        return {
          requestIds: [],
          model: modelData.model,
          inputTokens: 0,
          outputTokens: 0,
          llmTotalPoints: 0,
          completeMessages: requestMessages,
          assistantMessages,
          pause,
          finish_reason: isStopping() ? 'close' : 'stop'
        };
      }

      // 正常完成该工具的响应，继续进行 LLM 调用
    }

    // Agent loop
    const requestIds: string[] = [];
    const hiddenTools = new WeakSet<ChatCompletionMessageToolCall>();
    // 只在当前 loop 统计连续无正文的同批请求，上下文压缩不改变计数。
    let lastBatch:
      | {
          signature: string;
          count: number;
          calls: ChatCompletionMessageToolCall[];
        }
      | undefined;
    while (runTimes < maxRunAgentTimes) {
      if (isStopping()) {
        break;
      }
      if (consumeStep && !consumeStep()) {
        requestError = new Error(workflowScheduleMessages.stepLimit);
        break;
      }
      // 下一轮确实获准后再提示，避免暂停或预算耗尽时写入多余指令。
      const reminder =
        lastBatch?.count === repeatedBatchLimit
          ? await appendContinuationMessage(repeatedBatchReminder)
          : undefined;

      let stopAgentLoop = false;

      // 费用限制由 workflow 入口统一校验；这里保留单轮 usage 明细，便于上层累计。
      runTimes++;

      // 1. Compress request messages
      {
        const compressRace = await runWithLeafGraceAndConcurrency({
          task: () =>
            onCompressContext({
              activePlan: getActivePlan?.(),
              getCheckpointContext,
              isAborted,
              stopSignal,
              messageTokens: requestMessagesTokenCount,
              requestMessages,
              modelData,
              reasoningEffort: body.reasoning_effort,
              tools: body.tools,
              userKey,
              teamId
            })
        });
        if (compressRace.status === 'detached') {
          finish_reason = 'close';
          break;
        }
        const compressResult = compressRace.value;
        if (compressResult) {
          requestMessagesTokenCount = compressResult.messageTokens ?? requestMessagesTokenCount;
          if (compressResult.hasCompressedContext) {
            requestMessages = compressResult.messages;
            contextCheckpoint = compressResult.contextCheckpoint ?? contextCheckpoint;
            onAfterCompressContext?.({
              usage: compressResult.usage,
              requestIds: compressResult.requestIds,
              seconds: compressResult.seconds,
              contextCheckpoint: compressResult.contextCheckpoint
            });
          }
        }
      }

      if (isStopping()) {
        break;
      }

      // 压缩可能替换整段历史。只补回本轮出站指令，不重复写入历史或发事件。
      const tail = requestMessages.at(-1);
      if (
        reminder &&
        !(tail?.role === reminder.role && tail.hideInUI && tail.content === reminder.content)
      ) {
        await appendRequestMessages(reminder);
      }

      // 工具执行使用本轮请求快照，工具结果随后单独追加到 requestMessages。
      const cloneRequestMessages = requestMessages.slice();

      // 2. Request LLM
      const responseId = getNanoid();
      let firstTokenElapsedMs: number | undefined;
      let requestActiveMs = 0;
      const llmRace = await runWithLeafGraceAndConcurrency({
        task: async () => {
          const requestStartTime = Date.now();
          onLLMRequestStart?.({
            responseId,
            requestIndex: runTimes,
            modelName: modelData.name
          });
          try {
            return await createLLMResponse({
              throwError: false,
              fileContext,
              body: {
                ...body,
                max_tokens,
                model: modelData,
                messages: requestMessages,
                tool_choice: 'auto',
                toolCallMode: modelData.config.toolChoice ? 'toolChoice' : 'prompt',
                parallel_tool_calls: body.parallel_tool_calls ?? true
              },
              userKey,
              teamId,
              isAborted,
              signal: stopSignal,
              onReasoning: (event) => {
                if (isStopping()) return;
                firstTokenElapsedMs ??= Date.now() - requestStartTime;
                onReasoning?.(event);
              },
              onStreaming: (event) => {
                if (isStopping()) return;
                firstTokenElapsedMs ??= Date.now() - requestStartTime;
                onStreaming?.(event);
              },
              onToolCall,
              onToolParam
            });
          } finally {
            requestActiveMs = Date.now() - requestStartTime;
          }
        }
      });
      if (llmRace.status === 'detached') {
        finish_reason = 'close';
        break;
      }
      const {
        requestId,
        answerText: answer,
        reasoningText: reasoning,
        toolCalls = [],
        blockedToolCalls = {},
        usage,
        responseEmptyTip,
        assistantMessage: llmAssistantMessage,
        finish_reason: finishReason,
        error
      } = llmRace.value;
      const totalPoints = usage.usedUserOpenAIKey
        ? 0
        : formatModelChars2Points({
            model: modelData,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            cacheCreationTokens: usage.cacheCreationTokens
          }).totalPoints;
      onLLMRequestEnd?.({
        responseId,
        assistantMessage: llmAssistantMessage,
        requestIndex: runTimes,
        modelName: modelData.name,
        requestId,
        finishReason,
        answerText: answer,
        reasoningText: reasoning || llmAssistantMessage?.reasoning_content,
        toolCalls,
        usage: {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheCreationTokens: usage.cacheCreationTokens,
          totalPoints
        },
        seconds: +(requestActiveMs / 1000).toFixed(2),
        firstTokenTime:
          firstTokenElapsedMs === undefined ? undefined : +(firstTokenElapsedMs / 1000).toFixed(2),
        error: error ?? responseEmptyTip
      });
      // 请求后赋值操作
      {
        finish_reason = finishReason;
        requestError = error;
        requestIds.push(requestId);

        // 错误响应也可能产生消耗，退出前先累计；每轮单独计价以兼容梯度计费。
        inputTokens += usage.inputTokens;
        outputTokens += usage.outputTokens;
        cacheReadTokens += usage.cacheReadTokens ?? 0;
        cacheCreationTokens += usage.cacheCreationTokens ?? 0;
        llmTotalPoints += totalPoints;

        if (requestError) {
          break;
        }
        if (responseEmptyTip) {
          requestError = responseEmptyTip;
          break;
        }

        // 推送 AI 生成后的 assistantMessages
        if (llmAssistantMessage) {
          assistantMessages.push(llmAssistantMessage);
          await appendRequestMessages(llmAssistantMessage);
        }
      }

      if (toolCalls.length) {
        // 提示后先比较整批，再处理正文重置，避免模型附带正文绕过拦截。
        const signature = buildToolCallSignature(toolCalls, blockedToolCalls);
        const previous = lastBatch?.signature === signature ? lastBatch : undefined;
        const repeated = previous?.count === repeatedBatchLimit;

        // 3. Call tools
        const continuationMessages: string[] = [];
        type ToolRunResult = {
          tool: ChatCompletionMessageToolCall;
          interactive?: TChildrenResponse | AgentAskInteractive;
          stopLoop?: boolean;
          toolMessage: ChatCompletionMessageParam;
          toolAssistantMessages: ChatCompletionMessageParam[];
          continuationMessage?: string;
        };

        const blockedResponse = (reason: BlockedToolCallReason) => {
          if (reason === 'length')
            return parseI18nString(LLM_TOOL_CALL_ARGUMENTS_TRUNCATED_RESPONSE, lang);
          if (reason === 'invalid_args')
            return parseI18nString(LLM_TOOL_CALL_ARGUMENTS_INVALID_RESPONSE, lang);
          return MODERATION_BLOCKED_REPLACE_TEXT;
        };

        const runTool = async ({
          tool
        }: {
          tool: ChatCompletionMessageToolCall;
        }): Promise<ToolRunResult> => {
          // 统一拦截不可执行的工具调用（超长截断、非法参数、参数审核拦截）：
          // 不触发真实工具副作用，按原因回填固定文案，让模型在下一轮自主修正或继续。
          const blockedReason = blockedToolCalls[tool.id];
          if (blockedReason) {
            const response = blockedResponse(blockedReason);
            onToolRunEnd?.({
              call: tool,
              response,
              ...(blockedReason !== 'moderation' ? { errorMessage: response } : {}),
              assistantMessages: [],
              seconds: 0,
              usages: []
            });
            return {
              tool,
              toolMessage: {
                tool_call_id: tool.id,
                role: ChatCompletionRequestMessageRoleEnum.Tool,
                content: response
              } as ChatCompletionMessageParam,
              toolAssistantMessages: []
            };
          }

          let toolActiveMs = 0;
          let currentToolStartTime: number | undefined;
          const {
            result: {
              response,
              assistantMessages: toolAssistantMessages,
              assistantResponses: toolAssistantResponses,
              usages: toolUsages,
              interactive,
              stop: stopLoop,
              skipResponseCompress,
              errorMessage,
              hideInUI,
              continuationMessage,
              metadata,
              content: toolContent
            },
            caughtErrorMessage: toolErrorMessage
          } = await executeToolWithStopGrace(
            async () => {
              const startTime = Date.now();
              currentToolStartTime = startTime;
              onToolRunStart?.({
                call: tool
              });
              try {
                return await onRunTool({
                  call: tool,
                  messages: cloneRequestMessages,
                  assistantMessage: llmAssistantMessage
                });
              } finally {
                toolActiveMs += Date.now() - startTime;
                currentToolStartTime = undefined;
              }
            },
            { skipResponseCompressOnFallback: true }
          );
          if (hideInUI) hiddenTools.add(tool);
          const toolExecActiveMs =
            toolActiveMs +
            (currentToolStartTime === undefined ? 0 : Date.now() - currentToolStartTime);
          // 工具执行与结果压缩独立排队，仅累计获准后的实际执行耗时。
          let compressActiveMs = 0;
          const { toolFinalResponse, toolResponseCompress, isCompressed } = await (async () => {
            const raw = {
              toolResponseCompress: undefined,
              toolFinalResponse: normalizeToolResponseContent(response),
              isCompressed: false
            };
            if (skipResponseCompress || isStopping()) return raw;

            const compressionRace = await runWithLeafGraceAndConcurrency({
              task: async () => {
                const compressStartTime = Date.now();
                try {
                  return await compressToolResponse({
                    response,
                    model: modelData,
                    reasoningEffort: body.reasoning_effort,
                    userKey,
                    teamId,
                    checkIsStopping: isAborted,
                    signal: stopSignal
                  });
                } finally {
                  compressActiveMs = Date.now() - compressStartTime;
                }
              }
            });
            if (compressionRace.status === 'detached') return raw;
            const compressionResult = compressionRace.value;
            const { compressed: compressed_context, usage: compressionUsage } = compressionResult;
            const normalizedCompressedContext = normalizeToolResponseContent(compressed_context);
            if (compressionUsage) {
              return {
                toolFinalResponse: normalizedCompressedContext,
                isCompressed: true,
                toolResponseCompress: {
                  response: normalizedCompressedContext,
                  modelName: modelData.name,
                  usage: compressionUsage,
                  requestIds: compressionResult.requestIds ?? [],
                  seconds: +(compressActiveMs / 1000).toFixed(2)
                }
              };
            }

            return {
              toolFinalResponse: normalizedCompressedContext,
              isCompressed: normalizedCompressedContext !== raw.toolFinalResponse
            };
          })();

          // 工具返回结构化 content 时，保留最终展示/计费文本作为 text part，
          // 事件、聊天记录和下一轮模型请求必须使用同一份内容。
          const toolMessageContent = isCompressed
            ? toolFinalResponse
            : buildToolMessageContent({ content: toolContent, text: toolFinalResponse });

          onToolRunEnd?.({
            call: tool,
            response: toolFinalResponse,
            content: toolMessageContent,
            assistantMessages: toolAssistantMessages,
            assistantResponses: toolAssistantResponses,
            ...(toolErrorMessage || errorMessage
              ? { errorMessage: toolErrorMessage || errorMessage }
              : {}),
            seconds: +((toolExecActiveMs + compressActiveMs) / 1000).toFixed(2),
            usages: [...toolUsages, ...(toolResponseCompress ? [toolResponseCompress.usage] : [])],
            toolResponseCompress,
            metadata,
            hideInUI,
            interactive: isStopping() ? undefined : interactive
          });

          return {
            tool,
            interactive,
            stopLoop,
            continuationMessage,
            toolMessage: {
              tool_call_id: tool.id,
              role: ChatCompletionRequestMessageRoleEnum.Tool,
              content: toolMessageContent
            } as ChatCompletionMessageParam,
            toolAssistantMessages: filterEmptyAssistantMessages(toolAssistantMessages)
          };
        };

        // 按 toolCalls 原始顺序写回工具结果，保证后续 LLM 上下文稳定。
        const appendToolRunResults = async (toolRunResults: ToolRunResult[]) => {
          for (const {
            tool,
            interactive,
            stopLoop,
            toolMessage,
            toolAssistantMessages,
            continuationMessage
          } of toolRunResults) {
            if (interactive && !isStopping()) {
              pause = {
                interactive,
                toolCallId: tool.id
              };
            }
            if (stopLoop) {
              stopAgentLoop = true;
            }

            assistantMessages.push(toolMessage);
            await appendRequestMessages(toolMessage);
            // toolAssistantMessages 也需要记录成 AI 响应，所以这里需要推送。
            assistantMessages.push(...toolAssistantMessages);
            if (continuationMessage) continuationMessages.push(continuationMessage);
          }
        };

        const safeBatchToolSize = Math.max(1, batchToolSize);
        let toolIndex = 0;

        // 整批拦截必须早于第一个串行或并行工具，已产生的模型用量仍按本轮结算。
        while (!repeated && toolIndex < toolCalls.length) {
          const currentTool = toolCalls[toolIndex];

          // 只能串行的工具
          if (!canBatchTool(currentTool)) {
            const result = await runTool({
              tool: currentTool
            });
            await appendToolRunResults([result]);
            toolIndex++;

            // 交互或 stop 工具已经决定暂停当前 loop，不能再执行同一轮中排在后面的工具，
            // 否则会在用户回答前产生额外副作用，且恢复上下文无法准确反映实际执行顺序。
            if (pause || stopAgentLoop || isStopping()) {
              break;
            }
            continue;
          }

          // 可并行的工具一起执行
          const batchTools: ChatCompletionMessageToolCall[] = [];
          while (
            toolIndex < toolCalls.length &&
            batchTools.length < safeBatchToolSize &&
            canBatchTool(toolCalls[toolIndex])
          ) {
            batchTools.push(toolCalls[toolIndex]);
            toolIndex++;
          }

          const toolRunResults = await batchRun({
            arr: batchTools,
            fn: async (tool) =>
              runTool({
                tool
              }),
            batchSize: safeBatchToolSize
          });
          await appendToolRunResults(toolRunResults);

          // 同一并发批次已经启动的工具无法撤回，但后续批次不应在暂停信号后继续调度。
          if (pause || stopAgentLoop || isStopping()) {
            break;
          }
        }

        // 与暂停后剩余的调用一样，逐条配对未执行结果，保留审核及参数错误的原始提示。
        const skipMessage = repeated
          ? parseI18nString(repeatedBatchError, lang)
          : 'Tool was not executed because a preceding tool paused or stopped the loop.';
        for (; toolIndex < toolCalls.length; toolIndex++) {
          const tool = toolCalls[toolIndex];
          const reason = blockedToolCalls[tool.id];
          const response = isStopping()
            ? STOPPED_TOOL_RESPONSE_TEXT
            : repeated && reason
              ? blockedResponse(reason)
              : skipMessage;
          const toolMessage: ChatCompletionMessageParam = {
            role: ChatCompletionRequestMessageRoleEnum.Tool,
            tool_call_id: tool.id,
            content: response
          };
          assistantMessages.push(toolMessage);
          await appendRequestMessages(toolMessage);
          onToolRunEnd?.({
            call: tool,
            response,
            seconds: 0,
            // 未执行的重复批次按同一位置继承上次的隐藏状态。
            ...(repeated && hiddenTools.has(previous.calls[toolIndex]) && { hideInUI: true }),
            ...(repeated && { usages: [] })
          });
        }
        if (repeated) {
          if (!isStopping()) requestError = new Error(skipMessage);
          break;
        }

        lastBatch = answer
          ? undefined
          : {
              signature,
              count: (previous?.count ?? 0) + 1,
              calls: toolCalls
            };

        // 先补齐同一 assistant 的全部工具结果，再追加 User，避免破坏工具调用配对。
        if (!pause && !stopAgentLoop && !isStopping()) {
          for (const content of continuationMessages) await appendContinuationMessage(content);
        }
      }

      // 暂停、工具显式停止和取消优先于业务完成判断。
      if (pause || stopAgentLoop || isStopping()) {
        break;
      }
      if (toolCalls.length > 0) {
        if (runTimes >= maxRunAgentTimes) {
          requestError = new Error(`Agent loop reached max run times: ${maxRunAgentTimes}`);
          break;
        }
        continue;
      }

      // 只有模型自然结束时，才由业务策略决定是否追加指令继续。
      lastBatch = undefined;
      try {
        if (!completionPolicy) break;
        const decision = await completionPolicy({ requestIndex: runTimes, answerText: answer });
        // 策略可能异步执行，等待期间的取消不能触发下一轮请求。
        if (isStopping() || decision.action === 'complete') {
          break;
        }
        // 续跑指令是服务端输入，按 User 角色落库；不伪造模型工具调用，也不提升为 System。
        await appendContinuationMessage(decision.message);
        if (runTimes >= maxRunAgentTimes) {
          requestError = new Error(`Agent loop reached max run times: ${maxRunAgentTimes}`);
          break;
        }
      } catch (error) {
        requestError = error;
        break;
      }
    }

    return {
      requestIds,
      error: requestError,
      model: modelData.model,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      llmTotalPoints,
      contextCheckpoint,
      completeMessages: requestMessages,
      assistantMessages,
      pause,
      finish_reason
    };
  } finally {
    exitScheduler?.();
  }
};
