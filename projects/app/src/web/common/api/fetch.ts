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
};
export type ResumeStreamResponseType = StreamResponseType & {
  completedChat?: StreamNoNeedToBeResumeType;
  resumeUnavailable?: ResumeUnavailableType;
};
export type ResumeStreamErrorType = {
  message: string;
  responseText: string;
  isStreamError?: boolean;
};

/** 将任意流错误稳定收敛为字符串，避免畸形响应让错误处理本身再次抛错。 */
const getSafeStreamErrorText = (error: unknown, fallbackMessage: string) => {
  try {
    const message = getErrText(error, fallbackMessage);
    return typeof message === 'string' ? message : fallbackMessage;
  } catch {
    return fallbackMessage;
  }
};

/** 保留流请求错误的业务标识，供调用方区分可恢复冲突与普通生成错误。 */
export const createStreamFetchError = ({
  error,
  fallbackMessage,
  responseText
}: {
  error: unknown;
  fallbackMessage: string;
  responseText: string;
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
      : {})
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

export const shouldSendStreamResumeHeader = (url: string) =>
  new Set([
    '/api/v2/chat/completions',
    '/api/proApi/core/chat/chatHome',
    '/api/core/chat/chatTest',
    '/api/proApi/core/chat/chatAgentHelper/completions',
    '/api/proApi/core/workflow/builder/chat',
    '/api/core/ai/skill/debugChat',
    '/api/proApi/core/ai/skill/debugChat'
  ]).has(url);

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

type SSEFetchParams = {
  url: string;
  requestInit: RequestInit;
  onmessage: StartChatFnProps['generatingMessage'];
  abortController: AbortController;
};
function $ssefetch(params: SSEFetchParams) {
  const { url, requestInit, onmessage, abortController } = params;
  const signal = abortController.signal;
  const { headers: initHeaders, ...restRequestInit } = requestInit;

  return new Promise<StreamResponseType>(async (resolve, reject) => {
    const timer = setTimeout(() => {
      abortController.abort('Timeout');
    }, 60000);

    let responseText = '';
    let title: string | undefined;
    let responseQueue: AnswerQueueItem[] = [];
    let streamError: unknown;
    let finished = false;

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
    const dispatchNonAnswerMessage: StartChatFnProps['generatingMessage'] = (message) => {
      // 控制事件是顺序屏障：先补齐此前收到的文本，再立即更新工具或状态；子 Agent 事件旁路根打字队列。
      if (message.event !== SseResponseEventEnum.subAgentEvent) {
        flushAnswerQueue();
      }
      onmessage(message);
    };

    const onfailed = (err?: any) => {
      finished = true;
      reject(
        createStreamFetchError({
          error: err,
          fallbackMessage: i18nT('common:response_processing_error'),
          responseText
        })
      );
    };

    const onfinish = () => {
      if (streamError !== undefined) {
        return onfailed(streamError);
      }

      return resolve({ responseText, title });
    };

    function animateResponseLoop() {
      if (signal.aborted) {
        flushAnswerQueue();

        return onfinish();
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

    const enqueue = (data: AnswerQueueItem) => {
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
      const fetchEventSourceOptions: FetchEventSourceInit = {
        fetch: fetchWithSession,
        ...restRequestInit,
        headers: {
          ...getLanguageRequestHeaders(),
          ...headersInitToRecord(initHeaders)
        },
        signal,
        async onopen(res) {
          clearTimeout(timer);
          const contentType = res.headers.get('content-type');

          if (contentType?.startsWith('text/plain')) {
            return onfailed(await res.clone().text());
          }

          if (!res.ok || !contentType?.startsWith(EventStreamContentType) || res.status !== 200) {
            try {
              onfailed(await res.clone().json());
            } catch {
              const error = await res.clone().text();
              if (!error.startsWith('event: error')) {
                onfailed();
              }
            }
          }
        },
        onmessage: ({ event, data }) => {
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
            onerror: (err) => void (streamError = err)
          });
        },
        onclose() {
          finished = true;
        },
        onerror(err) {
          clearTimeout(timer);
          onfailed(err);

          throw err instanceof Error ? err : new Error(getErrText(err));
        },
        openWhenHidden: true
      };

      await fetchEventSource(getWebReqUrl(url), fetchEventSourceOptions);
    } catch (err: unknown) {
      clearTimeout(timer);

      if (abortController.signal.aborted) {
        finished = true;
        return;
      }

      onfailed(err);
    }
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
  const signal = controller.signal;

  return new Promise<ResumeStreamResponseType>(async (resolve, reject) => {
    const timer = setTimeout(() => {
      controller.abort('Timeout');
    }, 60000);

    let responseText = '';
    let title: string | undefined;
    let responseQueue: AnswerQueueItem[] = [];
    let error: unknown;
    let finished = false;
    let resumePhase: StreamResumePhaseEnum = StreamResumePhaseEnum.catchup;
    let completedChat: StreamNoNeedToBeResumeType | undefined;
    let resumeUnavailable: ResumeUnavailableType | undefined;
    const notifyResumeReady = createResumeReadyNotifier(onResumeReady);

    const onfinish = () => {
      if (error !== undefined) {
        return onfailed(error);
      }
      return resolve({ responseText, title, completedChat, resumeUnavailable });
    };
    const onAbort = () => {
      finished = true;
      responseQueue = [];
      return onfinish();
    };
    const onfailed = (err?: any) => {
      finished = true;
      const message = getSafeStreamErrorText(
        err ?? error,
        i18nT('common:response_processing_error')
      );
      reject({
        message,
        responseText,
        isStreamError: error !== undefined
      } satisfies ResumeStreamErrorType);
    };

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
    const dispatchNonAnswerMessage: StartChatFnProps['generatingMessage'] = (message) => {
      // 恢复直播同样以控制事件为屏障，避免工具状态越过尚未展示的回答；子 Agent 事件旁路根打字队列。
      if (message.event !== SseResponseEventEnum.subAgentEvent) {
        flushAnswerQueue();
      }
      onmessage(message);
    };

    function animateResponseLoop() {
      if (signal.aborted) {
        return onAbort();
      }

      if (responseQueue.length > 0) {
        const fetchCount = getStreamTypingQueueConsumeCount({
          queueLength: responseQueue.length,
          finished
        });
        for (let i = 0; i < fetchCount; i++) {
          const item = responseQueue[i];
          applyAnswerItem(item);
        }

        responseQueue = responseQueue.slice(fetchCount);
      }

      if (finished && responseQueue.length === 0) {
        return onfinish();
      }

      requestAnimationFrame(animateResponseLoop);
    }

    animateResponseLoop();

    const enqueue = (data: AnswerQueueItem) => {
      if (signal.aborted) return;

      if (resumePhase === StreamResumePhaseEnum.catchup) {
        applyAnswerItem(data);
        return;
      }

      // 直播阶段收到回答文本时，先补齐此前积压的 reasoning。
      if (data.text) {
        flushReasoningQueue();
      }
      responseQueue.push(data);

      if (document.hidden) {
        animateResponseLoop();
      }
    };

    try {
      const req = new Request(getWebReqUrl(url));

      await fetchEventSource(req, {
        fetch: fetchWithSession,
        headers: {
          ...getLanguageRequestHeaders(),
          [FASTGPT_WEB_REQUEST_HEADER]: FASTGPT_WEB_REQUEST_VALUE
        },
        signal: signal,
        async onopen(res) {
          clearTimeout(timer);
          const contentType = res.headers.get('content-type');

          if (contentType?.startsWith('text/plain')) {
            return onfailed(await res.clone().text());
          }

          if (!res.ok || !contentType?.startsWith(EventStreamContentType) || res.status !== 200) {
            try {
              onfailed(await res.clone().json());
            } catch {
              const error = await res.clone().text();
              if (!error.startsWith('event: error')) {
                onfailed();
              }
            }
          }
        },
        onmessage: ({ event, data }) => {
          if (signal.aborted) return;

          if (event === StreamResumePhaseEvent) {
            if (data === StreamResumePhaseEnum.catchup || data === StreamResumePhaseEnum.live) {
              resumePhase = data;
              notifyResumeReady(data);
            }
            return;
          }

          if (event === StreamResumeCompletedEvent) {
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
              error = getErrText(parseErr, i18nT('common:resume_completed_data_parse_failed'));
            }
            return;
          }

          if (event === StreamResumeUnavailableEvent) {
            try {
              const parsed = ResumeUnavailableSchema.safeParse(JSON.parse(data));
              resumeUnavailable = parsed.success
                ? parsed.data
                : {
                    reason: StreamResumeUnavailableReasonEnum.mirrorUnavailable
                  };
            } catch {
              resumeUnavailable = {
                reason: StreamResumeUnavailableReasonEnum.mirrorUnavailable
              };
            }
            onResumeUnavailable?.(resumeUnavailable);
            return;
          }

          if (data === '[DONE]') {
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
            enqueue: enqueue,
            onerror: (e) => void (error = e),
            splitAnswerTextByCharacter: resumePhase === StreamResumePhaseEnum.live
          });
        },
        onclose() {
          finished = true;
        },
        onerror(err) {
          clearTimeout(timer);

          if (controller.signal.aborted || finished) {
            return;
          }

          const errorMessage = getSafeStreamErrorText(
            err,
            i18nT('common:response_processing_error')
          );
          onfailed(errorMessage);
          throw new Error(errorMessage);
        },
        openWhenHidden: true
      });
    } catch (err: unknown) {
      clearTimeout(timer);

      if (controller.signal.aborted) {
        return onAbort();
      }

      onfailed(err);
    }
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

  return $ssefetch({
    url,
    requestInit: {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getLanguageRequestHeaders(),
        ...(shouldEnableStreamResume && {
          [STREAM_RESUME_REQUEST_HEADER]: STREAM_RESUME_REQUEST_HEADER_ENABLED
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
