import type { NodeHttpRequest, NodeHttpResponse } from '../../../../types/http';
import { getSseErrorResponse } from '../../../../common/response';
import { getLogger, LogCategories } from '../../../../common/logger';
import { clearCookie } from '../../../../support/permission/auth/common';
import { STREAM_RESUME_REQUEST_HEADER } from '@fastgpt/global/core/chat/constants';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { stripModerationRecordsFromNodeResponses } from '@fastgpt/global/core/chat/utils';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import {
  workflowSseEvent,
  type WorkflowResponseType
} from '@fastgpt/global/core/workflow/runtime/sse';

import { createSseStreamContext } from '../../../../common/response/sse';
import { getStreamResumeMirror, startStreamResumeMirrorKeepAlive } from '../../../chat/resume';
import { getWorkflowResponseWrite } from '../utils';

const logger = getLogger(LogCategories.MODULE.CHAT.RESUME);

type CreateWorkflowStreamResponseContextBaseParams = {
  req: NodeHttpRequest;
  res: NodeHttpResponse;
  stream: boolean;
  detail: boolean;
  teamId: string;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  generationToken?: string;
  responseId?: string;
  showNodeStatus?: boolean;
};

type CreateWorkflowStreamResponseContextParams = CreateWorkflowStreamResponseContextBaseParams & {
  enableStreamResume?: boolean;
};

export type WorkflowStreamResponseContext = {
  responseWrite: ReturnType<typeof getWorkflowResponseWrite>;
  writeStreamError: (error: unknown) => void;
  /** 等待续流缓存写入并缩短结束后的 TTL；异常只记录日志，禁用续流时为空操作。 */
  flushResume: () => Promise<void>;
};

type WorkflowSseResponseController = {
  cleanup: () => void;
};

const workflowSseResponseControllerKey = '__fastgptWorkflowSseResponseController' as const;

type WorkflowSseResponse = NodeHttpResponse & {
  [workflowSseResponseControllerKey]?: WorkflowSseResponseController;
};

/**
 * 判断当前 HTTP 响应是否已完成 workflow SSE 初始化。
 *
 * dispatchWorkFlow 依赖这个状态做前置校验，确保 SSE header、心跳和生命周期清理由
 * API 边界显式建立，而不是在 workflow 执行器内部隐式创建。
 */
export const isWorkflowSseResponseInitialized = (res?: NodeHttpResponse): boolean => {
  if (!res) return false;
  return !!(res as WorkflowSseResponse)[workflowSseResponseControllerKey];
};

/**
 * 幂等初始化 workflow SSE 响应。
 *
 * chat 入口会在 dispatchWorkFlow 前创建 writer 并可能提前写出标题事件，因此 SSE header
 * 必须早于旁路事件写入。调用方需要在 dispatchWorkFlow 前显式调用该 helper 或创建完整
 * stream context，dispatchWorkFlow 只负责校验，不再隐式初始化 SSE。
 */
export const initWorkflowSseResponse = ({
  res,
  stream,
  responseWrite,
  onError
}: {
  res?: NodeHttpResponse;
  stream: boolean;
  responseWrite?: ReturnType<typeof getWorkflowResponseWrite>;
  onError?: () => void;
}): void => {
  if (!stream || !res) {
    return;
  }

  const workflowRes = res as WorkflowSseResponse;
  if (workflowRes[workflowSseResponseControllerKey]) {
    return;
  }

  const sseContext = createSseStreamContext({
    res,
    stream,
    onError,
    onCleanup: () => {
      delete workflowRes[workflowSseResponseControllerKey];
    },
    // 10s 发送一次空 answer，沿用统一 SSE writer，避免浏览器或代理认为长连接已断开。
    heartbeat: {
      write: () => {
        responseWrite?.(workflowSseEvent.answerDelta(''));
      }
    }
  });

  const controller: WorkflowSseResponseController = {
    cleanup: () => {
      sseContext.cleanup();
    }
  };
  workflowRes[workflowSseResponseControllerKey] = controller;
};

