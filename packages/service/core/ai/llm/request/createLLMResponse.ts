import type { ModelCallUsage } from '@fastgpt/global/support/wallet/bill/type';
import type { ChatCompletionCreateParams } from 'openai/resources';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool
} from '@fastgpt/global/core/ai/llm/type';
import { getLogger, LogCategories } from '../../../../common/logger';
import { isStopRequested } from '../../../../common/system/abort';
import { countGptMessagesTokens } from '../../../../common/string/tiktoken/index';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { mergeAssistantFieldMessages } from '@fastgpt/global/core/chat/adapt';
import { promptToolCallMessageRewrite } from '../promptCall';
import { loadRequestMessages } from '../utils';
import { stripGeneratedMediaAttachmentAnchors } from '../mediaAttachmentAnchor';
import { createLLMRequestId, sanitizeLLMRequestRecordPayload } from '../../record/controller';
import type { AIApiRequestMeta } from '../../config';
import { createChatCompletion, normalizeLLMUpstreamError } from './createChatCompletion';
import { useLLMResponseAccumulator } from './hooks/useLLMResponseAccumulator';
import { llmCompletionsBodyFormat } from './requestBody';
import {
  saveLLMErrorRecord as persistLLMErrorRecord,
  saveLLMResponseRecord as persistLLMResponseRecord
} from './records';
import { createCompleteResponse } from './response/complete';
import {
  normalizeLLMCacheUsage,
  resolveCallTokens,
  isTerminatedFinishReason,
  normalizeCompletionFinishReason,
  reconcileFinalToolCalls,
  redactToolCalls
} from './response/normalize';
import { createStreamResponse } from './response/stream';
import type { CreateLLMResponseProps, LLMAttachedMediaType, LLMResponse } from './types';
import {
  checkOutputTextModeration,
  checkToolParamsModeration,
  createStreamModerationBuffer
} from '../../../plugin/moderation/output';
import { getErrText, UserError } from '@fastgpt/global/common/error/utils';
import {
  isModerationBlockErrorMessage,
  MODERATION_BLOCKED_ERROR_MESSAGE
} from '@fastgpt/global/core/plugin/moderation/constants';

const logger = getLogger(LogCategories.MODULE.AI.LLM);

/**
 * 底层 LLM 请求入口，负责把 FastGPT 内部 body 转成模型请求、执行请求、解析响应并保存请求详情。
 *
 * 这里刻意屏蔽了上层不需要关心的差异：
 * 1. stream 与非 stream 最终都会返回统一的 LLMResponse。
 * 2. toolChoice 与 prompt tool 最终都会归一成 OpenAI tool_calls 格式。
 * 3. finish_reason 缺失时会在这里补齐，避免上层节点拿到不完整状态。
 */
