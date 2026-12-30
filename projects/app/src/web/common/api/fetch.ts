import {
  SseResponseEventEnum,
  StreamResumeCompletedEvent,
  StreamResumePhaseEnum,
  StreamResumePhaseEvent,
  StreamResumeUnavailableEvent,
  StreamResumeUnavailableReasonEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import { SUB_AGENT_INNER_SSE_EVENT_SET } from '@fastgpt/global/core/workflow/runtime/sse';
import {
  STREAM_RESET_REQUEST_HEADER,
  STREAM_RESET_REQUEST_HEADER_ENABLED,
  STREAM_RESUME_REQUEST_HEADER,
  STREAM_RESUME_REQUEST_HEADER_ENABLED
} from '@fastgpt/global/core/chat/constants';
import { getErrResponse, getErrText } from '@fastgpt/global/common/error/utils';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import {
  ChatGeneratingConflictDataSchema,
  type ChatGeneratingConflictData
} from '@fastgpt/global/core/chat/error';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import type {
  generatingMessageProps,
  StartChatFnProps
} from '@/components/core/chat/ChatContainer/type';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  normalizeChatHistoryItemRes,
  normalizeChatRecordFileTypes,
  toChatAuthQueryTarget,
  type ChatAuthTargetInput
} from '@/web/core/chat/utils';
import {
  EventStreamContentType,
  fetchEventSource,
  type FetchEventSourceInit
} from '@fortaine/fetch-event-source';
import { formatTime2YMDHMW } from '@fastgpt/global/common/string/time';
import { getWebReqUrl } from '@fastgpt/web/common/system/utils';
import type { OnOptimizePromptProps } from '@/components/common/PromptEditor/OptimizerPopover';
import type { OnOptimizeCodeProps } from '@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/NodeCode/Copilot';
import { AuxiliaryGenerationEventEnum } from '@fastgpt/global/core/ai/auxiliaryGeneration/constants';
import {
  StreamNoNeedToBeResumeSchema,
  type StreamNoNeedToBeResumeType
} from '@fastgpt/global/openapi/core/ai/api';
import { z } from 'zod';
import { fallbackEnum } from '@fastgpt/global/common/zod/enum';
import {
  FASTGPT_WEB_REQUEST_HEADER,
  FASTGPT_WEB_REQUEST_VALUE
} from '@fastgpt/global/common/system/constants';
import { getLanguageRequestHeaders } from '@fastgpt/web/i18n/utils';
import { fetchWithSession } from '@fastgpt/web/common/auth/session';

type StreamFetchProps = {
  url?: string;
  data: Record<string, any>;
  onMessage: StartChatFnProps['generatingMessage'];
  abortCtrl: AbortController;
};
export type StreamResponseType = {
  responseText: string;
  title?: string;
};
export type StreamFetchErrorType = {
  message: string;
  responseText: string;
  statusText?: string;
  code?: number;
  data?: ChatGeneratingConflictData;
  /** 为 true 时表示连接/网关/意外 EOF 传输层中断（非确定性业务错误），可由前端自动退避切 `/resume` 接管。 */
  isTransportError?: boolean;
  /** 为 true 时表示服务端已返回 HTTP 200 SSE 响应头（轮次已建立），断连后可安全重连 `/resume`。 */
  streamOpened?: boolean;
};
export type ResumeStreamResponseType = StreamResponseType & {
  completedChat?: StreamNoNeedToBeResumeType;
  resumeUnavailable?: ResumeUnavailableType;
};
export type ResumeStreamErrorType = {
  message: string;
  responseText: string;
  isStreamError?: boolean;
  isTransportError?: boolean;
  streamOpened?: boolean;
};

/** 判断 HTTP 状态码是否属于服务重启/网关抖动类可重试传输异常。 */
export const isTransientSseHttpStatus = (status: number): boolean =>
  status === 0 || status === 502 || status === 503 || status === 504;

/** 将任意流错误稳定收敛为字符串，避免畸形响应让错误处理本身再次抛错。 */
const getSafeStreamErrorText = (error: unknown, fallbackMessage: string) => {
  try {
    const message = getErrText(error, fallbackMessage);
    return typeof message === 'string' ? message : fallbackMessage;
  } catch {
    return fallbackMessage;
  }
};