/**
 * 创建 workflow 响应上下文，统一管理 SSE writer 与 stream resume 缓存镜像。
 *
 * 该 helper 处理 SSE header、writer 和可选的 resume 缓存，不负责 chat 生成锁、轮次创建或失败状态清理。
 * 非流式请求仍会返回 writer，但不会创建 resume mirror；调用方需要自行处理 JSON 错误响应。
 */
export function createWorkflowStreamResponseContext(
  params: CreateWorkflowStreamResponseContextParams
): Promise<WorkflowStreamResponseContext>;
export async function createWorkflowStreamResponseContext({
  req,
  res,
  stream,
  detail,
  teamId,
  sourceType,
  sourceId,
  chatId,
  generationToken,
  responseId,
  showNodeStatus = true,
  enableStreamResume = true
}: CreateWorkflowStreamResponseContextParams): Promise<WorkflowStreamResponseContext> {
  const shouldEnableStreamResume = enableStreamResume !== false;
  const mirror =
    stream && shouldEnableStreamResume
      ? await getStreamResumeMirror({
          resumeRequestHeaderValue: req.headers?.[STREAM_RESUME_REQUEST_HEADER],
          generationToken,
          teamId,
          sourceType,
          sourceId,
          chatId
        })
      : undefined;
  const stopMirrorKeepAlive = startStreamResumeMirrorKeepAlive(mirror);
  res.once('finish', stopMirrorKeepAlive);
  let resumeFlushed = false;

  const responseWrite = getWorkflowResponseWrite({
    res,
    detail,
    streamResponse: stream,
    id: responseId,
    showNodeStatus,
    streamResumeMirror: mirror
      ? {
          enqueueRaw: (chunk: string) => {
            if (resumeFlushed) return;
            return mirror.enqueueRaw(chunk);
          }
        }
      : undefined
  });

  initWorkflowSseResponse({
    res,
    stream,
    responseWrite
  });

  const context: Omit<WorkflowStreamResponseContext, 'flushResume'> = {
    responseWrite,
    writeStreamError(error: unknown) {
      if (!stream) return;

      const { event, data, shouldClearCookie } = getSseErrorResponse(error, res);
      if (shouldClearCookie) {
        clearCookie(res);
      }
      responseWrite({
        event,
        data
      });
    }
  };

  let flushPromise: Promise<void> | undefined;
  return {
    ...context,
    flushResume() {
      // 完成与 finally 可重复调用，共享同一次缓存写入等待与 TTL 收尾。
      flushPromise ??= (async () => {
        resumeFlushed = true;
        stopMirrorKeepAlive();
        // 分别处理两步的异常，缓存写入失败时仍需尝试 TTL 收尾。
        await mirror?.flush().catch((error) => {
          logger.error('Failed to flush workflow stream resume cache', {
            teamId,
            sourceType,
            sourceId,
            chatId,
            error
          });
        });
        await mirror?.shrinkTTLAfterComplete().catch((error) => {
          logger.error('Failed to shrink workflow stream resume cache TTL', {
            teamId,
            sourceType,
            sourceId,
            chatId,
            error
          });
        });
      })();
      return flushPromise;
    }
  };
}

/**
 * 在写入 SSE 与续流镜像前按写权限过滤节点响应中的 `moderationRecords`，不影响已持久化的节点记录。
 */
export const createModerationFilteredWorkflowResponse = ({
  responseWrite,
  canReadModerationRecords = false
}: {
  responseWrite: WorkflowResponseType;
  canReadModerationRecords?: boolean;
}): WorkflowResponseType => {
  return (event) => {
    if (
      !canReadModerationRecords &&
      event.event === SseResponseEventEnum.flowNodeResponse &&
      typeof event.data !== 'string'
    ) {
      responseWrite({
        id: event.id,
        event: SseResponseEventEnum.flowNodeResponse,
        data: stripModerationRecordsFromNodeResponses([event.data as ChatHistoryItemResType])[0]
      });
      return;
    }
    responseWrite(event);
  };
};
