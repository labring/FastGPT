import type { NodeHttpRequest, NodeHttpResponse } from '../../../../types/http';
import { getSseErrorResponse } from '../../../../common/response';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { stripModerationRecordsFromNodeResponses } from '@fastgpt/global/core/chat/utils';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import {
  workflowSseEvent,
  type WorkflowResponseType
} from '@fastgpt/global/core/workflow/runtime/sse';

import { createSseStreamContext } from '../../../../common/response/sse';
import { createDirectWorkflowStreamBridge } from '../../stream/directBridge';
import { getWorkflowResponseWrite } from '../utils';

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
 * 创建 workflow HTTP SSE 响应上下文（负责 SSE header、10s 保活心跳、结构化 writer 与直连续传桥接）。
 *
 * - 已迁入 BullMQ Worker 的入口（`v1`/`v2`/`chatTest`/`skillDebug`）传入 `enableStreamResume: false`，
 *   流帧由 Worker 侧 `WorkflowStreamWriter` 单写，此处仅负责 HTTP SSE 响应；
 * - 未迁入 MQ 的直连入口（如 `pro` ChatHome）保持 `enableStreamResume !== false`，
 *   通过共享 `createDirectWorkflowStreamBridge` 写入 `wf:stream:{runId}:{epoch}` 或绑定 `token` 的不可用标记，
 *   确保刷新续流无 65s 空等。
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
  const directBridge =
    stream && enableStreamResume !== false
      ? await createDirectWorkflowStreamBridge({
          req,
          teamId,
          sourceType,
          sourceId,
          chatId,
          generationToken,
          enableStreamResume,
          markUnavailableWhenDisabled: false,
          defaultDoneEvent: SseResponseEventEnum.answer
        })
      : undefined;

  let wroteStreamError = false;
  const responseWrite = getWorkflowResponseWrite({
    res,
    detail,
    streamResponse: stream,
    id: responseId,
    showNodeStatus,
    onWrite: directBridge
      ? ({ event, data }) => {
          if (data === '[DONE]') {
            directBridge.markCompleted(event);
            return;
          }
          // `writeStreamError` 已将脱敏后的结构化错误写入终止帧，跳过重复写原始 SSE error 帧。
          if (wroteStreamError && event === SseResponseEventEnum.error) {
            return;
          }
          directBridge.writeSse({ event, data });
        }
      : undefined
  });

  initWorkflowSseResponse({
    res,
    stream,
    responseWrite
  });

  return {
    responseWrite,
    writeStreamError(error: unknown) {
      if (!stream) return;

      wroteStreamError = true;
      directBridge?.writeError(error);
      const { event, data } = getSseErrorResponse(error, res);
      responseWrite({
        event,
        data
      });
    },
    async flushResume() {
      if (!directBridge) return;
      await directBridge.flush();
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