/** 保留流请求错误的业务标识，供调用方区分可恢复冲突、传输中断与普通生成错误。 */
export const createStreamFetchError = ({
  error,
  fallbackMessage,
  responseText,
  isTransportError,
  streamOpened
}: {
  error: unknown;
  fallbackMessage: string;
  responseText: string;
  isTransportError?: boolean;
  streamOpened?: boolean;
}): StreamFetchErrorType => {
  const errorResponse = getErrResponse(error);
  const conflictData = ChatGeneratingConflictDataSchema.safeParse(errorResponse?.data);

  return {
    message: getSafeStreamErrorText(error, fallbackMessage),
    responseText,
    ...(typeof errorResponse?.statusText === 'string'
      ? { statusText: errorResponse.statusText }
      : {}),
    ...(typeof errorResponse?.code === 'number' ? { code: errorResponse.code } : {}),
    ...(errorResponse?.statusText === ChatErrEnum.chatIsGenerating && conflictData.success
      ? { data: conflictData.data }
      : {}),
    ...(isTransportError ? { isTransportError: true } : {}),
    ...(streamOpened ? { streamOpened: true } : {})
  };
};

const ResumeUnavailableSchema = z.object({
  reason: fallbackEnum(
    StreamResumeUnavailableReasonEnum,
    StreamResumeUnavailableReasonEnum.mirrorUnavailable
  )
});

export type ResumeUnavailableType = {
  reason: `${StreamResumeUnavailableReasonEnum}`;
};

/** 只有进入 live 阶段才说明历史追赶完成且服务端流已成功接管；同一连接只通知一次。 */
export const createResumeReadyNotifier = (onResumeReady?: () => void) => {
  let notified = false;

  return (phase: string) => {
    if (notified || phase !== StreamResumePhaseEnum.live) return;

    notified = true;
    onResumeReady?.();
  };
};

const STREAM_RESUME_HEADER_URLS = new Set([
  '/api/v2/chat/completions',
  '/api/proApi/core/chat/chatHome',
  '/api/core/chat/chatTest',
  '/api/proApi/core/chat/chatAgentHelper/completions',
  '/api/proApi/core/workflow/builder/chat',
  '/api/core/ai/skill/debugChat',
  '/api/proApi/core/ai/skill/debugChat'
]);

const STREAM_RESET_HEADER_URLS = new Set([
  '/api/v2/chat/completions',
  '/api/proApi/core/chat/chatHome',
  '/api/core/chat/chatTest',
  '/api/core/ai/skill/debugChat',
  '/api/proApi/core/ai/skill/debugChat'
]);

export const shouldSendStreamResumeHeader = (url: string) => STREAM_RESUME_HEADER_URLS.has(url);

/** 仅向支持静默清泡的 ChatBox 入口声明 `streamReset` 能力头，第三方 `/v1` OpenAI 客户端永不开启。 */
export const shouldSendStreamResetHeader = (url: string) => STREAM_RESET_HEADER_URLS.has(url);

type CommonResponseType = {
  responseValueId?: string;
};
type AnswerQueueItem = CommonResponseType & {
  event: SseResponseEventEnum.fastAnswer | SseResponseEventEnum.answer;
  text?: string;
  reasoningText?: string;
};

const STREAM_TYPING_QUEUE_COUNT_WHILE_STREAMING = 1;

/**
 * 控制客户端流式文本的打字机消费速度。
 *
 * 流仍在持续返回时保持稳定慢吐，避免模型输出快或网络批量到达时一次性渲染太多字符；
 * 服务端已 close 后一次性清空队列，使最后一批内容在同一次 UI 提交中完整显示。
 */
export const getStreamTypingQueueConsumeCount = ({
  queueLength,
  finished
}: {
  queueLength: number;
  finished: boolean;
}) => {
  if (queueLength <= 0) return 0;

  return finished ? queueLength : Math.min(queueLength, STREAM_TYPING_QUEUE_COUNT_WHILE_STREAMING);
};

/** 收到回答文本时，只消费队首积压的 reasoning，保留回答文本原有的打字节奏。 */
export const getStreamReasoningQueueConsumeCount = (queue: AnswerQueueItem[]) => {
  let reasoningCount = 0;
  while (reasoningCount < queue.length && queue[reasoningCount].reasoningText) {
    reasoningCount += 1;
  }
  return reasoningCount;
};

const extractAnswerDelta = (payload: any) => ({
  reasoningText: payload?.choices?.[0]?.delta?.reasoning_content || '',
  text: payload?.choices?.[0]?.delta?.content || ''
});

