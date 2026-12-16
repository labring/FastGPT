import { randomUUID } from 'node:crypto';
import type { WorkflowAppChatRunInput } from '@fastgpt/dal/redis/workflow/runPayload';
import type { NextApiRequest, NextApiResponse } from 'next';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import type { ChatPublishSourceType } from '@fastgpt/global/core/chat/publishSource/type';
import type {
  AIChatItemValueItemType,
  ChatHistoryItemResType,
  HistoricalChatItemType,
  UserChatItemType,
  UserChatItemValueItemType
} from '@fastgpt/global/core/chat/type';
import { removeAIResponseCite } from '@fastgpt/global/core/chat/utils';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import type { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import type { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { markProfileError } from '@fastgpt/service/common/profiling';
import { jsonRes } from '@fastgpt/service/common/response';
import { extractCurrentTraceCarrier } from '@fastgpt/service/common/tracing/client';
import { getChatItems } from '@fastgpt/service/core/chat/controller';
import { getChatItemResponseData } from '@fastgpt/service/core/chat/nodeResponseStorage';
import { failChatRound } from '@fastgpt/service/core/chat/saveChat';
import type { PreChatRoundResult } from '@fastgpt/service/core/chat/utils/prepare';
import { exportAuthorizedManifest } from '@fastgpt/service/core/workflow/dispatch/context/file';
import {
  createWorkflowStreamResponseContext,
  type WorkflowStreamResponseContext
} from '@fastgpt/service/core/workflow/dispatch/context/streamResponse';
import type { WorkflowRunTransport } from '@fastgpt/service/core/workflow/transport';
import { createErrorFromWorkflowTransportPayload } from '@fastgpt/service/core/workflow/transport/errors';
import {
  resolveZombieTimeoutRound,
  runWorkflowViaTransport,
  type WorkflowClientAbortTracker
} from '@fastgpt/service/core/workflow/transport/httpRunner';
import { resolveWorkflowRunAuthPolicy } from '@fastgpt/service/support/user/team/utils';
import { formatCompletionResponseContent } from '@/service/core/chat/utils';
import { filterWorkflowFinalResponseData } from './nodeResponse';
import { buildWorkflowStopSignalChatId } from './realtimeWorker';

const logger = getLogger(LogCategories.MODULE.CHAT.ITEM);

export type RunAppChatCompletionsViaTransportParams = {
  apiVersion: 'v1' | 'v2';
  req: NextApiRequest;
  res: NextApiResponse;
  transport: WorkflowRunTransport;
  /** 可选由入口层同步创建的客户端断连追踪器（`/v1` 用于捕获前置异步期断连）。 */
  clientAbortTracker?: WorkflowClientAbortTracker;
  preparedRound: PreChatRoundResult;
  teamId: string;
  tmbId: string;
  uid: string;
  runningAppId: string;
  versionId?: string;
  saveChatId: string;
  finalResponseChatItemId: string;
  stream: boolean;
  detail: boolean;
  showCite: boolean;
  showRunningStatus: boolean;
  responseAllData: boolean;
  canReadModerationRecords: boolean;
  workflowRetainDatasetCite: boolean;
  jsonRetainDatasetCite: boolean;
  authType: `${AuthUserTypeEnum}`;
  apiKeyType?: ApiKeyTypeEnum;
  isRoot?: boolean;
  source: `${ChatSourceEnum}`;
  sourceName: string;
  publishSource?: ChatPublishSourceType;
  shareId?: string;
  outLinkUserId?: string;
  hasVerifiedMember?: boolean;
  isAnonymousVisitor?: boolean;
  isPlugin: boolean;
  pluginFixedTitle?: string;
  originIp?: string;
  workflowUserQuestion: UserChatItemType;
  workflowQuery: UserChatItemValueItemType[];
  newHistories: HistoricalChatItemType[];
  chatMessages: HistoricalChatItemType[];
  historyLimit: number;
  maxFileAmount: number;
  maxBytesPerFile: number;
  runtimeVariables: Record<string, unknown>;
  entryVariables: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  getStreamResponseContext: () => WorkflowStreamResponseContext | undefined;
  setStreamResponseContext: (ctx: WorkflowStreamResponseContext) => void;
  setLeaseHandedOff: (handedOff: boolean) => void;
  markRoundFinalized: () => void;
  releaseGenerationLeaseOnce: () => Promise<void>;
};

/**
 * `/v1/chat/completions` 与 `/v2/chat/completions` 共享的跨进程传输编排器。
 *
 * 统一收口：
 * - `WorkflowAppChatRunInput` 组装（含 HTTP 同源 `authPolicy` 与文件授权清单）；
 * - 租约交接与 CAS 归属确认取消；
 * - 终态流补发（v1 `flowResponses`）、非流式 `wf:result` 缺失回源 DB / 显式报错（杜绝伪造 200 空文本）；
 * - 观察者 65s 超时回查权威 DB 终态与孤儿占位收敛；
 * - v1 客户端断连取消的 CAS 守卫 `failChatRound`。
 */
export const runAppChatCompletionsViaTransport = async ({
  apiVersion,
  req,
  res,
  transport,
  clientAbortTracker,
  preparedRound,
  teamId,
  tmbId,
  uid,
  runningAppId,
  versionId,
  saveChatId,
  finalResponseChatItemId,
  stream,
  detail,
  showCite,
  showRunningStatus,
  responseAllData,
  canReadModerationRecords,
  workflowRetainDatasetCite,
  jsonRetainDatasetCite,
  authType,
  apiKeyType,
  isRoot,
  source,
  sourceName,
  publishSource,
  shareId,
  outLinkUserId,
  hasVerifiedMember,
  isAnonymousVisitor,
  isPlugin,
  pluginFixedTitle,
  originIp,
  workflowUserQuestion,
  workflowQuery,
  newHistories,
  chatMessages,
  historyLimit,
  maxFileAmount,
  maxBytesPerFile,
  runtimeVariables,
  entryVariables,
  metadata,
  getStreamResponseContext,
  setStreamResponseContext,
  setLeaseHandedOff,
  markRoundFinalized,
  releaseGenerationLeaseOnce
}: RunAppChatCompletionsViaTransportParams): Promise<void> => {
  const chatSource = {
    sourceType: ChatSourceTypeEnum.app,
    sourceId: runningAppId
  };

  const runId = preparedRound.runId || randomUUID();
  const epoch = preparedRound.epoch ?? 1;
  const leaseValue = preparedRound.getGenerationLeaseValue?.();
  const leaseRecovery = preparedRound.getGenerationLeaseRecovery?.();

  const authorizedFiles = exportAuthorizedManifest({
    query: workflowQuery,
    histories: newHistories,
    variables: entryVariables,
    checkpoint: preparedRound.activeCheckpoint,
    scope: {
      ...chatSource,
      uid,
      chatId: saveChatId
    }
  });

  const apiKeyId =
    publishSource?.type === ChatSourceEnum.api && publishSource.id
      ? String(publishSource.id)
      : undefined;
  const traceCarrier = extractCurrentTraceCarrier();

  const runInput: WorkflowAppChatRunInput = {
    kind: 'appChat',
    apiVersion,
    runId,
    epoch,
    teamId,
    tmbId: String(tmbId),
    uid,
    chatId: saveChatId,
    responseChatItemId: finalResponseChatItemId,
    stream,
    enqueuedAt: Date.now(),
    shouldPersistChatRound: preparedRound.shouldPersistChatRound,
    shouldFinalizePreparedRound: preparedRound.shouldFinalizePreparedRound,
    shouldGenerateTitle: Boolean(preparedRound.shouldGenerateTitle),
    ...(pluginFixedTitle ? { fixedTitle: pluginFixedTitle } : {}),
    ...(hasVerifiedMember !== undefined ? { hasVerifiedMember } : {}),
    ...(isAnonymousVisitor !== undefined ? { isAnonymousVisitor } : {}),
    authPolicy: resolveWorkflowRunAuthPolicy({
      isRoot: Boolean(isRoot),
      authType,
      apiKeyType,
      isAnonymousShareLink: Boolean(shareId) && !hasVerifiedMember
    }),
    ...(preparedRound.activeCheckpoint ? { activeCheckpoint: preparedRound.activeCheckpoint } : {}),
    ...(preparedRound.answeringInterrupt
      ? { answeringInterrupt: preparedRound.answeringInterrupt }
      : {}),
    requestContext: {
      ...traceCarrier,
      lang: getLocale(req),
      ...(typeof req.headers.origin === 'string' ? { requestOrigin: req.headers.origin } : {}),
      ...(originIp ? { originIp } : {}),
      ...(typeof req.headers['x-request-id'] === 'string'
        ? { requestId: req.headers['x-request-id'] }
        : {})
    },
    ...(leaseValue && leaseRecovery
      ? {
          lease: {
            ...chatSource,
            chatId: saveChatId,
            expectedValue: leaseValue,
            recovery: leaseRecovery
          }
        }
      : {}),
    entryModerationChecked: preparedRound.entryModerationChecked ?? {
      queryChecked: true,
      variablesChecked: true
    },
    authorizedFiles,
    maxFileAmount,
    maxBytesPerFile,
    userContent: workflowUserQuestion,
    query: workflowQuery,
    ...(!preparedRound.shouldPersistChatRound
      ? { extraMessages: newHistories }
      : chatMessages.length > 0
        ? { extraMessages: chatMessages }
        : {}),
    historyLimit,
    appId: runningAppId,
    ...(versionId ? { appVersionId: String(versionId) } : {}),
    detail,
    showCite: Boolean(showCite),
    showRunningStatus: Boolean(showRunningStatus),
    responseAllData: Boolean(responseAllData),
    workflowRetainDatasetCite,
    jsonRetainDatasetCite,
    authType,
    source,
    sourceName: sourceName || '',
    ...(preparedRound.publishSource ? { publishSource: preparedRound.publishSource } : {}),
    ...(shareId ? { shareId } : {}),
    ...(outLinkUserId ? { outLinkUid: outLinkUserId } : {}),
    ...(apiKeyId ? { apiKeyId } : {}),
    variables: runtimeVariables,
    ...(isPlugin ? { pluginInputVariables: entryVariables } : {}),
    ...(metadata ? { metadata } : {})
  };

  const ensureStreamContext = async () => {
    if (!stream) return;
    const existing = getStreamResponseContext();
    if (existing) return existing;
    const created = await createWorkflowStreamResponseContext({
      req,
      res,
      stream,
      detail,
      teamId,
      ...chatSource,
      chatId: saveChatId,
      ...(apiVersion === 'v2' ? { generationToken: preparedRound.generationToken } : {}),
      responseId: saveChatId,
      showNodeStatus: showRunningStatus,
      enableStreamResume: false
    });
    setStreamResponseContext(created);
    return created;
  };

  const writeJsonCompletion = async ({
    assistantResponses,
    newVariables = {},
    generatedTitle,
    finalError,
    rawFlowResponses = []
  }: {
    assistantResponses: AIChatItemValueItemType[];
    newVariables?: Record<string, unknown>;
    generatedTitle?: string;
    finalError?: unknown;
    rawFlowResponses?: ChatHistoryItemResType[];
  }) => {
    if (finalError) {
      markProfileError(finalError);
    }
    const feResponseData = filterWorkflowFinalResponseData({
      responseData: rawFlowResponses,
      canReadModerationRecords,
      responseAllData,
      responseDetail: showCite
    });
    const formatResponseContent = removeAIResponseCite(assistantResponses, jsonRetainDatasetCite);
    const formattdResponse = formatCompletionResponseContent({
      responseContent: formatResponseContent,
      detail,
      includeLegacyType: apiVersion === 'v1'
    });
    await releaseGenerationLeaseOnce();

    res.json({
      ...(detail ? { responseData: feResponseData, newVariables } : {}),
      title: generatedTitle,
      error: finalError,
      id: saveChatId,
      model: '',
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 1 },
      choices: [
        {
          message: {
            role: 'assistant',
            ...(Array.isArray(formattdResponse)
              ? { content: formattdResponse }
              : {
                  content: formattdResponse.content,
                  ...(formattdResponse.reasoning && {
                    reasoning_content: formattdResponse.reasoning
                  })
                })
          },
          finish_reason: 'stop',
          index: 0
        }
      ]
    });
  };

  const loadAuthoritativeDbResult = async () => {
    const [{ histories }, rawFlowResponses] = await Promise.all([
      getChatItems({
        ...chatSource,
        chatId: saveChatId,
        offset: 0,
        limit: 10,
        field: 'obj value memories customFeedbacks errorMsg'
      }),
      detail
        ? getChatItemResponseData({
            ...chatSource,
            chatId: saveChatId,
            chatItemDataId: finalResponseChatItemId
          })
        : Promise.resolve([] as ChatHistoryItemResType[])
    ]);
    const aiItem = histories.find(
      (item) => item.obj === ChatRoleEnum.AI && item.dataId === finalResponseChatItemId
    );
    if (!aiItem || aiItem.obj !== ChatRoleEnum.AI) {
      return undefined;
    }
    return {
      aiItem,
      rawFlowResponses
    };
  };

  let leaseCancelledByHttp = false;

  const outcome = await runWorkflowViaTransport({
    input: runInput,
    transport,
    stream,
    req,
    res,
    canReadModerationRecords: Boolean(canReadModerationRecords),
    isV1AbortOnDisconnect: apiVersion === 'v1',
    clientAbortTracker,
    ...(apiVersion === 'v1'
      ? {
          stopSignalTarget: {
            ...chatSource,
            chatId: buildWorkflowStopSignalChatId({ chatId: saveChatId, runId })
          }
        }
      : {}),
    leaseTarget: preparedRound.shouldPersistChatRound
      ? {
          ...chatSource,
          chatId: saveChatId,
          roundToken: preparedRound.generationToken
        }
      : undefined,
    handoffLease: () => {
      if (leaseValue && preparedRound.handoffGenerationLease) {
        setLeaseHandedOff(true);
        preparedRound.handoffGenerationLease();
      }
    },
    releaseLeaseIfCancelled: async () => {
      const released = preparedRound.releaseGenerationLeaseIfOwned
        ? await preparedRound.releaseGenerationLeaseIfOwned()
        : leaseValue
          ? false
          : (await preparedRound.releaseGenerationLease?.(), true);
      if (released) {
        leaseCancelledByHttp = true;
        setLeaseHandedOff(false);
      }
      return released;
    },
    onStarted: async () => {
      await ensureStreamContext();
    },
    writeSseItem: (item) => {
      const ctx = getStreamResponseContext();
      if (!ctx) return;
      ctx.responseWrite({
        event: item.event as SseResponseEventEnum | undefined,
        data: item.data
      });
    },
    onTerminal: async ({ terminal, result, resultFetchError }) => {
      markRoundFinalized();

      if (stream) {
        const ctx = await ensureStreamContext();
        if (terminal.status === 'error') {
          ctx?.writeStreamError(
            createErrorFromWorkflowTransportPayload(terminal.error, 'Workflow failed')
          );
          return;
        }
        // 工作流节点软错误（HTTP 200 正常收尾但 workflowRuntimeSummary.errorText 非空）必须在 HTTP 进程 ALS 内标为失败。
        if (terminal.finalError) {
          markProfileError(terminal.finalError);
        }

        if (apiVersion === 'v1' && detail) {
          // `flowResponses` 不塞入 Redis Stream：持久化轮次由 HTTP 回查 DB，无持久化 `/v1` 回查 `wf:result:{runId}`。
          let rawFlowResponses: ChatHistoryItemResType[];
          if (preparedRound.shouldPersistChatRound) {
            rawFlowResponses = await getChatItemResponseData({
              ...chatSource,
              chatId: saveChatId,
              chatItemDataId: finalResponseChatItemId
            });
          } else {
            if (!result) {
              ctx?.writeStreamError(
                resultFetchError ?? new Error('Workflow result payload expired or unavailable')
              );
              return;
            }
            rawFlowResponses = (result.flowResponses ?? []) as ChatHistoryItemResType[];
          }

          const feResponseData = filterWorkflowFinalResponseData({
            responseData: rawFlowResponses,
            canReadModerationRecords,
            responseAllData,
            responseDetail: showCite
          });
          ctx?.responseWrite(
            workflowSseEvent.raw({
              event: SseResponseEventEnum.flowResponses,
              data: JSON.stringify(feResponseData)
            })
          );
        }

        ctx?.responseWrite(
          workflowSseEvent.done(
            (terminal.doneEvent as SseResponseEventEnum | undefined) ??
              (detail ? SseResponseEventEnum.answer : undefined)
          )
        );
        return;
      }

      // 非流式 JSON 响应
      if (terminal.status === 'error' || result?.status === 'error') {
        throw createErrorFromWorkflowTransportPayload(
          result?.error ?? terminal.error,
          result?.errorMessage || terminal.error?.message || 'Workflow failed'
        );
      }

      if (!result) {
        // 严禁吞掉 wf:result 缺失/读错返回 200 空回答：持久化会话回源权威 DB，无持久化显式报错。
        if (preparedRound.shouldPersistChatRound) {
          const recovered = await loadAuthoritativeDbResult();
          if (recovered && (recovered.aiItem.value.length > 0 || recovered.aiItem.errorMsg)) {
            if (recovered.aiItem.errorMsg && recovered.aiItem.value.length === 0) {
              throw new Error(recovered.aiItem.errorMsg);
            }
            await writeJsonCompletion({
              assistantResponses: recovered.aiItem.value as AIChatItemValueItemType[],
              rawFlowResponses: recovered.rawFlowResponses
            });
            return;
          }
        }
        throw resultFetchError ?? new Error('Workflow result payload expired or unavailable');
      }

      await writeJsonCompletion({
        assistantResponses: (result.assistantResponses ?? []) as AIChatItemValueItemType[],
        newVariables: result.newVariables ?? {},
        generatedTitle: result.generatedTitle,
        finalError: result.finalError,
        rawFlowResponses: (result.flowResponses ?? []) as ChatHistoryItemResType[]
      });
    },
    onZombieTimeout: async () => {
      markRoundFinalized();
      const recovery = await resolveZombieTimeoutRound({
        ...chatSource,
        chatId: saveChatId,
        responseChatItemId: finalResponseChatItemId,
        shouldPersistChatRound: preparedRound.shouldPersistChatRound,
        shouldFinalizePreparedRound: preparedRound.shouldFinalizePreparedRound
      });

      if (recovery.status === 'committed') {
        if (stream) {
          const ctx = await ensureStreamContext();
          if (recovery.aiItem.errorMsg) {
            ctx?.writeStreamError(new Error(recovery.aiItem.errorMsg));
            return;
          }
          if (apiVersion === 'v1' && detail) {
            const rawFlowResponses = await getChatItemResponseData({
              ...chatSource,
              chatId: saveChatId,
              chatItemDataId: finalResponseChatItemId
            });
            const feResponseData = filterWorkflowFinalResponseData({
              responseData: rawFlowResponses,
              canReadModerationRecords,
              responseAllData,
              responseDetail: showCite
            });
            ctx?.responseWrite(
              workflowSseEvent.raw({
                event: SseResponseEventEnum.flowResponses,
                data: JSON.stringify(feResponseData)
              })
            );
          }
          ctx?.responseWrite(
            workflowSseEvent.done(detail ? SseResponseEventEnum.answer : undefined)
          );
          return;
        }

        if (recovery.aiItem.errorMsg && recovery.aiItem.value.length === 0) {
          jsonRes(res, { code: 500, error: new Error(recovery.aiItem.errorMsg) });
          return;
        }
        const rawFlowResponses = detail
          ? await getChatItemResponseData({
              ...chatSource,
              chatId: saveChatId,
              chatItemDataId: finalResponseChatItemId
            })
          : [];
        await writeJsonCompletion({
          assistantResponses: recovery.aiItem.value as AIChatItemValueItemType[],
          rawFlowResponses
        });
        return;
      }

      if (stream) {
        const ctx = await ensureStreamContext();
        ctx?.writeStreamError(new Error('Workflow execution interrupted unexpectedly'));
      } else {
        jsonRes(res, {
          code: 500,
          error: new Error('Workflow execution interrupted unexpectedly')
        });
      }
    }
  });

  // 仅当原子 removePendingJob 返回 true 且 CAS 确认释租由 HTTP 完成（或无租约）时才标失败，绝不覆写 Worker 已接管轮次。
  if (
    apiVersion === 'v1' &&
    outcome.kind === 'disconnected' &&
    outcome.cancelledBeforeStart &&
    (!leaseValue || leaseCancelledByHttp) &&
    preparedRound.shouldPersistChatRound &&
    preparedRound.shouldFinalizePreparedRound
  ) {
    await failChatRound({
      ...chatSource,
      chatId: saveChatId,
      responseChatItemId: finalResponseChatItemId,
      error: new Error('Client disconnected before workflow started')
    }).catch((error) => {
      logger.warn('Failed to mark cancelled v1 round as failed', { error });
    });
  }
};
