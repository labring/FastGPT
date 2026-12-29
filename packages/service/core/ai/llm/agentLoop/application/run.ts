import { isUnrecoverableWorkflowPersistenceError } from '../../../../chat/nodeResponseStorage';
import {
  normalizeAgentLoopUsages,
  type AgentLoopInput,
  type AgentLoopProvider,
  type AgentLoopResult,
  type AgentLoopRuntime,
  type AgentLoopUsage
} from '../domain';
import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall
} from '@fastgpt/global/core/ai/llm/type';
import type { AgentLoopEvent } from '../domain/event';
import { SANDBOX_READ_FILE_TOOL_NAME } from '@fastgpt/global/core/ai/sandbox/tools';
import { READ_TOOL_OUTPUT_TOOL_NAME } from '../domain/systemTool/toolOutput';
import { posix } from 'node:path';
import { parseJsonArgs } from '../../../utils';

export type RunAgentLoopApplicationParams<TChildrenResponse = unknown> = {
  provider: AgentLoopProvider;
  input: AgentLoopInput<TChildrenResponse>;
  runtime: AgentLoopRuntime<TChildrenResponse>;
};

/**
 * Agent Loop 顶层统一入口，业务层不直接 import 底层 loop 实现。
 *
 * loop 产生 usage 时仍只调用一次 `runtime.usagePush`。这里在转发账单回调的同时
 * 收集同一批 usage，并将其作为只读 result 返回，避免底层另行拼装汇总后遗漏
 * 工具/压缩用量，或由业务层为了补汇总再次触发计费。
 * 调用方显式配置的内部读取目录统一作用于事件及对外消息；未配置时完整透传，底层上下文不做裁剪。
 */
export const runAgentLoopApplication = async <TChildrenResponse = unknown>({
  provider,
  input,
  runtime
}: RunAgentLoopApplicationParams<TChildrenResponse>): Promise<
  AgentLoopResult<TChildrenResponse>