type HandleEventSourceDataParams = {
  event: string;
  data: string;
  onmessage: StartChatFnProps['generatingMessage'];
  enqueue: (data: AnswerQueueItem) => void;
  onerror: (err: unknown) => void;
  splitAnswerTextByCharacter?: boolean;
};
/** 解析单条 SSE 数据；只有回答文本进入打字队列，其他事件立即派发。 */
export function handleEventSourceData(params: HandleEventSourceDataParams) {
  const { event, data, onmessage, enqueue, onerror, splitAnswerTextByCharacter = true } = params;

  if (data === '[DONE]') {
    return;
  }

  try {
    const parsed: any = JSON.parse(data);
    if (typeof parsed !== 'object') throw new Error('Invalid JSON');

    const { responseValueId, ...obj } = parsed;

    switch (event) {
      case SseResponseEventEnum.toolCall:
      case SseResponseEventEnum.toolParams:
      case SseResponseEventEnum.toolResponse:
      case SseResponseEventEnum.interactive:
      case SseResponseEventEnum.plan:
      case SseResponseEventEnum.skillCall: {
        onmessage({ responseValueId, event, ...obj });
        break;
      }

      case SseResponseEventEnum.workflowBuilderVersion: {
        onmessage({ responseValueId, event, workflowBuilderVersion: obj.version });
        break;
      }

      case SseResponseEventEnum.answer: {
        const { reasoningText, text: content } = extractAnswerDelta(obj);
        if (reasoningText) {
          enqueue({ responseValueId, event, reasoningText });
        }

        if (splitAnswerTextByCharacter) {
          for (const item of content) {
            enqueue({ responseValueId, event, text: item });
          }
        } else {
          enqueue({ responseValueId, event, text: content });
        }

        break;
      }

      case SseResponseEventEnum.fastAnswer: {
        const { reasoningText, text } = extractAnswerDelta(obj);
        if (reasoningText) {
          enqueue({ responseValueId, event, reasoningText });
        }

        enqueue({ responseValueId, event, text });

        break;
      }

      case SseResponseEventEnum.flowNodeResponse: {
        onmessage({
          event,
          nodeResponse: isPlainRecord(obj) ? normalizeChatHistoryItemRes(obj) : obj
        });
        break;
      }

      case SseResponseEventEnum.updateVariables: {
        onmessage({ event, variables: obj });
        break;
      }

      case AuxiliaryGenerationEventEnum.chatAgentConfig: {
        const { chatAgentBuilderVersion, ...formData } = obj;
        onmessage({ event, formData, chatAgentBuilderVersion });
        break;
      }

      case AuxiliaryGenerationEventEnum.status: {
        onmessage({ event, ...obj });
        break;
      }

      case SseResponseEventEnum.sandboxStatus: {
        onmessage({ event, sandboxStatus: obj });
        break;
      }

      case SseResponseEventEnum.error: {
        onerror(obj);
        break;
      }

      case SseResponseEventEnum.workflowDuration: {
        onmessage({ event, ...obj });
        break;
      }

      case SseResponseEventEnum.flowNodeStatus: {
        onmessage({ event, ...obj });
        break;
      }

      case SseResponseEventEnum.chatTitle: {
        onmessage({ event, title: obj.title });
        break;
      }

      case SseResponseEventEnum.streamReset: {
        if (typeof obj.epoch === 'number' && Number.isSafeInteger(obj.epoch) && obj.epoch >= 1) {
          onmessage({
            event,
            epoch: obj.epoch,
            ...(obj.reason === 'shutdown' || obj.reason === 'stall' ? { reason: obj.reason } : {})
          });
        }
        break;
      }

      case SseResponseEventEnum.subAgentEvent: {
        const innerEvent = obj.event;
        const toolCallPath = Array.isArray(obj.toolCallPath)
          ? obj.toolCallPath.filter((id: unknown): id is string => typeof id === 'string' && !!id)
          : [];
        const innerData = obj.data;
        if (
          toolCallPath.length === 0 ||
          !SUB_AGENT_INNER_SSE_EVENT_SET.has(innerEvent) ||
          !innerData ||
          typeof innerData !== 'object' ||
          Array.isArray(innerData)
        ) {
          break;
        }
        const emitSubAgent = (message: generatingMessageProps) =>
          onmessage({ event, subAgent: { toolCallPath, message } });

        if (
          innerEvent === SseResponseEventEnum.answer ||
          innerEvent === SseResponseEventEnum.fastAnswer
        ) {
          const { reasoningText, text } = extractAnswerDelta(innerData);
          if (reasoningText) {
            emitSubAgent({ responseValueId, event: innerEvent, reasoningText });
          }
          if (text) {
            emitSubAgent({ responseValueId, event: innerEvent, text });
          }
          break;
        }

        emitSubAgent({ responseValueId, event: innerEvent, ...innerData });
        break;
      }

      default: {
        throw new Error(`Unsupported event: ${event}`);
      }
    }
  } catch {
    // NOOP
  }
}

