import type { ChatCompletionCreateParams, CompletionUsage } from 'openai/resources';
import type {
  ChatCompletionMessageToolCall,
  CompletionFinishReason,
  StreamResponseType
} from '@fastgpt/global/core/ai/llm/type';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { removeDatasetCiteText } from '@fastgpt/global/core/ai/llm/utils';
import { createDatasetCiteStreamFilter, parseLLMStreamResponse } from '../../../utils';
import { matchPromptToolStreamPrefix, parsePromptToolCall } from '../../promptCall';
import type { CompleteParams, CompleteResponse, CreateLLMResponseProps } from '../types';
import { normalizeNativeToolCalls, normalizeToolName } from './normalize';
import type { AIApiRequestMeta } from '../../../config';
import { createUserKeyError } from '../createChatCompletion';
import { isStopRequested } from '../../../../../common/system/abort';

/**
 * `createStreamResponse` 实际消费的最小流式分片契约：兼容完整 OpenAI `ChatCompletionChunk`
 * 以及部分供应商省略 `choices`/`delta`/`index` 或附加 `reasoning_content`/`error` 的响应形态。
 */
export type LLMStreamChunk = {
  choices?: {
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: {
        index?: number | null;
        id?: string | null;
        type?: string;
        function?: {
          name?: string | null;
          arguments?: string | null;
        };
      }[];
    };
    finish_reason?: CompletionFinishReason;
  }[];
  usage?: CompletionUsage | null;
  error?: unknown;
};

/** `createStreamResponse` 消费的最小流对象契约（`StreamResponseType` 天然满足） */
export type LLMStreamResponse = AsyncIterable<LLMStreamChunk> & {
  controller?: Pick<AbortController, 'abort'>;
};

/**
 * 解析 stream completion 响应。
 *
 * 三种分支分别处理：
 * - toolChoice：按身份聚合原生 tool_calls delta，同时保留过滤前的工具输出。
 * - prompt tool：模型把工具协议输出在文本里，需要先控制可见流式输出，再在结束后解析 tool_calls。
 * - 普通文本：只转发 reasoning 与正文 delta。
 */
