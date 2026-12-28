import { randomUUID } from 'node:crypto';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import type { WorkflowAppChatRunInput } from '@fastgpt/dal/redis/workflow/runPayload';
import type { NextApiRequest, NextApiResponse } from 'next';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum,
  STREAM_RESET_REQUEST_HEADER,
  STREAM_RESET_REQUEST_HEADER_ENABLED
} from '@fastgpt/global/core/chat/constants';
import type { ChatPublishSourceType } from '@fastgpt/global/core/chat/publishSource/type';
import type {
  AIChatItemValueItemType,
  ChatHistoryItemResType,
  HistoricalChatItemType,
  UserChatItemType
} from '@fastgpt/global/core/chat/type';
import { removeAIResponseCite } from '@fastgpt/global/core/chat/utils';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import {
  resolveAppApiKeySandboxUserId,
  resolveAppSandboxUserId,
  resolveShareSandboxUserId
} from '@fastgpt/service/core/ai/sandbox/utils/id';
import { translateApiMessage } from '@fastgpt/service/common/i18n/request';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { markProfileError } from '@fastgpt/service/common/profiling';
import { jsonRes } from '@fastgpt/service/common/response';
import { extractCurrentTraceCarrier } from '@fastgpt/service/common/tracing/client';
import { getChatItemResponseData } from '@fastgpt/service/core/chat/nodeResponseStorage';
import { formatInterruptAnswersAsUserContent } from '@fastgpt/service/core/chat/interrupt/service';
import type { PreChatRoundResult } from '@fastgpt/service/core/chat/utils/prepare';
import {
  exportAuthorizedManifest,
  stripPrivateFileUrlsForTransport
} from '@fastgpt/service/core/workflow/dispatch/context/file';
import {
  createWorkflowStreamResponseContext,
  type WorkflowStreamResponseContext
} from '@fastgpt/service/core/workflow/dispatch/context/streamResponse';
import type { WorkflowRunTransport } from '@fastgpt/service/core/workflow/transport';
import {
  createErrorFromWorkflowTransportPayload,
  sanitizeOutLinkError,
  sanitizeOutLinkErrorMessage,
  WORKFLOW_INTERRUPTED_I18N_MESSAGE,
  WorkflowServiceUnavailableError
} from '@fastgpt/service/core/workflow/transport/errors';
import {
  createTransportLeaseCallbacks,
  resolveZombieTimeoutRound,
  runWorkflowViaTransport,
  settleUnstartedPreparedRound,
  toTransportUserContent,
  writeZombieTimeoutStreamError,
  type WorkflowClientAbortTracker
} from '@fastgpt/service/core/workflow/transport/httpRunner';
import { resolveWorkflowRunAuthPolicy } from '@fastgpt/service/support/user/team/utils';
import { formatCompletionResponseContent } from '@/service/core/chat/utils';
import { filterWorkflowFinalResponseData } from './nodeResponse';

type BuildAppChatWorkflowRunInputParams = {
  apiVersion: 'v1' | 'v2';
  req: NextApiRequest;
  preparedRound: PreChatRoundResult;
  teamId: string;
  tmbId: string;
  uid: string;
  sandboxUserId?: string;
  runningAppId: string;
  versionId?: string;
  saveChatId: string;
  finalResponseChatItemId: string;
  stream: boolean;
  detail: boolean;
  showCite: boolean;
  showFullText?: boolean;
  canDownloadSource?: boolean;
  showRunningStatus: boolean;
  responseAllData: boolean;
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
  shouldGenerateTitle?: boolean;
  /** 可选覆盖流重置能力声明（缺省按请求头 `x-fastgpt-stream-reset` 判定，供 `/interrupt/submit` 冷附着显式透传）。 */
  supportsStreamReset?: boolean;
  originIp?: string;
  workflowUserQuestion: UserChatItemType;
  newHistories: HistoricalChatItemType[];
  chatMessages?: HistoricalChatItemType[];
  historyLimit: number;
  maxFileAmount: number;
  maxBytesPerFile: number;
  runtimeVariables: Record<string, unknown>;
  entryVariables: Record<string, unknown>;
  metadata?: Record<string, unknown>;
};