/** FetchEventSourceInit 将 headers 收窄为 Record；RequestInit 为 HeadersInit，需先归一化 */
function headersInitToRecord(headers: HeadersInit | undefined): Record<string, string> | undefined {
  if (headers === undefined) return undefined;
  if (headers instanceof Headers) {
    const out: Record<string, string> = {};
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    return Object.fromEntries(headers);
  }
  return headers;
}

type StreamResetMessage = Extract<
  generatingMessageProps,
  { event: SseResponseEventEnum.streamReset }
>;

/**
 * 创建单连接内 `streamReset` 单调 epoch 去重处理器：
 * 仅在收到更高代次（或未携带数字 epoch）时先清空残留队列与文本再通知上层，
 * 同代重复或乱序旧代重置直接忽略，避免误清当前未展示字符。
 */
const createStreamResetHandler = ({
  onReset,
  onmessage
}: {
  onReset: () => void;
  onmessage: StartChatFnProps['generatingMessage'];
}) => {
  let lastAppliedStreamResetEpoch = 0;

  return (message: StreamResetMessage) => {
    if (typeof message.epoch === 'number') {
      if (message.epoch <= lastAppliedStreamResetEpoch) {
        return;
      }
      lastAppliedStreamResetEpoch = message.epoch;
    }
    onReset();
    onmessage(message);
  };
};

/**
 * 校验 SSE `onopen` 响应状态与 `content-type`，区分瞬时网关故障与确定性业务错误；
 * 判定失败并结算后立即抛出以终止 `@fortaine/fetch-event-source` 内置重试循环。
 * 返回 `true` 表示 SSE 流已建连，返回 `false` 表示需交由 `onmessage` 读取内联 `event: error`。
 */
const validateSseOpenResponse = async ({
  res,
  textErrorFallback,
  isSettled,
  onfailed
}: {
  res: Response;
  textErrorFallback: string;
  isSettled: () => boolean;
  onfailed: (err?: unknown, options?: { isTransportError?: boolean }) => void;
}): Promise<boolean> => {
  const contentType = res.headers.get('content-type');

  if (isTransientSseHttpStatus(res.status)) {
    onfailed(new Error(`HTTP ${res.status}`), { isTransportError: true });
    throw new Error(`HTTP ${res.status}`);
  }

  if (contentType?.startsWith('text/plain')) {
    const textErr = await res.clone().text();
    onfailed(textErr, { isTransportError: false });
    throw new Error(textErr || textErrorFallback);
  }

  if (!res.ok || !contentType?.startsWith(EventStreamContentType) || res.status !== 200) {
    try {
      const jsonErr = await res.clone().json();
      onfailed(jsonErr, { isTransportError: false });
    } catch {
      const errorText = await res.clone().text();
      if (!errorText.startsWith('event: error')) {
        onfailed(undefined, { isTransportError: false });
      }
    }
    if (isSettled()) {
      throw new Error(`HTTP ${res.status}`);
    }
    return false;
  }

  return true;
};

type RunSseStreamParams<TResult> = {
  input: string | Request;
  fetchOptions: Omit<
    FetchEventSourceInit,
    'fetch' | 'signal' | 'onopen' | 'onmessage' | 'onclose' | 'onerror' | 'openWhenHidden'
  >;
  abortController: AbortController;
  onmessage: StartChatFnProps['generatingMessage'];
  textErrorFallback: string;
  disconnectMessage: string;
  /** 中止时是否丢弃未展示打字队列（resume 连接直接丢弃，普通对话刷完队列）。 */
  discardQueueOnAbort?: boolean;
  /** 返回 true 时跳过打字队列直接派发回答（resume catchup 阶段）。 */
  bypassTypingQueue?: () => boolean;
  /** 控制回答文本是否按字符拆入打字队列（默认 true）。 */
  splitAnswerTextByCharacter?: () => boolean;
  /** 处理协议专有事件（如 resume 阶段/完成/不可用事件），返回 true 表示已消费。 */
  handleCustomEvent?: (params: {
    event: string;
    data: string;
    markTerminal: () => void;
    setStreamError: (err: unknown) => void;
  }) => boolean;
  buildResult: (params: { responseText: string; title?: string }) => TResult;
  buildError: (params: {
    error?: unknown;
    streamError: unknown;
    responseText: string;
    isTransportError?: boolean;
    streamOpened: boolean;
  }) => unknown;
};