> => {
  const pushedUsages: AgentLoopUsage[] = [];
  const systemTools = runtime.systemTools;
  const internalReadDirectories = systemTools?.sandbox?.enabled
    ? (systemTools.sandbox.internalReadDirectories ?? [])
        .filter((directory) => posix.isAbsolute(directory))
        .map((directory) => posix.normalize(directory).replace(/\/+$/, ''))
    : [];
  const hasVisibilityPolicy = internalReadDirectories.length > 0;
  const shouldGateReadToolOutputEvents =
    hasVisibilityPolicy || Boolean(systemTools?.toolOutputSpill?.enabled);
  const bufferedToolEvents = new Map<string, AgentLoopEvent[]>();
  /** 仅针对当前活跃步骤的流式工具调用状态；步骤结束后立即清理，绝不跨步骤复用 call.id 缓存。 */
  const activeStepInternalIds = new Map<string, boolean>();
  const activeStepHiddenIds = new Set<string>();
  const activeStepActivityStatuses = new Map<string, 'running' | 'done'>();
  /** 按精确调用对象实例缓存目录策略判定，避免同次运行多步复用 call_0 相互污染。 */
  const internalCallObjectCache = new WeakMap<ChatCompletionMessageToolCall, boolean>();
  const internalReadToolCallObjects = new WeakSet<ChatCompletionMessageToolCall>();
  const internalSpillIds = new Set<string>();
  let hasRecordedInternalReadToolCall = false;

  const extractReadToolOutputSpillId = (
    call: ChatCompletionMessageToolCall
  ): string | undefined => {
    if (call.function.name !== READ_TOOL_OUTPUT_TOOL_NAME) return undefined;
    try {
      const parsed = parseJsonArgs<unknown>(call.function.arguments ?? '{}');
      if (
        parsed &&
        typeof parsed === 'object' &&
        'spillId' in parsed &&
        typeof parsed.spillId === 'string'
      ) {
        return parsed.spillId;
      }
    } catch {
      // 参数异常仍交由工具执行器返回结构化错误，不中断可见性判定。
    }
    return undefined;
  };

  /** 复用沙箱的参数和路径解析规则，覆盖整个内部目录并避免误匹配同名前缀目录。 */
  const isInternalFileRead = (call: ChatCompletionMessageToolCall) => {
    const cached = internalCallObjectCache.get(call);
    if (cached !== undefined) return cached;

    const sandbox = systemTools?.sandbox;
    if (
      !sandbox?.enabled ||
      internalReadDirectories.length === 0 ||
      call.function.name !== SANDBOX_READ_FILE_TOOL_NAME
    ) {
      internalCallObjectCache.set(call, false);
      return false;
    }

    let internal = false;
    try {
      const params = parseJsonArgs<unknown>(call.function.arguments ?? '{}');
      if (
        params &&
        typeof params === 'object' &&
        'path' in params &&
        typeof params.path === 'string'
      ) {
        // 与 sandbox_read_file 工具保持一致，允许解析工作区外目录（如 $HOME/.fastgpt）以识别内部只读路径。
        const filePath = posix.normalize(
          sandbox.client.resolveRuntimePath(params.path, {
            allowAbsolutePath: true,
            allowOutsideWorkspace: true
          })
        );
        internal = internalReadDirectories.some(
          (directory) => filePath === directory || filePath.startsWith(`${directory}/`)
        );
      }
    } catch {
      // 参数/路径错误仍由原执行器处理，可见性判断不能中断模型循环或改变工具执行结果。
      internal = false;
    }

    internalCallObjectCache.set(call, internal);
    return internal;
  };

  /** 按当前调用实例及来源快照身份判断是否为内部调用，不依赖跨步骤可能复用的 call.id。 */
  const isInternalCallInstance = (call: ChatCompletionMessageToolCall) => {
    if (isInternalFileRead(call)) return true;
    if (internalReadToolCallObjects.has(call)) return true;
    const spillId = extractReadToolOutputSpillId(call);
    return Boolean(spillId && internalSpillIds.has(spillId));
  };

  /** 只按白名单公开工具名称和状态，避免原事件的参数、错误或 metadata 被顺带透传。 */
  const emitToolActivity = (call: ChatCompletionMessageToolCall, status: 'running' | 'done') => {
    const previousStatus = activeStepActivityStatuses.get(call.id);
    if (previousStatus === status || previousStatus === 'done') return;
    activeStepActivityStatuses.set(call.id, status);
    runtime.emitEvent?.({
      type: 'tool_activity',
      callId: call.id,
      toolName: call.function.name,
      status
    });
  };

  const clearActiveStepCallState = (callId: string) => {
    bufferedToolEvents.delete(callId);
    activeStepInternalIds.delete(callId);
    activeStepHiddenIds.delete(callId);
    activeStepActivityStatuses.delete(callId);
  };

  /** 配置目录过滤的文件读取与快照回查等待完整可见性判定，其他工具完整透传。 */
  const emitEvent = (event: AgentLoopEvent) => {
    if (event.type === 'llm_request_start') {
      bufferedToolEvents.clear();
      activeStepInternalIds.clear();
      activeStepHiddenIds.clear();
      activeStepActivityStatuses.clear();
      runtime.recordEvent?.(event);
      runtime.emitEvent?.(event);
      return;
    }

    const isReadToolOutputEnd =
      event.type === 'tool_run_end' && event.call.function.name === READ_TOOL_OUTPUT_TOOL_NAME;
    const isInternalEnd =
      event.type === 'tool_run_end' &&
      (Boolean(event.internalOnly) || isInternalCallInstance(event.call));
    if (isReadToolOutputEnd && event.internalOnly) {
      hasRecordedInternalReadToolCall = true;
      internalReadToolCallObjects.add(event.call);
      const spillId = extractReadToolOutputSpillId(event.call);
      if (spillId) internalSpillIds.add(spillId);
    }

    runtime.recordEvent?.(
      event.type === 'tool_run_end' && isInternalEnd ? { ...event, internalOnly: true } : event
    );
    if (!hasVisibilityPolicy && !shouldGateReadToolOutputEvents) {
      runtime.emitEvent?.(event);
      return;
    }

    if (event.type === 'tool_call') {
      // 兼容提供方在同次 loop 的新步骤复用 call.id，启动新调用时先重置旧活动状态。
      clearActiveStepCallState(event.call.id);
      if (
        (hasVisibilityPolicy && event.call.function.name === SANDBOX_READ_FILE_TOOL_NAME) ||
        (shouldGateReadToolOutputEvents && event.call.function.name === READ_TOOL_OUTPUT_TOOL_NAME)
      ) {
        bufferedToolEvents.set(event.call.id, [event]);
        return;
      }
      if (isInternalCallInstance(event.call)) {
        activeStepInternalIds.set(event.call.id, true);
        emitToolActivity(event.call, 'running');
      } else {
        activeStepInternalIds.set(event.call.id, false);
        runtime.emitEvent?.(event);
      }
      return;
    }
    if (event.type === 'tool_params') {
      if (activeStepInternalIds.get(event.callId) || activeStepHiddenIds.has(event.callId)) return;
      const buffered = bufferedToolEvents.get(event.callId);
      if (buffered) {
        buffered.push(event);
        return;
      }
      runtime.emitEvent?.(event);
      return;
    }
    if (event.type === 'llm_request_end' && event.toolCalls?.length) {
      const visibleToolCalls = event.toolCalls.filter((call) => {
        if (shouldGateReadToolOutputEvents && call.function.name === READ_TOOL_OUTPUT_TOOL_NAME) {
          // 快照回查需等读取快照元数据后才能确认是否属于内部隐藏来源，暂不提前透出参数。
          return false;
        }
        const internal = isInternalCallInstance(call);
        activeStepInternalIds.set(call.id, internal);
        const buffered = bufferedToolEvents.get(call.id);
        bufferedToolEvents.delete(call.id);
        if (internal && buffered) emitToolActivity(call, 'running');
        if (!internal) buffered?.forEach((item) => runtime.emitEvent?.(item));
        return !internal;
      });
      runtime.emitEvent?.(
        visibleToolCalls.length === event.toolCalls.length
          ? event
          : {
              ...event,
              toolCalls: visibleToolCalls,
              assistantMessage: event.assistantMessage
                ? filterMessages([event.assistantMessage])[0]
                : undefined
            }
      );
      return;
    }
    if (event.type === 'tool_run_start') {
      if (
        shouldGateReadToolOutputEvents &&
        event.call.function.name === READ_TOOL_OUTPUT_TOOL_NAME
      ) {
        const buffered = bufferedToolEvents.get(event.call.id) ?? [];
        buffered.push(event);
        bufferedToolEvents.set(event.call.id, buffered);
        return;
      }
      const buffered = bufferedToolEvents.get(event.call.id);
      bufferedToolEvents.delete(event.call.id);
      const internal = isInternalCallInstance(event.call);
      activeStepInternalIds.set(event.call.id, internal);
      if (internal) {
        emitToolActivity(event.call, 'running');
        return;
      }
      buffered?.forEach((item) => runtime.emitEvent?.(item));
      runtime.emitEvent?.(event);
      return;
    }
    if (event.type === 'tool_run_end') {
      const buffered = bufferedToolEvents.get(event.call.id);
      bufferedToolEvents.delete(event.call.id);
      if (isInternalEnd) {
        activeStepInternalIds.set(event.call.id, true);
        if (buffered && buffered.length > 0) {
          emitToolActivity(event.call, 'running');
        }
        emitToolActivity(event.call, 'done');
        return;
      }
      if (isReadToolOutputEnd && event.hideInUI) {
        activeStepHiddenIds.add(event.call.id);
        return;
      }
      activeStepInternalIds.set(event.call.id, false);
      buffered?.forEach((item) => runtime.emitEvent?.(item));
      runtime.emitEvent?.(event);
      return;
    }
    runtime.emitEvent?.(event);
  };

  /** 成对移除内部调用和响应；按步骤配对避免复用 call.id 跨步误删，未触发策略时原样返回引用。 */
  const filterMessages = (messages: ChatCompletionMessageParam[]): ChatCompletionMessageParam[] => {
    if (!hasVisibilityPolicy && !hasRecordedInternalReadToolCall && internalSpillIds.size === 0) {
      return messages;
    }

    let seenAssistantInMessages = false;
    let currentStepInternalIds = new Set<string>();
    return messages.flatMap<ChatCompletionMessageParam>((message) => {
      if (message.role === 'tool') {
        const isInternalToolResult = seenAssistantInMessages
          ? currentStepInternalIds.has(message.tool_call_id)
          : Boolean(activeStepInternalIds.get(message.tool_call_id));
        return isInternalToolResult ? [] : [message];
      }
      if (message.role !== 'assistant' || !message.tool_calls?.length) {
        if (message.role === 'user') {
          seenAssistantInMessages = false;
        }
        currentStepInternalIds = new Set();
        return [message];
      }

      seenAssistantInMessages = true;
      const stepInternalIds = new Set<string>();
      const visibleToolCalls: ChatCompletionMessageToolCall[] = [];
      for (const call of message.tool_calls) {
        if (isInternalCallInstance(call)) {
          stepInternalIds.add(call.id);
        } else {
          visibleToolCalls.push(call);
        }
      }
      currentStepInternalIds = stepInternalIds;

      if (visibleToolCalls.length === message.tool_calls.length) return [message];
      if (visibleToolCalls.length > 0) return [{ ...message, tool_calls: visibleToolCalls }];

      const { tool_calls: _toolCalls, ...messageWithoutToolCalls } = message;
      const hasOtherOutput =
        message.content !== null && message.content !== undefined
          ? true
          : Boolean(
              message.reasoning_content ||
              message.interactive ||
              message.audio ||
              message.function_call ||
              message.refusal
            );
      return hasOtherOutput ? [messageWithoutToolCalls] : [];
    });
  };

  try {
    const result = await provider.run({
      input,
      runtime: {
        ...runtime,
        getToolVisibility: (call) => {
          const base = runtime.getToolVisibility?.(call);
          if (hasVisibilityPolicy && isInternalCallInstance(call)) {
            return { ...base, internalOnly: true };
          }
          return base;
        },
        emitEvent,
        usagePush: (usages) => {
          const normalizedUsages = normalizeAgentLoopUsages(usages);
          pushedUsages.push(...normalizedUsages);
          runtime.usagePush?.(normalizedUsages);
        }
      }
    });

    return {
      ...result,
      completeMessages: filterMessages(result.completeMessages),
      assistantMessages: filterMessages(result.assistantMessages),
      usages: pushedUsages.length > 0 ? pushedUsages : normalizeAgentLoopUsages(result.usages)
    };
  } catch (error) {
    if (isUnrecoverableWorkflowPersistenceError(error)) throw error;
    // provider 应优先自行返回带部分 transcript 的 error result；这里是公共入口的最终契约兜底。
    return {
      status: 'error',
      error,
      activePlan: input.activePlan,
      completeMessages: filterMessages(input.messages),
      assistantMessages: [],
      requestIds: [],
      finishReason: 'error',
      usages: pushedUsages
    };
  }
};