/** 构造已发布应用跨进程工作流运行载荷（`/completions` 与 `/interrupt/submit` 共享）。 */
export const buildAppChatWorkflowRunInput = (
  params: BuildAppChatWorkflowRunInputParams
): {
  runId: string;
  epoch: number;
  leaseValue?: string;
  acceptedInterruptIds: string[];
  runInput: WorkflowAppChatRunInput;
} => {
  const {
    apiVersion,
    req,
    preparedRound,
    teamId,
    tmbId,
    uid,
    sandboxUserId,
    runningAppId,
    versionId,
    saveChatId,
    finalResponseChatItemId,
    stream,
    detail,
    showCite,
    showFullText,
    canDownloadSource,
    showRunningStatus,
    responseAllData,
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
    shouldGenerateTitle = Boolean(preparedRound.shouldGenerateTitle),
    supportsStreamReset,
    originIp,
    workflowUserQuestion,
    newHistories,
    chatMessages = [],
    historyLimit,
    maxFileAmount,
    maxBytesPerFile,
    runtimeVariables,
    entryVariables,
    metadata
  } = params;
  const chatSource = { sourceType: ChatSourceTypeEnum.app, sourceId: runningAppId };

  const runId = preparedRound.runId || randomUUID();
  const epoch = preparedRound.epoch ?? 1;
  const leaseValue = preparedRound.getGenerationLeaseValue?.();
  const leaseRecovery = preparedRound.getGenerationLeaseRecovery?.();
  const hasStructuredInterruptAnswers = Boolean(
    preparedRound.answeringInterrupts?.some((item) => item.isStructuredAnswer)
  );
  const interruptAnswersPayload = hasStructuredInterruptAnswers
    ? preparedRound.answeringInterrupts!.map((item) => ({
        interruptId: item.entry.interruptId,
        ...(item.payload !== undefined ? { payload: item.payload } : {})
      }))
    : undefined;
  const authorizedFiles = exportAuthorizedManifest({
    query: workflowUserQuestion.value,
    histories: newHistories,
    variables: entryVariables,
    checkpoint: preparedRound.activeCheckpoint,
    interruptAnswers: interruptAnswersPayload,
    scope: { ...chatSource, uid, chatId: saveChatId }
  });
  const authorizedObjectKeys = new Set(
    authorizedFiles.filter((item) => item.sourceType === 'chatObject').map((item) => item.objectKey)
  );
  const sanitizedInterruptAnswers = interruptAnswersPayload
    ? stripPrivateFileUrlsForTransport(interruptAnswersPayload, authorizedObjectKeys)
    : undefined;
  // submit 续跑不落库新 Human 消息，跨进程文本副本直接基于已脱敏结构化答卷合成，防止文本副本残留私有文件 URL。
  const effectiveTransportUserQuestion =
    sanitizedInterruptAnswers && !preparedRound.shouldFinalizePreparedRound
      ? formatInterruptAnswersAsUserContent(sanitizedInterruptAnswers)
      : workflowUserQuestion;
  const apiKeyId =
    publishSource?.type === ChatSourceEnum.api && publishSource.id
      ? String(publishSource.id)
      : undefined;
  const resolvedSandboxUserId =
    sandboxUserId ??
    (shareId
      ? publishSource?.id
        ? resolveShareSandboxUserId({
            hasVerifiedMember: Boolean(hasVerifiedMember),
            tmbId,
            outLinkId: String(publishSource.id),
            uid
          })
        : undefined
      : apiKeyType === ApiKeyTypeEnum.app
        ? resolveAppApiKeySandboxUserId({ appId: runningAppId, customUid: outLinkUserId })
        : resolveAppSandboxUserId({ type: 'member', tmbId }));

  const resolvedSupportsStreamReset =
    supportsStreamReset ??
    (stream && req.headers[STREAM_RESET_REQUEST_HEADER] === STREAM_RESET_REQUEST_HEADER_ENABLED);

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
    ...(preparedRound.chatEpochArmed !== undefined
      ? { chatEpochArmed: preparedRound.chatEpochArmed }
      : {}),
    ...(resolvedSupportsStreamReset ? { supportsStreamReset: true } : {}),
    shouldGenerateTitle,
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
    ...(sanitizedInterruptAnswers ? { interruptAnswers: sanitizedInterruptAnswers } : {}),
    requestContext: {
      ...extractCurrentTraceCarrier(),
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
    userContent: toTransportUserContent(effectiveTransportUserQuestion, isPlugin),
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
    ...(showFullText !== undefined ? { showFullText } : {}),
    ...(canDownloadSource !== undefined ? { canDownloadSource } : {}),
    showRunningStatus: showRunningStatus ?? true,
    responseAllData: Boolean(responseAllData),
    workflowRetainDatasetCite,
    jsonRetainDatasetCite,
    authType,
    source,
    sourceName: sourceName || '',
    ...(preparedRound.publishSource ? { publishSource: preparedRound.publishSource } : {}),
    ...(shareId ? { shareId } : {}),
    ...(outLinkUserId ? { outLinkUid: outLinkUserId } : {}),
    ...(resolvedSandboxUserId ? { sandboxUserId: resolvedSandboxUserId } : {}),
    ...(apiKeyId ? { apiKeyId } : {}),
    variables: runtimeVariables,
    ...(isPlugin ? { pluginInputVariables: entryVariables } : {}),
    ...(metadata ? { metadata } : {})
  };

  return {
    runId,
    epoch,
    leaseValue,
    acceptedInterruptIds: sanitizedInterruptAnswers?.map((item) => item.interruptId) ?? [],
    runInput
  };
};