/**
 * 统一驱动 POST 主流（`$ssefetch`）与 GET 续流（`$resumefetch`）的 SSE 生命周期：
 * 共享打字队列、控制事件屏障、`streamReset` 单调去重、`onopen` 错误分类、意外 EOF 判定与禁止内置重试。
 */
function runSseStream<TResult>({
  input,
  fetchOptions,
  abortController,
  onmessage,
  textErrorFallback,
  disconnectMessage,
  discardQueueOnAbort = false,
  bypassTypingQueue,
  splitAnswerTextByCharacter,
  handleCustomEvent,
  buildResult,
  buildError
}: RunSseStreamParams<TResult>) {
  const signal = abortController.signal;

  return new Promise<TResult>(async (resolve, reject) => {
    // 使用独立超时控制器，避免 60s 建连超时污染调用方 abortController.signal 导致被误判为用户主动停止。
    const timeoutController = new AbortController();
    const requestSignal = AbortSignal.any([signal, timeoutController.signal]);
    const isConnectTimedOut = () => timeoutController.signal.aborted && !signal.aborted;
    const timer = setTimeout(() => {
      timeoutController.abort('Timeout');
    }, 60000);

    let responseText = '';
    let title: string | undefined;
    let responseQueue: AnswerQueueItem[] = [];
    let streamError: unknown;
    let finished = false;
    let settled = false;
    let streamOpened = false;
    let receivedTerminalFrame = false;

    const applyAnswerItem = (item: AnswerQueueItem) => {
      onmessage(item);
      if (item.text) responseText += item.text;
    };
    const flushAnswerQueue = () => {
      responseQueue.forEach(applyAnswerItem);
      responseQueue = [];
    };
    const flushReasoningQueue = () => {
      const reasoningCount = getStreamReasoningQueueConsumeCount(responseQueue);
      if (reasoningCount === 0) return;

      responseQueue.slice(0, reasoningCount).forEach(applyAnswerItem);
      responseQueue = responseQueue.slice(reasoningCount);
    };
    const handleStreamReset = createStreamResetHandler({
      onReset: () => {
        responseQueue = [];
        responseText = '';
      },
      onmessage
    });
    const dispatchNonAnswerMessage: StartChatFnProps['generatingMessage'] = (message) => {
      if (message.event === SseResponseEventEnum.streamReset) {
        handleStreamReset(message);
        return;
      }
      // 控制事件是顺序屏障：先补齐此前收到的文本，再立即更新工具或状态；子 Agent 事件旁路根打字队列。
      if (message.event !== SseResponseEventEnum.subAgentEvent) {
        flushAnswerQueue();
      }
      onmessage(message);
    };

    const onfailed = (err?: unknown, options?: { isTransportError?: boolean }) => {
      if (settled) return;
      clearTimeout(timer);
      // 意外传输断连且非用户中止时先刷完本地打字队列，确保未由自动重连接管时已收字符不丢失。
      if (options?.isTransportError && !signal.aborted) {
        flushAnswerQueue();
      }
      settled = true;
      finished = true;
      reject(
        buildError({
          error: err,
          streamError,
          responseText,
          isTransportError: options?.isTransportError,
          streamOpened
        })
      );
    };

    const failConnectTimeout = () => {
      onfailed(new Error(i18nT('common:api_error.network_error')), { isTransportError: true });
    };

    const onfinish = () => {
      if (settled) return;
      clearTimeout(timer);
      if (streamError !== undefined) {
        return onfailed(streamError, { isTransportError: false });
      }
      settled = true;
      return resolve(buildResult({ responseText, title }));
    };

    const onAbort = () => {
      if (settled) return;
      finished = true;
      if (discardQueueOnAbort) {
        responseQueue = [];
      } else {
        flushAnswerQueue();
      }
      return onfinish();
    };

    function animateResponseLoop() {
      if (settled) return;
      if (signal.aborted) {
        return onAbort();
      }

      if (responseQueue.length > 0) {
        const fetchCount = getStreamTypingQueueConsumeCount({
          queueLength: responseQueue.length,
          finished
        });
        for (let i = 0; i < fetchCount; i++) {
          applyAnswerItem(responseQueue[i]);
        }
        responseQueue = responseQueue.slice(fetchCount);
      }

      if (finished && responseQueue.length === 0) {
        return onfinish();
      }

      requestAnimationFrame(animateResponseLoop);
    }

    animateResponseLoop();
    if (settled) return;

    const enqueue = (data: AnswerQueueItem) => {
      if (discardQueueOnAbort && signal.aborted) return;

      if (bypassTypingQueue?.()) {
        applyAnswerItem(data);
        return;
      }

      // 一旦收到回答文本，先补齐此前积压的 reasoning，避免回答一直等思考动画。
      if (data.text) {
        flushReasoningQueue();
      }
      responseQueue.push(data);

      if (document.hidden) {
        animateResponseLoop();
      }
    };

    try {
      await fetchEventSource(input, {
        fetch: fetchWithSession,
        ...fetchOptions,
        signal: requestSignal,
        async onopen(res) {
          clearTimeout(timer);
          streamOpened = await validateSseOpenResponse({
            res,
            textErrorFallback,
            isSettled: () => settled,
            onfailed
          });
        },
        onmessage: ({ event, data }) => {
          if (discardQueueOnAbort && signal.aborted) return;

          if (
            handleCustomEvent?.({
              event,
              data,
              markTerminal: () => {
                receivedTerminalFrame = true;
              },
              setStreamError: (err) => {
                streamError = err;
              }
            })
          ) {
            return;
          }

          if (data === '[DONE]') {
            receivedTerminalFrame = true;
            return;
          }
          if (event === SseResponseEventEnum.chatTitle) {
            try {
              title = JSON.parse(data)?.title;
            } catch {}
          }
          handleEventSourceData({
            event,
            data,
            onmessage: dispatchNonAnswerMessage,
            enqueue,
            onerror: (err) => {
              receivedTerminalFrame = true;
              streamError = err;
            },
            splitAnswerTextByCharacter: splitAnswerTextByCharacter?.() ?? true
          });
        },
        onclose() {
          clearTimeout(timer);
          if (isConnectTimedOut()) {
            failConnectTimeout();
            return;
          }
          if (!signal.aborted && !receivedTerminalFrame && streamError === undefined) {
            // 服务端未发终止帧或业务 `event: error` 即关闭连接（如 API Pod 重启/网关断开）：视为传输层中断而非正常完成。
            onfailed(new Error(disconnectMessage), { isTransportError: true });
            return;
          }
          finished = true;
        },
        onerror(err) {
          clearTimeout(timer);
          if (isConnectTimedOut()) {
            failConnectTimeout();
          } else if (!signal.aborted && !finished && !settled) {
            onfailed(err, { isTransportError: true });
          }
          // 必须抛出终止 @fortaine/fetch-event-source 内置 1s 默认重试；重连节奏由 useChatResume 退避控制器统一管理。
          throw err instanceof Error
            ? err
            : new Error(getSafeStreamErrorText(err, i18nT('common:response_processing_error')));
        },
        openWhenHidden: true
      });

      clearTimeout(timer);
      if (isConnectTimedOut()) {
        failConnectTimeout();
        return;
      }
      if (signal.aborted) {
        return onAbort();
      }
    } catch (err: unknown) {
      clearTimeout(timer);

      if (isConnectTimedOut()) {
        failConnectTimeout();
        return;
      }

      if (signal.aborted) {
        return onAbort();
      }

      onfailed(err, { isTransportError: true });
    }
  });
}