export const createLLMResponse = async <T extends ChatCompletionCreateParams>(
  args: CreateLLMResponseProps<T>
): Promise<LLMResponse> => {
  const requestId = createLLMRequestId();

  const {
    throwError = true,
    body,
    custonHeaders,
    timeout,
    userKey,
    maxContinuations = 1,
    saveLLMResponseRecord = true,
    teamId
  } = args;
  const { messages, useVision, useAudio, useVideo, extractFiles, tools, toolCallMode } = body;
  const model = body.model;
  const usePromptToolCall = toolCallMode === 'prompt' && !!tools?.length;

  // 先把 messages 中的文件/图片等 FastGPT 扩展结构加载成模型可直接消费的消息，同时记录实际送达的媒体原 URL。
  const attachedMediaUrls = new Map<string, LLMAttachedMediaType>();
  const requestMessages = await loadRequestMessages({
    messages,
    useVision: useVision && model.config.vision,
    useAudio: useAudio && model.config.audio,
    useVideo: useVideo && model.config.video,
    extractFiles,
    fileContext: args.fileContext,
    supportReason: model.config.reasoning,
    attachedMediaUrls
  });
  // prompt 工具协议的每条 assistant 消息含独立的 0:/1: 前缀。
  const rewriteMessages = usePromptToolCall
    ? promptToolCallMessageRewrite(requestMessages, tools)
    : requestMessages;
  const normalizeRequestMessages = (messages: ChatCompletionMessageParam[]) =>
    usePromptToolCall ? messages : mergeAssistantFieldMessages(messages);

  // 统一处理模型别名、默认配置、支持参数裁剪和字段映射。
  const { requestBody, modelData } = await llmCompletionsBodyFormat({
    ...body,
    messages: rewriteMessages
  });
  const calls: ModelCallUsage[] = [];
  // 单次分项完整且与计价量一致时沿用原返回形状。总量冲突、明确零及续写逐次保留。
  const usageCalls = (inputTokens: number, outputTokens: number) => {
    const [call] = calls;
    if (!call) return {};
    if (calls.length > 1) return { calls };
    const meter = resolveCallTokens(call, { inputTokens, outputTokens });
    return meter.inputTokens !== inputTokens ||
      meter.outputTokens !== outputTokens ||
      (meter.totalTokens !== undefined && meter.totalTokens !== inputTokens + outputTokens)
      ? { calls: [meter] }
      : {};
  };
  const accumulator = useLLMResponseAccumulator({ supportReason: model.config.reasoning });
  const initialRequestMessages = normalizeRequestMessages(
    requestBody.messages as ChatCompletionMessageParam[]
  );
  // 附件前置锚点仅发给模型供应商；可复用历史按来源剥离，避免下游关闭音视频时残留孤立标记。
  const historyRequestMessages = stripGeneratedMediaAttachmentAnchors(initialRequestMessages);
  let currentMessages: ChatCompletionMessageParam[] = [...initialRequestMessages];
  let continuationCount = 0;
  let aiRequestMeta: AIApiRequestMeta = {
    usedUserOpenAIKey: false
  };
  let hasSavedLLMRequestRecord = false;
  const isUserAborted = () =>
    isStopRequested({ stopSignal: args.signal, checkIsStopping: args.isAborted });
  const resolveUsedUserOpenAIKey = () => aiRequestMeta.usedUserOpenAIKey || Boolean(userKey?.key);
  // 首轮请求尚未获得上游响应就被用户停止时，不估算 prompt token、不写入请求详情，并保留用户自定义 Key 标记。
  const buildUnstartedAbortedResponse = (): LLMResponse => {
    const { assistantMessage, answerText, reasoningText, isStreamResponse } =
      accumulator.getResponse();
    return {
      requestId,
      isStreamResponse,
      answerText,
      reasoningText,
      finish_reason: 'close',
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        usedUserOpenAIKey: resolveUsedUserOpenAIKey()
      },
      requestMessages: initialRequestMessages,
      ...(attachedMediaUrls.size > 0 ? { attachedMediaUrls } : {}),
      assistantMessage,
      completeMessages: [...historyRequestMessages, assistantMessage]
    };
  };

  const resolveLoopAborted = (): LLMResponse | undefined => {
    if (continuationCount === 0) {
      return buildUnstartedAbortedResponse();
    }
    accumulator.appendResponse({
      answerText: '',
      reasoningText: '',
      finish_reason: 'close'
    });
    return undefined;
  };

  try {
    // 自带“继续”的循环：finish_reason=length 时追加已生成内容后继续请求。
    while (continuationCount < maxContinuations) {
      if (isUserAborted()) {
        const unstarted = resolveLoopAborted();
        if (unstarted) return unstarted;
        break;
      }

      let completionResult: Awaited<ReturnType<typeof createChatCompletion>>;
      try {
        completionResult = await createChatCompletion({
          body: {
            ...requestBody,
            messages: currentMessages as typeof requestBody.messages
          },
          modelData,
          userKey,
          timeout,
          onRequestStart: args.onRequestStart,
          options: {
            headers: {
              Accept: 'application/json, text/plain, */*',
              ...custonHeaders
            },
            signal: args.signal,
            maxRetries: args.maxRetries
          }
        });
      } catch (completionError) {
        if (isUserAborted()) {
          const unstarted = resolveLoopAborted();
          if (unstarted) return unstarted;
          break;
        }
        throw completionError;
      }
      const { response, isStreamResponse: currentIsStreamResponse, requestMeta } = completionResult;
      aiRequestMeta = requestMeta;
      accumulator.setFirstResponseType(currentIsStreamResponse);
      const parsedResponse = await (async () => {
        if (currentIsStreamResponse) {
          let blockedReason = MODERATION_BLOCKED_ERROR_MESSAGE;

          const streamModerationBuffer = await createStreamModerationBuffer({
            context: { teamId, requestId },
            onApprovedText: (text) => args.onStreaming?.({ text }),
            onBlocked: (reason) => {
              blockedReason = reason || MODERATION_BLOCKED_ERROR_MESSAGE;
              response.controller?.abort();
            },
            abortController: response.controller,
            signal: args.signal
          });

          const isOutputModerationEnabled = streamModerationBuffer.enabled;

          const reasoningModerationBuffer =
            isOutputModerationEnabled && args.onReasoning
              ? await createStreamModerationBuffer({
                  context: { teamId, requestId },
                  onApprovedText: (text) => args.onReasoning?.({ text }),
                  onBlocked: (reason) => {
                    blockedReason = reason || MODERATION_BLOCKED_ERROR_MESSAGE;
                    response.controller?.abort();
                  },
                  abortController: response.controller,
                  signal: args.signal
                })
              : undefined;

          const result = await createStreamResponse({
            response,
            requestMeta,
            body,
            isAborted: () =>
              args.isAborted?.() ||
              streamModerationBuffer.blocked ||
              Boolean(reasoningModerationBuffer?.blocked),
            signal: args.signal,
            onStreaming: async ({ text }) => {
              await streamModerationBuffer.push(text);
            },
            onReasoning: reasoningModerationBuffer
              ? async ({ text }) => {
                  await reasoningModerationBuffer.push(text);
                }
              : args.onReasoning,
            onToolCall: isOutputModerationEnabled ? undefined : args.onToolCall,
            onToolParam: isOutputModerationEnabled ? undefined : args.onToolParam
          });

          if (
            !isUserAborted() &&
            !result.error &&
            !streamModerationBuffer.blocked &&
            !reasoningModerationBuffer?.blocked
          ) {
            try {
              await Promise.all([
                streamModerationBuffer.flush(),
                reasoningModerationBuffer?.flush()
              ]);
            } catch (err) {
              result.answerText = '';
              result.reasoningText = '';
              result.error = err;
            }
          }

          if (streamModerationBuffer.blocked || reasoningModerationBuffer?.blocked) {
            result.answerText = '';
            result.reasoningText = '';
            result.toolCalls = [];
            result.error = new UserError(blockedReason);
          } else if (isUserAborted()) {
            // 用户主动停止时直接抛弃正在审核与未送审的尾缓冲，仅保留已审核通过并下发给客户端的正文。
            streamModerationBuffer.discardPending();
            reasoningModerationBuffer?.discardPending();
            if (isOutputModerationEnabled) {
              result.answerText = streamModerationBuffer.approvedText;
              if (reasoningModerationBuffer) {
                result.reasoningText = reasoningModerationBuffer.approvedText;
              }
            }
            result.finish_reason = 'close';
          }

          return Object.assign(result, {
            isOutputModerationEnabled,
            isBlockedByModeration: Boolean(
              streamModerationBuffer.blocked || reasoningModerationBuffer?.blocked
            )
          });
        }

        const completeResult = await createCompleteResponse({
          response,
          body
        });

        // 非流式回复尚未展示给用户即收到停止信号，直接抛弃在审/未审内容。
        const buildAbortedCompleteResult = () => {
          completeResult.answerText = '';
          completeResult.reasoningText = '';
          completeResult.toolCalls = [];
          completeResult.finish_reason = 'close';
          return Object.assign(completeResult, {
            isOutputModerationEnabled: false,
            isBlockedByModeration: false
          });
        };

        let isBlockedByModeration = false;

        if (isUserAborted()) {
          return buildAbortedCompleteResult();
        }

        // 锚点 3：非流式输出检查 - 违规整次拦截并记录错误，但不提前 throw 以便保留已发生的 token 用量
        for (const targetField of ['answerText', 'reasoningText'] as const) {
          if (isBlockedByModeration) break;
          const text = completeResult[targetField];
          if (!text) continue;

          const outputCheck = await checkOutputTextModeration({
            text,
            targetField,
            context: { teamId, requestId },
            signal: args.signal
          });
          if (outputCheck.aborted) {
            return buildAbortedCompleteResult();
          }
          if (!outputCheck.isPass) {
            isBlockedByModeration = true;
            const errMessage = outputCheck.blockErrorMessage || MODERATION_BLOCKED_ERROR_MESSAGE;
            completeResult.answerText = '';
            completeResult.reasoningText = '';
            completeResult.toolCalls = [];
            completeResult.error = new UserError(errMessage);
          } else if (isUserAborted()) {
            return buildAbortedCompleteResult();
          }
        }

        return Object.assign(completeResult, {
          isOutputModerationEnabled: false,
          isBlockedByModeration
        });
      })();

      const rawRoundToolCalls = parsedResponse.toolCalls;
      const roundFinishReason = normalizeCompletionFinishReason({
        rawFinishReason: parsedResponse.finish_reason,
        isStreamResponse: currentIsStreamResponse,
        hasResponse:
          !!parsedResponse.answerText ||
          !!parsedResponse.reasoningText ||
          !!rawRoundToolCalls?.length,
        error: parsedResponse.error
      });

      // 锚点 3：模型生成的工具参数检查 - 已终止/出错响应工具将被整组丢弃，跳过无效外部审核；
      // 其余违规交由 reconcileFinalToolCalls 统一脱敏为 '{}' 并标记为 'moderation'，不中断整个 Loop。
      let toolModerationAborted = false;
      const moderatedToolCallIds = await (async (): Promise<ReadonlySet<string>> => {
        if (
          isUserAborted() ||
          parsedResponse.isBlockedByModeration ||
          isTerminatedFinishReason(roundFinishReason) ||
          !rawRoundToolCalls?.length
        ) {
          return new Set();
        }
        const toolCheck = await checkToolParamsModeration({
          toolCalls: rawRoundToolCalls,
          context: { teamId, requestId },
          signal: args.signal
        });
        if (toolCheck.aborted || isUserAborted()) {
          toolModerationAborted = true;
          return new Set();
        }
        if (toolCheck.isPass) {
          return new Set();
        }
        return new Set(toolCheck.blockedToolCallIds ?? rawRoundToolCalls.map((call) => call.id));
      })();

      // 若工具参数审核期间被用户停止，按终止态收敛并丢弃未审工具调用；已判定的审核阻断优先保留。
      const effectiveRoundFinishReason =
        !parsedResponse.isBlockedByModeration && (toolModerationAborted || isUserAborted())
          ? 'close'
          : roundFinishReason;

      // 每轮底层响应即按本轮 finish_reason 立即收敛工具：
      // 1) 避免 maxContinuations>1 的 length 续写把半截 arguments 带入下一轮请求触发 400；
      // 2) 防止中间 length 调用在后续正常结束时被误判为可执行工具。
      const { toolCalls: reconciledRoundToolCalls, blockedToolCalls: roundBlockedToolCalls } =
        reconcileFinalToolCalls({
          toolCalls: rawRoundToolCalls,
          finishReason: effectiveRoundFinishReason,
          moderatedToolCallIds
        });

      // 审核与收敛完成后派发非流式/审核缓冲流的工具回调（已被审核拦截或用户停止的调用不对外派发）。
      if (!parsedResponse.isBlockedByModeration && !toolModerationAborted && !isUserAborted()) {
        if (!currentIsStreamResponse) {
          if (parsedResponse.reasoningText) {
            args.onReasoning?.({ text: parsedResponse.reasoningText });
          }
          if (parsedResponse.answerText) {
            args.onStreaming?.({ text: parsedResponse.answerText });
          }
        }
        if (!currentIsStreamResponse || parsedResponse.isOutputModerationEnabled) {
          reconciledRoundToolCalls?.forEach((call) => {
            if (!moderatedToolCallIds.has(call.id)) {
              args.onToolCall?.({ call });
            }
          });
        }
      }

      // 以请求结束为边界，流式分片不单独记账。
      const round = parsedResponse.usage;
      calls.push(
        round
          ? {
              inputTokens: round.prompt_tokens,
              outputTokens: round.completion_tokens,
              totalTokens: round.total_tokens,
              ...normalizeLLMCacheUsage(round)
            }
          : {}
      );
      accumulator.appendResponse({
        ...parsedResponse,
        finish_reason: effectiveRoundFinishReason,
        toolCalls: reconciledRoundToolCalls,
        rawToolCalls: rawRoundToolCalls,
        errorRecordToolCalls: redactToolCalls(rawRoundToolCalls, moderatedToolCallIds),
        blockedToolCalls: roundBlockedToolCalls
      });

      if (!isUserAborted() && accumulator.shouldContinue()) {
        // 继续输出时，用原始 requestBody.messages 做基础，避免把 rewrite 前 messages 混回上下文。
        currentMessages = normalizeRequestMessages(
          accumulator.buildContinuationMessages({
            baseMessages: requestBody.messages as ChatCompletionMessageParam[]
          })
        );

        logger.debug(`Continue LLM response due to length limit`, {
          continuationCount,
          completionTokens: parsedResponse.usage?.completion_tokens
        });
        continuationCount++;
      } else {
        break;
      }
    }

    const {
      answerText,
      reasoningText,
      toolCalls: accumulatedToolCalls,
      rawToolCalls,
      errorRecordToolCalls,
      blockedToolCalls: accumulatedBlockedToolCalls,
      rawAssistantMessage,
      finish_reason: rawFinishReason,
      usage,
      error: rawResponseError,
      isStreamResponse
    } = accumulator.getResponse();
    let error =
      rawResponseError && !resolveUsedUserOpenAIKey() && !isUserAborted()
        ? (normalizeLLMUpstreamError({
            error: rawResponseError,
            model: modelData.model,
            requestId
          }) ?? rawResponseError)
        : rawResponseError;
    // 底层供应商有时会漏 finish_reason。stream 有内容但没结束标记时记录 abnormal_close，非 stream 补 stop。
    const finish_reason = normalizeCompletionFinishReason({
      rawFinishReason,
      isStreamResponse,
      hasResponse: !!answerText || !!reasoningText || !!rawToolCalls?.length,
      error
    });
    // 若多轮续写最终以 close / error / content_filter 收尾，整组清空工具，避免残余中间轮调用流出。
    const { toolCalls, blockedToolCalls } = (() => {
      if (!isTerminatedFinishReason(finish_reason)) {
        return {
          toolCalls: accumulatedToolCalls,
          blockedToolCalls: accumulatedBlockedToolCalls
        };
      }
      return {
        toolCalls: accumulatedToolCalls !== undefined ? [] : undefined,
        blockedToolCalls: {}
      };
    })();
    const assistantMessage = accumulator.buildAssistantMessage(toolCalls);

    // requestBody 运行时是经 LLMRequestBodyType narrow 进来的 FastGPT 数据，
    // 但类型层 InferCompletionsBody 落到了 SDK 形态（messages/tools 是 v6 后的 union）
    const inputTokens =
      usage?.prompt_tokens ||
      (await countGptMessagesTokens({
        source: 'llm_usage_fallback',
        messages: requestBody.messages as ChatCompletionMessageParam[],
        tools: requestBody.tools as ChatCompletionTool[] | undefined
      }));
    // 上游省略 usage 时按模型真实生成的原始输出估算 outputTokens，避免清洗/丢弃工具参数后低估计费。
    const outputTokens =
      usage?.completion_tokens ||
      (await countGptMessagesTokens({
        source: 'llm_usage_fallback',
        messages: [rawAssistantMessage]
      }));

    if (calls.length > 1) {
      // 现有模型层仅对整个响应兜底。无分项时只在最后一轮记录该方向的返回值。
      const last = calls[calls.length - 1]!;
      if (!calls.some((row) => row.inputTokens !== undefined || row.totalTokens !== undefined))
        last.inputTokens = inputTokens;
      if (!calls.some((row) => row.outputTokens !== undefined || row.totalTokens !== undefined))
        last.outputTokens = outputTokens;
    }

    /**
     * 空响应不一定是请求异常，可能是模型返回 stop 但没有内容。
     * 用户自定义 key 场景需要给出更明确的排查信息，系统 key 场景保持 i18n 文案。
     */
    const getEmptyResponseTip = () => {
      const requestSnapshot = sanitizeLLMRequestRecordPayload(requestBody);
      if (aiRequestMeta.usedUserOpenAIKey) {
        logger.warn(`User LLM response empty`, {
          baseUrl: aiRequestMeta.baseUrl,
          requestBody: requestSnapshot,
          finish_reason
        });
        // 详细请求写入清洗后的日志，用户提示保持固定文案。
        return `您的 OpenAI key 没有响应`;
      } else {
        logger.error(`LLM response empty`, {
          data: requestSnapshot,
          finish_reason
        });
      }

      return i18nT('chat:LLM_model_response_empty');
    };
    // 空工具和空响应均依据多轮累计结果，避免忽略此前已生成的内容。
    const isEmptyToolCallsFinish = !error && rawFinishReason === 'tool_calls' && !toolCalls?.length;
    const isNotResponse =
      !answerText &&
      !reasoningText &&
      !rawToolCalls?.length &&
      !error &&
      (finish_reason === 'stop' || !finish_reason);
    const responseEmptyTip = isNotResponse ? getEmptyResponseTip() : undefined;

    if (saveLLMResponseRecord && teamId) {
      // 先保存模型结果，再生成系统兜底错误，避免覆盖 Mongo 原始输出与结束原因。
      // error 场景保留逐轮绑定审核脱敏后的排障 toolCalls，其余场景写入收敛后的结果。
      persistLLMResponseRecord({
        teamId,
        requestId,
        requestBody: requestBody as ChatCompletionCreateParams,
        answerText,
        reasoningText,
        toolCalls: finish_reason === 'error' ? errorRecordToolCalls : toolCalls,
        finishReason: finish_reason,
        usage,
        inputTokens,
        outputTokens,
        error: error ?? responseEmptyTip
      });
      hasSavedLLMRequestRecord = true;
    }

    if (isEmptyToolCallsFinish) {
      // 接口错误优先；累计没有有效工具时补充错误，保留模型结束原因。
      error = new Error('LLM tool call error: no valid tool calls matched the requested tools.');
      logger.error('LLM tool calls missing', {
        requestBody: sanitizeLLMRequestRecordPayload(requestBody),
        message: error.message
      });
    }

    if (error && throwError) {
      throw error;
    }

    return {
      error,
      isStreamResponse,
      responseEmptyTip,
      answerText,
      reasoningText,
      toolCalls,
      ...(Object.keys(blockedToolCalls).length > 0 ? { blockedToolCalls } : {}),
      finish_reason,
      usage: {
        ...usageCalls(inputTokens, outputTokens),
        inputTokens,
        outputTokens,
        cacheReadTokens: usage.cache_read_tokens,
        cacheCreationTokens: usage.cache_write_tokens,
        usedUserOpenAIKey: resolveUsedUserOpenAIKey()
      },
      rawUsage: usage,
      requestId,

      requestMessages: initialRequestMessages,
      ...(attachedMediaUrls.size > 0 ? { attachedMediaUrls } : {}),
      assistantMessage,
      completeMessages: [...historyRequestMessages, assistantMessage]
    };
  } catch (error) {
    if (
      isUserAborted() &&
      !hasSavedLLMRequestRecord &&
      !isModerationBlockErrorMessage(getErrText(error, ''))
    ) {
      const { assistantMessage, answerText, reasoningText, toolCalls, isStreamResponse, usage } =
        accumulator.getResponse();
      const hasUsage = Boolean(
        usage.prompt_tokens || usage.completion_tokens || usage.total_tokens
      );
      if (
        continuationCount === 0 &&
        !answerText &&
        !reasoningText &&
        !toolCalls?.length &&
        !hasUsage
      ) {
        return buildUnstartedAbortedResponse();
      }
      return {
        requestId,
        isStreamResponse,
        answerText,
        reasoningText,
        ...(toolCalls?.length ? { toolCalls } : {}),
        finish_reason: 'close',
        usage: {
          ...usageCalls(usage.prompt_tokens, usage.completion_tokens),
          inputTokens: usage.prompt_tokens,
          outputTokens: usage.completion_tokens,
          cacheReadTokens: usage.cache_read_tokens,
          cacheCreationTokens: usage.cache_write_tokens,
          usedUserOpenAIKey: resolveUsedUserOpenAIKey()
        },
        rawUsage: hasUsage ? usage : undefined,
        requestMessages: initialRequestMessages,
        assistantMessage,
        completeMessages: [...historyRequestMessages, assistantMessage]
      };
    }
    // createChatCompletion 抛错或解析阶段抛错都会落到这里，保证 requestId 对应的错误详情被保存。
    // 如果已拿到模型响应并保存过包含 error 的详情，throwError 再抛出时不重复写同一个 requestId。
    if (saveLLMResponseRecord && teamId && !hasSavedLLMRequestRecord) {
      persistLLMErrorRecord({
        teamId,
        requestId,
        requestBody: requestBody as ChatCompletionCreateParams,
        error
      });
    }

    if (throwError) {
      throw error;
    }

    return {
      error,
      requestId,
      isStreamResponse: false,
      answerText: '',
      reasoningText: '',
      finish_reason: 'error',
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        usedUserOpenAIKey: false
      },
      requestMessages: initialRequestMessages,
      completeMessages: [...historyRequestMessages]
    };
  }
};