export const createStreamResponse = async ({
  body,
  response,
  requestMeta,
  isAborted,
  signal,
  onStreaming,
  onReasoning,
  onToolCall,
  onToolParam
}: CompleteParams & {
  response: StreamResponseType | LLMStreamResponse;
  requestMeta?: AIApiRequestMeta;
  isAborted?: CreateLLMResponseProps<ChatCompletionCreateParams>['isAborted'];
  signal?: AbortSignal;
}): Promise<CompleteResponse> => {
  const { retainDatasetCite = true, tools, toolCallMode = 'toolChoice', model } = body;
  const isUserAborted = () => isStopRequested({ stopSignal: signal, checkIsStopping: isAborted });

  const { parsePart, getResponseData, updateFinishReason, updateError } = parseLLMStreamResponse();

  /** 只转换上游迭代器异常；消费端解析/回调抛错仍交给外层按系统异常处理。 */
  async function* readStream() {
    try {
      yield* response;
    } catch (error) {
      throw requestMeta?.usedUserOpenAIKey ? createUserKeyError({ error, requestMeta }) : error;
    }
  }

  /** 解包消费端或上游抛出的包装错误，保持其他原始异常值不变。 */
  const unwrapStreamError = (err: unknown): unknown =>
    typeof err === 'object' && err !== null && 'error' in err && err.error ? err.error : err;

  /** 用户中断时未完成的 tool call 不能作为有效调用返回或调度。 */
  let aborted = false;

  /**
   * 统一读取、取消和异常捕获；各模式按原有顺序消费解析后的正文、思考和工具增量。
   * 流结束后统一结算 parser 暂存的内容（think 头/尾标签前缀、引用缓冲）：
   *   finish_reason       - 该分片已结算，这里没有剩余内容
   *   无 finish_reason 的 EOF / 用户取消 - 剩余内容照常经过回调，并计入最终结果
   *   异常（上游或回调） - 剩余内容只计入最终结果，不再调用回调
   */
  const consumeStream = async (
    onPart: (
      data: ReturnType<typeof parsePart>,
      meta: { part: LLMStreamChunk; isStreamClosed: boolean }
    ) => void | Promise<void>,
    options: { parseRetainDatasetCite?: boolean } = {}
  ) => {
    const parseRetainDatasetCite = options.parseRetainDatasetCite ?? retainDatasetCite;
    let controllerAborted = false;
    const abortResponseController = () => {
      if (controllerAborted) return;
      controllerAborted = true;
      response.controller?.abort();
    };
    const markAborted = () => {
      // 用户中断是正常关闭，保留已经收到的内容。
      aborted = true;
      abortResponseController();
      updateFinishReason('close');
    };
    if (signal?.aborted) {
      abortResponseController();
    } else if (signal) {
      signal.addEventListener('abort', abortResponseController, { once: true });
    }

    try {
      for await (const part of readStream()) {
        if (isUserAborted()) {
          markAborted();
          break;
        }

        await onPart(
          parsePart({
            part,
            parseThinkTag: model.config.reasoning,
            retainDatasetCite: parseRetainDatasetCite
          }),
          { part, isStreamClosed: false }
        );

        if (isUserAborted()) {
          markAborted();
          break;
        }
      }
    } catch (error: unknown) {
      if (isUserAborted()) {
        markAborted();
      } else {
        // 包含读取和消费回调异常，先保留 parser 状态，再由上层决定是否抛出。
        updateError(unwrapStreamError(error));
      }
    } finally {
      signal?.removeEventListener('abort', abortResponseController);
      // 流结束边界复查最终停止状态：若停止信号在最后一个 chunk 回调内转真且上游紧接着 EOF，
      // 循环不会再进入下一轮检查，必须在此兜底判定 close。
      if (isUserAborted() && !aborted) {
        markAborted();
      }
    }

    // 与循环内一致：取消时忽略结算回调的异常，已有错误时保留第一个错误。
    const hasError = () => !!getResponseData().error;
    try {
      const rest = parsePart({
        part: {},
        parseThinkTag: model.config.reasoning,
        retainDatasetCite: parseRetainDatasetCite,
        isStreamClosed: true
      });
      if (!hasError()) {
        await onPart(rest, { part: {}, isStreamClosed: true });
      }
    } catch (error: unknown) {
      if (!aborted && !hasError()) updateError(unwrapStreamError(error));
    }
    // 结算回调内同样可能触发停止，与流内一致判定 close。
    if (isUserAborted() && !aborted) {
      markAborted();
    }
  };

  if (tools?.length) {
    if (toolCallMode === 'toolChoice') {
      type ToolCallAccumulator = {
        index?: number;
        id?: string;
        name: string;
        arguments: string;
        eventId?: string;
      };
      // 优先按 index 合并；仅当双方都缺 index 时按 id 匹配，不猜测无身份片段的归属。
      const toolCalls: ToolCallAccumulator[] = [];
      const toolNames = new Set(tools.map((tool) => tool.function.name));
      let toolCallError: Error | undefined;

      await consumeStream(async ({ reasoningContent, responseContent }, { part }) => {
        if (reasoningContent) {
          await onReasoning?.({ text: reasoningContent });
        }
        if (responseContent) {
          await onStreaming?.({ text: responseContent });
        }

        const responseChoice = part.choices?.[0]?.delta;
        if (responseChoice?.tool_calls?.length) {
          responseChoice.tool_calls.forEach((toolCall) => {
            // 协议冲突后继续读取正文和 usage，但不再派发可能串到其他工具的事件。
            if (toolCallError) return;
            const index = toolCall.index ?? undefined;
            const id = toolCall.id || undefined;
            // 同一 index 换 id 时会新建累加器，后续无 id 片段应归属最近开始的调用。
            const existing = toolCalls.findLast((call) => {
              if (index !== undefined && call.index !== undefined) {
                return call.index === index && (!call.id || !id || call.id === id);
              }
              return index === undefined && call.index === undefined && !!id && call.id === id;
            });
            const current: ToolCallAccumulator = existing ?? {
              index,
              id,
              name: '',
              arguments: ''
            };
            if (!existing) toolCalls.push(current);
            if (id) current.id = id;
            if (toolCall.function?.name) {
              const nextName = toolCall.function.name;
              if (current.name && normalizeToolName(current.name) !== normalizeToolName(nextName)) {
                toolCallError = new Error(
                  `LLM tool call error: tool name changed from ${current.name} to ${nextName}.`,
                  { cause: toolCall }
                );
                return;
              }
              // name 是完整身份字段；重复下发可忽略，arguments 才按 delta 拼接。
              current.name = nextName;
            }
            if (toolCall.function?.arguments) {
              current.arguments += toolCall.function.arguments;
            }

            // 名称晚于参数到达时先缓存参数，匹配本轮工具后一次性派发开始事件。
            const normalizedName = normalizeToolName(current.name);
            if (!toolNames.has(normalizedName)) return;

            const call: ChatCompletionMessageToolCall = {
              id: current.eventId ?? current.id ?? getNanoid(6),
              type: 'function',
              function: { name: normalizedName, arguments: current.arguments }
            };
            if (!current.eventId) {
              // eventId 同时标记开始事件已发送；上游 id 晚到时也保持对外身份不变。
              current.eventId = call.id;
              // 开始事件包含全部已缓存参数，本块不能再作为增量重复发送。
              onToolCall?.({ call });
              return;
            }

            const argDelta = toolCall.function?.arguments;
            if (argDelta) {
              onToolParam?.({ call, argsDelta: argDelta });
            }
          });
        }
      });

      const { reasoningContent, content, finish_reason, usage, error } = getResponseData();
      const mergedToolCalls = toolCalls
        .sort((a, b) => (a.index ?? Number.MAX_SAFE_INTEGER) - (b.index ?? Number.MAX_SAFE_INTEGER))
        .map((call) => ({
          id: call.eventId ?? call.id ?? getNanoid(6),
          type: 'function' as const,
          function: { name: call.name, arguments: call.arguments }
        }));

      return {
        // 接口错误优先，工具名称冲突作为普通解析错误返回。
        error: error ?? toolCallError,
        answerText: content,
        reasoningText: reasoningContent,
        usage,
        finish_reason,
        toolCalls: toolCallError
          ? []
          : normalizeNativeToolCalls({ toolCalls: mergedToolCalls, toolNames })
      };
    } else {
      let startResponseWrite = false;
      let answer = '';
      // prompt 工具模式先基于原文识别 0:/1: 协议头，进入答复阶段后再统一经过引用过滤与缓冲，
      // 确保首段 matched.text 与后续分片共用同一条可见文本管道，避免重复发送或漏过滤首段引用。
      const citeFilter = createDatasetCiteStreamFilter();

      await consumeStream(
        async ({ reasoningContent, content, finishReason }, { isStreamClosed }) => {
          answer += content;

          if (reasoningContent) {
            await onReasoning?.({ text: reasoningContent });
          }

          const isCiteEnd = isStreamClosed || !!finishReason;
          if (startResponseWrite) {
            if (content || isCiteEnd) {
              const visibleDelta = citeFilter.feed({
                text: content,
                retainDatasetCite,
                isStreamEnd: isCiteEnd
              });
              if (visibleDelta) {
                await onStreaming?.({ text: visibleDelta });
              }
            }
          } else if (content) {
            const matched = matchPromptToolStreamPrefix(answer);
            if (matched.type === 'answer' || matched.type === 'plain') {
              startResponseWrite = true;
              const visibleDelta = citeFilter.feed({
                text: matched.text,
                retainDatasetCite,
                isStreamEnd: isCiteEnd
              });
              if (visibleDelta) {
                await onStreaming?.({ text: visibleDelta });
              }
            }
          }
        },
        { parseRetainDatasetCite: true }
      );

      const { reasoningContent, content, finish_reason, usage, error } = getResponseData();
      // prompt tool 模式结束后用完整文本解析最终回答和工具调用；用户中断时不对外派发工具回调。
      const { answer: llmAnswer, streamAnswer, toolCalls } = parsePromptToolCall(content);

      // 未进入流式输出阶段就中止或报错时，尚未经过 onStreaming/审核的待判定正文不能回流到最终结果。
      const isCompletedNormally = !aborted && !error;
      const pendingStreamAnswer = isCompletedNormally
        ? streamAnswer ||
          (!startResponseWrite ? removeDatasetCiteText(llmAnswer, retainDatasetCite) : '')
        : '';

      let finalError = error;
      if (pendingStreamAnswer) {
        try {
          await onStreaming?.({ text: pendingStreamAnswer });
        } catch (err: unknown) {
          finalError = unwrapStreamError(err);
        }
      }

      if (!aborted) {
        toolCalls?.forEach((call) => {
          onToolCall?.({ call });
        });
      }

      return {
        error: finalError,
        answerText: startResponseWrite || isCompletedNormally ? llmAnswer : '',
        reasoningText: reasoningContent,
        finish_reason,
        usage,
        toolCalls
      };
    }
  } else {
    await consumeStream(async ({ reasoningContent, responseContent }) => {
      if (reasoningContent) {
        await onReasoning?.({ text: reasoningContent });
      }
      if (responseContent) {
        await onStreaming?.({ text: responseContent });
      }
    });

    const { reasoningContent, content, finish_reason, usage, error } = getResponseData();

    return {
      error,
      answerText: content,
      reasoningText: reasoningContent,
      finish_reason,
      usage
    };
  }
};