type SSEFetchParams = {
  url: string;
  requestInit: RequestInit;
  onmessage: StartChatFnProps['generatingMessage'];
  abortController: AbortController;
};
function $ssefetch({ url, requestInit, onmessage, abortController }: SSEFetchParams) {
  const { headers: initHeaders, ...restRequestInit } = requestInit;

  return runSseStream<StreamResponseType>({
    input: getWebReqUrl(url),
    fetchOptions: {
      ...restRequestInit,
      headers: {
        ...getLanguageRequestHeaders(),
        ...headersInitToRecord(initHeaders)
      }
    },
    abortController,
    onmessage,
    textErrorFallback: i18nT('common:response_processing_error'),
    disconnectMessage: i18nT('common:api_error.network_error'),
    buildResult: ({ responseText, title }) => ({ responseText, title }),
    buildError: ({ error, responseText, isTransportError, streamOpened }) =>
      createStreamFetchError({
        error,
        fallbackMessage: i18nT('common:response_processing_error'),
        responseText,
        isTransportError,
        streamOpened
      })
  });
}

type ResumeSSEFetchParams = {
  url: string;
  onmessage: StartChatFnProps['generatingMessage'];
  onResumeUnavailable?: (data: ResumeUnavailableType) => void;
  onResumeReady?: () => void;
  controller: AbortController;
};
function $resumefetch({
  url,
  onmessage,
  onResumeUnavailable,
  onResumeReady,
  controller
}: ResumeSSEFetchParams) {
  let resumePhase: StreamResumePhaseEnum = StreamResumePhaseEnum.catchup;
  let completedChat: StreamNoNeedToBeResumeType | undefined;
  let resumeUnavailable: ResumeUnavailableType | undefined;
  const notifyResumeReady = createResumeReadyNotifier(onResumeReady);

  return runSseStream<ResumeStreamResponseType>({
    input: new Request(getWebReqUrl(url)),
    fetchOptions: {
      headers: {
        ...getLanguageRequestHeaders(),
        [FASTGPT_WEB_REQUEST_HEADER]: FASTGPT_WEB_REQUEST_VALUE
      }
    },
    abortController: controller,
    onmessage,
    textErrorFallback: i18nT('common:response_processing_error'),
    disconnectMessage: i18nT('common:api_error.network_error'),
    discardQueueOnAbort: true,
    bypassTypingQueue: () => resumePhase === StreamResumePhaseEnum.catchup,
    splitAnswerTextByCharacter: () => resumePhase === StreamResumePhaseEnum.live,
    handleCustomEvent: ({ event, data, markTerminal, setStreamError }) => {
      if (event === StreamResumePhaseEvent) {
        if (data === StreamResumePhaseEnum.catchup || data === StreamResumePhaseEnum.live) {
          resumePhase = data;
          notifyResumeReady(data);
        }
        return true;
      }

      if (event === StreamResumeCompletedEvent) {
        markTerminal();
        try {
          const parsedCompleted = StreamNoNeedToBeResumeSchema.parse(JSON.parse(data));
          completedChat = {
            ...parsedCompleted,
            records: {
              ...parsedCompleted.records,
              list: parsedCompleted.records.list.map(normalizeChatRecordFileTypes)
            }
          };
        } catch (parseErr) {
          setStreamError(getErrText(parseErr, i18nT('common:resume_completed_data_parse_failed')));
        }
        return true;
      }

      if (event === StreamResumeUnavailableEvent) {
        // resumeUnavailable 仅通知前端降级为长轮询等待，后续仍由服务端下发 resumeCompleted + [DONE]（或超时 [DONE]）收尾；
        // 不可在此 markTerminal()，否则长轮询期间意外断连会被误判为正常结束而跳过自动重连。
        try {
          const parsed = ResumeUnavailableSchema.safeParse(JSON.parse(data));
          resumeUnavailable = parsed.success
            ? parsed.data
            : { reason: StreamResumeUnavailableReasonEnum.mirrorUnavailable };
        } catch {
          resumeUnavailable = { reason: StreamResumeUnavailableReasonEnum.mirrorUnavailable };
        }
        onResumeUnavailable?.(resumeUnavailable);
        return true;
      }

      return false;
    },
    buildResult: ({ responseText, title }) => ({
      responseText,
      title,
      completedChat,
      resumeUnavailable
    }),
    buildError: ({ error, streamError, responseText, isTransportError, streamOpened }) =>
      ({
        message: getSafeStreamErrorText(
          error ?? streamError,
          i18nT('common:response_processing_error')
        ),
        responseText,
        isStreamError: streamError !== undefined,
        ...(isTransportError ? { isTransportError: true } : {}),
        ...(streamOpened ? { streamOpened: true } : {})
      }) satisfies ResumeStreamErrorType
  });
}