type RunAppChatCompletionsViaTransportParams = BuildAppChatWorkflowRunInputParams & {
  res: NextApiResponse;
  transport: WorkflowRunTransport;
  /** 可选由入口层同步创建的客户端断连追踪器（`/v1` 用于捕获前置异步期断连）。 */
  clientAbortTracker?: WorkflowClientAbortTracker;
  canReadModerationRecords: boolean;
  chatMessages: HistoricalChatItemType[];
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
export const runAppChatCompletionsViaTransport = async (
  params: RunAppChatCompletionsViaTransportParams
): Promise<void> => {
  const {
    apiVersion,
    req,
    res,
    transport,
    clientAbortTracker,
    preparedRound,
    teamId,
    runningAppId,
    saveChatId,
    finalResponseChatItemId,
    stream,
    detail,
    showCite,
    showFullText,
    canDownloadSource,
    showRunningStatus,
    responseAllData,
    canReadModerationRecords,
    jsonRetainDatasetCite,
    authType,
    shareId,
    isPlugin,
    getStreamResponseContext,
    setStreamResponseContext,
    setLeaseHandedOff,
    markRoundFinalized,
    releaseGenerationLeaseOnce
  } = params;
  const chatSource = { sourceType: ChatSourceTypeEnum.app, sourceId: runningAppId };
  const isOutLink = authType === AuthUserTypeEnum.outLink || Boolean(shareId);
  const toVisibleError = (error: unknown) => (isOutLink ? sanitizeOutLinkError(error) : error);

  const { runId, leaseValue, runInput } = buildAppChatWorkflowRunInput(params);

  const loadFlowResponses = () =>
    detail
      ? getChatItemResponseData({
          ...chatSource,
          chatId: saveChatId,
          chatItemDataId: finalResponseChatItemId
        })
      : Promise.resolve([] as ChatHistoryItemResType[]);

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
    if (finalError) markProfileError(finalError);
    const feResponseData = filterWorkflowFinalResponseData({
      responseData: rawFlowResponses,
      canReadModerationRecords,
      isPublicShare: isOutLink,
      responseAllData,
      responseDetail: showCite,
      showFullText,
      canDownloadSource,
      aiResponseValue: assistantResponses,
      isOutLink,
      isPlugin
    });
    const formattdResponse = formatCompletionResponseContent({
      responseContent: removeAIResponseCite(assistantResponses, jsonRetainDatasetCite),
      detail,
      includeLegacyType: apiVersion === 'v1'
    });
    await releaseGenerationLeaseOnce();

    const visibleFinalError =
      isOutLink && finalError !== undefined && finalError !== null
        ? sanitizeOutLinkErrorMessage(finalError)
        : finalError;

    res.json({
      ...(detail ? { responseData: feResponseData, newVariables } : {}),
      title: generatedTitle,
      error:
        typeof visibleFinalError === 'string'
          ? translateApiMessage(visibleFinalError, res)
          : visibleFinalError,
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

  await runWorkflowViaTransport({
    input: runInput,
    transport,
    stream,
    req,
    res,
    canReadModerationRecords: Boolean(canReadModerationRecords),
    clientAbortTracker,
    leaseTarget:
      preparedRound.shouldPersistChatRound && leaseValue
        ? { ...chatSource, chatId: saveChatId, roundToken: preparedRound.generationToken }
        : undefined,
    ...createTransportLeaseCallbacks({ preparedRound, leaseValue, setLeaseHandedOff }),
    onCancelUnstartedRound: async (cancelError) => {
      markRoundFinalized();
      await settleUnstartedPreparedRound({
        ...chatSource,
        chatId: saveChatId,
        responseChatItemId: finalResponseChatItemId,
        preparedRound,
        error: cancelError
      });
    },
    onStarted: async () => {
      await ensureStreamContext();
    },
    writeSseItem: (item) =>
      getStreamResponseContext()?.responseWrite({
        event: item.event as SseResponseEventEnum | undefined,
        data: item.data
      }),
    onDirtyStreamReset: async (dirtyError) => {
      markRoundFinalized();
      const ctx = await ensureStreamContext();
      ctx?.writeStreamError(dirtyError);
    },
    onTerminal: async ({ terminal, result, resultFetchError }) => {
      markRoundFinalized();

      if (stream) {
        const ctx = await ensureStreamContext();
        if (terminal.status === 'error') {
          ctx?.writeStreamError(
            toVisibleError(createErrorFromWorkflowTransportPayload(terminal.error))
          );
          return;
        }
        if (terminal.truncated) {
          ctx?.writeStreamError(
            new WorkflowServiceUnavailableError({
              reason: 'stream_truncated',
              message: 'Workflow stream output was truncated'
            })
          );
          return;
        }
        // 工作流节点软错误（HTTP 200 正常收尾但 workflowRuntimeSummary.errorText 非空）必须在 HTTP 进程 ALS 内标为失败。
        if (terminal.finalError) markProfileError(terminal.finalError);

        if (apiVersion === 'v1' && detail) {
          // `flowResponses` 不塞入 Redis Stream：持久化轮次由 HTTP 回查 DB，无持久化 `/v1` 回查 `wf:result:{runId}`。
          let rawFlowResponses: ChatHistoryItemResType[];
          let aiResponseValue: AIChatItemValueItemType[] | undefined;
          const isPublicShare = Boolean(shareId);
          const needCitedAiValue =
            (!responseAllData || isPublicShare) && showCite && showFullText === false;
          if (preparedRound.shouldPersistChatRound) {
            if (needCitedAiValue) {
              const [loadedFlowResponses, aiItem] = await Promise.all([
                loadFlowResponses(),
                injectRepo(ChatItemRepoToken).findByDataId({
                  ...chatSource,
                  chatId: saveChatId,
                  dataId: finalResponseChatItemId,
                  obj: ChatRoleEnum.AI,
                  fields: ['obj', 'value']
                })
              ]);
              rawFlowResponses = loadedFlowResponses;
              aiResponseValue =
                aiItem?.obj === ChatRoleEnum.AI && Array.isArray(aiItem.value)
                  ? (aiItem.value as AIChatItemValueItemType[])
                  : [];
            } else {
              rawFlowResponses = await loadFlowResponses();
            }
          } else {
            if (!result) {
              ctx?.writeStreamError(
                toVisibleError(resultFetchError ?? new Error(WORKFLOW_INTERRUPTED_I18N_MESSAGE))
              );
              return;
            }
            rawFlowResponses = (result.flowResponses ?? []) as ChatHistoryItemResType[];
            aiResponseValue = needCitedAiValue
              ? ((result.assistantResponses ?? []) as AIChatItemValueItemType[])
              : undefined;
          }

          const feResponseData = filterWorkflowFinalResponseData({
            responseData: rawFlowResponses,
            canReadModerationRecords,
            isPublicShare: isOutLink,
            responseAllData,
            responseDetail: showCite,
            showFullText,
            canDownloadSource,
            aiResponseValue,
            isOutLink,
            isPlugin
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
        throw toVisibleError(
          createErrorFromWorkflowTransportPayload(
            result?.error ?? terminal.error,
            result?.errorMessage || terminal.error?.message || 'Workflow failed'
          )
        );
      }

      if (!result) {
        // 严禁吞掉 wf:result 缺失/读错返回 200 空回答：持久化会话回源权威 DB，无持久化显式报错。
        if (preparedRound.shouldPersistChatRound) {
          const [aiItem, rawFlowResponses] = await Promise.all([
            injectRepo(ChatItemRepoToken).findByDataId({
              ...chatSource,
              chatId: saveChatId,
              dataId: finalResponseChatItemId,
              obj: ChatRoleEnum.AI,
              fields: ['dataId', 'obj', 'value', 'memories', 'customFeedbacks', 'errorMsg']
            }),
            loadFlowResponses()
          ]);
          const value =
            aiItem?.obj === ChatRoleEnum.AI && Array.isArray(aiItem.value) ? aiItem.value : [];
          if (aiItem?.obj === ChatRoleEnum.AI && (value.length > 0 || aiItem.errorMsg)) {
            if (aiItem.errorMsg && value.length === 0) {
              throw new Error(
                isOutLink ? sanitizeOutLinkErrorMessage(aiItem.errorMsg) : aiItem.errorMsg
              );
            }
            await writeJsonCompletion({
              assistantResponses: value as AIChatItemValueItemType[],
              rawFlowResponses
            });
            return;
          }
        }
        throw toVisibleError(resultFetchError ?? new Error(WORKFLOW_INTERRUPTED_I18N_MESSAGE));
      }

      const rawFlowResponses =
        result.flowResponses !== undefined
          ? (result.flowResponses as ChatHistoryItemResType[])
          : detail && preparedRound.shouldPersistChatRound
            ? await loadFlowResponses()
            : [];
      await writeJsonCompletion({
        assistantResponses: (result.assistantResponses ?? []) as AIChatItemValueItemType[],
        newVariables: result.newVariables ?? {},
        generatedTitle: result.generatedTitle,
        finalError: result.finalError,
        rawFlowResponses
      });
    },
    onZombieTimeout: async ({ epoch: liveEpoch }) => {
      markRoundFinalized();
      const recovery = await resolveZombieTimeoutRound({
        ...chatSource,
        chatId: saveChatId,
        responseChatItemId: finalResponseChatItemId,
        shouldPersistChatRound: preparedRound.shouldPersistChatRound,
        shouldFinalizePreparedRound: preparedRound.shouldFinalizePreparedRound,
        runId,
        epoch: liveEpoch
      });

      if (stream) {
        writeZombieTimeoutStreamError({ ctx: await ensureStreamContext(), recovery, isOutLink });
        return;
      }

      if (recovery.status === 'committed') {
        if (recovery.aiItem.errorMsg && recovery.aiItem.value.length === 0) {
          jsonRes(res, {
            code: 500,
            error: new Error(
              isOutLink
                ? sanitizeOutLinkErrorMessage(recovery.aiItem.errorMsg)
                : recovery.aiItem.errorMsg
            )
          });
          return;
        }
        await writeJsonCompletion({
          assistantResponses: recovery.aiItem.value as AIChatItemValueItemType[],
          rawFlowResponses: await loadFlowResponses()
        });
        return;
      }

      if (recovery.status === 'unknown') {
        jsonRes(res, {
          code: 503,
          error: new WorkflowServiceUnavailableError({
            reason: 'stream_truncated',
            message:
              'Workflow completion state is currently unknown; please refresh to verify the saved result.'
          })
        });
        return;
      }

      jsonRes(res, { code: 500, error: new Error(WORKFLOW_INTERRUPTED_I18N_MESSAGE) });
    }
  });
};