/** 构造通用 SSE 请求体，补充聊天运行参数并保留调用方的变量。 */
export const buildStreamFetchBody = ({ data }: Pick<StreamFetchProps, 'data'>) => {
  const rawVars = data?.variables;
  const variables = {
    ...(rawVars && typeof rawVars === 'object' && !Array.isArray(rawVars)
      ? (rawVars as Record<string, unknown>)
      : {}),
    cTime: formatTime2YMDHMW(new Date())
  };

  return {
    ...data,
    variables,
    detail: true,
    stream: true,
    retainDatasetCite: data.retainDatasetCite ?? true
  };
};

export const streamFetch = ({
  url = '/api/v2/chat/completions',
  data,
  onMessage,
  abortCtrl
}: StreamFetchProps) => {
  const shouldEnableStreamResume = shouldSendStreamResumeHeader(url);
  const shouldEnableStreamReset = shouldSendStreamResetHeader(url);

  return $ssefetch({
    url,
    requestInit: {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getLanguageRequestHeaders(),
        ...(shouldEnableStreamResume && {
          [STREAM_RESUME_REQUEST_HEADER]: STREAM_RESUME_REQUEST_HEADER_ENABLED
        }),
        ...(shouldEnableStreamReset && {
          [STREAM_RESET_REQUEST_HEADER]: STREAM_RESET_REQUEST_HEADER_ENABLED
        })
      },
      body: JSON.stringify(buildStreamFetchBody({ data }))
    },
    onmessage: onMessage,
    abortController: abortCtrl
  });
};

type StreamResumeFetchParams = ChatAuthTargetInput & {
  chatId: string;
  onmessage: StartChatFnProps['generatingMessage'];
  onResumeUnavailable?: (data: ResumeUnavailableType) => void;
  onResumeReady?: () => void;
  controller: AbortController;
};

const activeResumeControllerMap = new Map<string, AbortController>();

/**
 * 激活指定会话的续流控制器。
 * 同一会话的新请求会替换旧请求，不同会话互不打断；旧请求结束时不能清理新请求。
 */
export const activateStreamResumeController = (resumeKey: string, controller: AbortController) => {
  const activeController = activeResumeControllerMap.get(resumeKey);
  if (activeController && activeController !== controller) {
    activeController.abort('replace');
  }
  activeResumeControllerMap.set(resumeKey, controller);

  return () => {
    if (activeResumeControllerMap.get(resumeKey) === controller) {
      activeResumeControllerMap.delete(resumeKey);
    }
  };
};

/** 复用统一鉴权参数构造续流地址，同时作为区分来源、资源和 chatId 的会话标识。 */
export const buildStreamResumeUrl = ({
  chatId,
  chatTarget
}: {
  chatId: string;
  chatTarget: ChatAuthTargetInput;
}) => {
  const query = new URLSearchParams({ chatId });
  Object.entries(toChatAuthQueryTarget(chatTarget)).forEach(([key, value]) => {
    if (value) query.set(key, value);
  });

  return `/api/core/chat/resume?${query}`;
};

/** 恢复指定会话的回答流，只替换该会话的旧连接，并在结束时释放对应控制器。 */
export async function streamResumeFetch(params: StreamResumeFetchParams) {
  const { chatId, onmessage, onResumeUnavailable, onResumeReady, controller } = params;
  const url = buildStreamResumeUrl({ chatId, chatTarget: params });
  const deactivateController = activateStreamResumeController(url, controller);

  return $resumefetch({
    url,
    onmessage,
    onResumeUnavailable,
    onResumeReady,
    controller
  }).finally(deactivateController);
}

export const onOptimizePrompt = async ({
  appId,
  skillId,
  originalPrompt,
  modelId,
  input,
  onResult,
  abortController
}: OnOptimizePromptProps) => {
  const controller = abortController || new AbortController();
  await streamFetch({
    url: '/api/core/ai/optimizePrompt',
    data: { appId, skillId, originalPrompt, optimizerInput: input, modelId },
    onMessage: ({ event, text }) => {
      if (event === SseResponseEventEnum.answer && text) {
        onResult(text);
      }
    },
    abortCtrl: controller
  });
};

export const onOptimizeCode = async ({
  appId,
  optimizerInput,
  modelId,
  conversationHistory = [],
  onResult,
  abortController
}: OnOptimizeCodeProps) => {
  const controller = abortController || new AbortController();
  await streamFetch({
    url: '/api/core/workflow/optimizeCode',
    data: { appId, optimizerInput, modelId, conversationHistory },
    onMessage: ({ event, text }) => {
      if (event === SseResponseEventEnum.answer && text) {
        onResult(text);
      }
    },
    abortCtrl: controller
  });
};
