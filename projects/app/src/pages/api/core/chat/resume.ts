import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { getChatGenerationLeaseState } from '@fastgpt/service/core/chat/generationLease';
import type { NextApiRequest, NextApiResponse } from 'next';
import {
  ResumeStreamParamsSchema,
  StreamNoNeedToBeResumeSchema,
  type StreamNoNeedToBeResumeType
} from '@fastgpt/global/openapi/core/ai/api';
import { NextAPI } from '@/service/middleware/entry';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  assertTestChatWriteAccess,
  authChatTargetCrud,
  isTestChatRecord
} from '@fastgpt/service/core/chat/auth';
import {
  ChatGenerateStatusEnum,
  ChatRoleEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import {
  SseResponseEventEnum,
  StreamResumeCompletedEvent,
  StreamResumePhaseEnum,
  StreamResumePhaseEvent,
  StreamResumeUnavailableEvent,
  StreamResumeUnavailableReasonEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import {
  getStreamResumeTtlSeconds,
  catchUpAllHistoryItems,
  _resume,
  getStreamResumeActiveState,
  getStreamResumeUnavailableState
} from '@fastgpt/service/core/chat/resume';
import type { WorkflowStreamTerminalPayload } from '@fastgpt/dal/redis/workflow/stream';
import { workflowRunStateStore } from '@fastgpt/dal/redis/workflow/runState';
import { getChatItemResponseData } from '@fastgpt/service/core/chat/nodeResponseStorage';
import {
  getWorkflowStreamMux,
  WORKFLOW_STREAM_OBSERVER_IDLE_TIMEOUT_MS
} from '@fastgpt/service/core/workflow/stream/mux';
import {
  createErrorFromWorkflowTransportPayload,
  sanitizeOutLinkError
} from '@fastgpt/service/core/workflow/transport/errors';
import { isApiHttpError } from '@fastgpt/service/common/http/apiError';
import { sseErrRes } from '@fastgpt/service/common/response';
import { filterWorkflowFinalResponseData } from '@/service/core/workflow/nodeResponse';
import { getChatItems } from '@fastgpt/service/core/chat/controller';
import { stripInternalInteractiveFields } from '@fastgpt/service/core/chat/interactiveCard';
import { reconcileTailPendingInterruptsWithCheckpoint } from '@fastgpt/service/core/chat/interrupt/service';
import { addPreviewUrlToChatItems } from '@fastgpt/service/core/chat/utils';
import { transformPreviewHistories } from '@/global/core/chat/utils';
import { sanitizeOutLinkChatHistoryItem } from '@/service/core/chat/publicHistory';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import {
  removeAIResponseCite,
  stripModerationRecordsFromNodeResponses
} from '@fastgpt/global/core/chat/utils';
import { stripInternalQuoteFieldsFromNodeResponses } from '@fastgpt/service/core/chat/responseProjection';
import { getChatItemValueType } from '@/service/core/chat/utils';
import { delay } from '@fastgpt/global/common/system/utils';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { translateApiMessage } from '@fastgpt/service/common/i18n/request';

const completedChatPageSize = 10;
const resumeUnavailablePollIntervalMs = 3000;
const resumeReadyInitialPollIntervalMs = 100;
const resumeReadyMidPollIntervalMs = 500;
const resumeGeneratingRequiresSseMessage = i18nT('common:api_error.resume_requires_sse');

const isResponseClosed = (res: NextApiResponse) =>
  !!(res.closed || res.writableEnded || res.destroyed);

const writeSseEvent = (res: NextApiResponse, event: string | undefined, data: string): boolean => {
  if (isResponseClosed(res)) return true;
  const chunk = event ? `event: ${event}\ndata: ${data}\n\n` : `data: ${data}\n\n`;
  return res.write(chunk) !== false;
};

const writeSseComment = (res: NextApiResponse, comment: string) => {
  if (isResponseClosed(res)) return;
  res.write(`: ${comment}\n\n`);
};

const getResumePollIntervalMs = (elapsedMs: number) =>
  elapsedMs < 2000
    ? resumeReadyInitialPollIntervalMs
    : elapsedMs < 10_000
      ? resumeReadyMidPollIntervalMs
      : resumeUnavailablePollIntervalMs;

const isInitialRoundEnded = (
  leaseState: { status: ChatGenerateStatusEnum; token?: string; runId?: string },
  expected: { token?: string; runId?: string }
) => {
  if (leaseState.status !== ChatGenerateStatusEnum.generating) return true;
  // 新版租约携带 runId：Worker 通过 updateToken CAS 接管租约时会换发 token 但保持 runId 不变，
  // 因此优先按 runId 判定是否换轮，避免误判为 roundChanged。
  if (expected.runId) {
    return leaseState.runId !== expected.runId;
  }
  return Boolean(expected.token && leaseState.token !== expected.token);
};

const writeResumeUnavailable = (
  res: NextApiResponse,
  data: Awaited<ReturnType<typeof getStreamResumeUnavailableState>>
) => {
  if (!data) return;
  writeSseEvent(res, StreamResumeUnavailableEvent, JSON.stringify({ reason: data.reason }));
};

const initSseResponse = (res: NextApiResponse) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
};

const shouldRespondWithSse = (req: NextApiRequest) => {
  const accept = req.headers?.accept;
  if (Array.isArray(accept)) {
    return accept.some((item) => item.includes('text/event-stream'));
  }
  return accept?.includes('text/event-stream') ?? false;
};

export const config = {
  api: {
    // 仅使用 query，无 body；关闭默认 body 解析以免干扰
    bodyParser: false
  }
};

// GET /api/core/chat/resume?chatId=xxx&appId=xxx 或 skillId=xxx（断线续传）
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { customUid, authProxy, chatId, sourceType, sourceId, outLinkAuthData } = parseApiInput({
    req,
    querySchema: ResumeStreamParamsSchema
  }).query;
  const respondWithSse = shouldRespondWithSse(req);

  const authRes = await authChatTargetCrud({
    customUid,
    authProxy,
    sourceType,
    sourceId,
    req,
    chatId,
    outLinkAuthData,
    authToken: true
  });
  assertTestChatWriteAccess({
    isTestChat: isTestChatRecord(authRes.chat),
    authType: authRes.authType,
    isProxy: authRes.isProxy,
    canWrite: authRes.canWrite
  });
  const { teamId, showCite = true, showFullText, canDownloadSource, canWrite = false } = authRes;
  const isOutLink = authRes.authType === AuthUserTypeEnum.outLink;
  const canReadModerationRecords = Boolean(canWrite);
  const resolvedSourceId = authRes.sourceId;

  const readLeaseState = () =>
    getChatGenerationLeaseState({
      sourceType,
      sourceId: resolvedSourceId,
      chatId
    });

  const assertChatExists = async () => {
    const exists = await injectRepo(ChatRepoToken).existsByScope({
      sourceType,
      sourceId: resolvedSourceId,
      chatId
    });
    if (!exists) {
      return Promise.reject(new Error('Chat not found'));
    }
  };

  const loadCompletedChat = async (): Promise<StreamNoNeedToBeResumeType> => {
    const [leaseState, appType] = await Promise.all([
      readLeaseState(),
      sourceType === ChatSourceTypeEnum.app
        ? authRes.app
          ? Promise.resolve(authRes.app.type)
          : injectRepo(AppRepoToken).findTypeById({ id: resolvedSourceId })
        : null
    ]);
    const isPlugin = appType === AppTypeEnum.workflowTool;
    const result = await getChatItems({
      sourceType,
      sourceId: resolvedSourceId,
      chatId,
      field:
        'obj value adminFeedback userGoodFeedback userBadFeedback time hideInUI durationSeconds errorMsg customFeedbacks isFeedbackRead deleteTime',
      limit: completedChatPageSize,
      nodeResponseMode: isPlugin ? 'full' : 'preview'
    });

    const publicHistories = await reconcileTailPendingInterruptsWithCheckpoint({
      sourceType,
      sourceId: resolvedSourceId,
      chatId,
      teamId,
      histories: stripInternalInteractiveFields(result.histories),
      hasMoreNext: result.hasMoreNext
    });

    const previewHistories = await addPreviewUrlToChatItems({
      histories: publicHistories,
      type: isPlugin ? 'workflowTool' : 'chatFlow'
    });
    const histories = isOutLink
      ? previewHistories.map((item) =>
          sanitizeOutLinkChatHistoryItem(item, {
            showCite,
            showFullText,
            canDownloadSource,
            isPlugin,
            showRunningStatus: authRes.showRunningStatus,
            showSkillReferences: authRes.showSkillReferences
          })
        )
      : previewHistories;

    const rawList = isPlugin ? histories : transformPreviewHistories(histories, showCite);
    const list = rawList.map((item) => {
      const chatItem = {
        ...item,
        // 已弃用的兼容别名；客户端聊天业务统一使用 dataId。
        id: item.dataId!
      };
      if (isPlugin && !showCite && chatItem.obj === ChatRoleEnum.AI) {
        chatItem.value = removeAIResponseCite(chatItem.value, false);
      }
      if (isPlugin) {
        chatItem.value = chatItem.value.map((value) => ({
          ...value,
          type: getChatItemValueType(value)
        }));
      }
      if (!isOutLink && chatItem.obj === ChatRoleEnum.AI && chatItem.responseData) {
        const stripped = stripInternalQuoteFieldsFromNodeResponses(chatItem.responseData);
        chatItem.responseData = !canReadModerationRecords
          ? stripModerationRecordsFromNodeResponses(stripped)
          : stripped;
      }
      return chatItem;
    });

    return StreamNoNeedToBeResumeSchema.parse({
      chatGenerateStatus: leaseState.status,
      hasBeenRead: true,
      records: {
        list,
        total: result.total,
        hasMorePrev: result.hasMorePrev,
        hasMoreNext: result.hasMoreNext
      }
    });
  };
  const findCompletedChat = () =>
    loadCompletedChat().catch((error) => {
      throw isOutLink ? sanitizeOutLinkError(error) : error;
    });

  const makeSureTheCompletedChatHasBeenRead = async () => {
    await injectRepo(ChatRepoToken).markAsRead({
      sourceType,
      sourceId: resolvedSourceId,
      chatId
    });
  };

  let sseInitialized = false;
  const startSseResponse = () => {
    initSseResponse(res);
    sseInitialized = true;
  };

  const writeCompletedChatAndDone = async (completedChat?: StreamNoNeedToBeResumeType) => {
    try {
      const payload =
        completedChat ?? (await makeSureTheCompletedChatHasBeenRead(), await findCompletedChat());
      writeSseEvent(res, StreamResumeCompletedEvent, JSON.stringify(payload));
      writeSseEvent(res, 'done', '[DONE]');
    } catch (error) {
      const visibleErr = isOutLink ? sanitizeOutLinkError(error) : error;
      if ((sseInitialized || res.headersSent) && !isResponseClosed(res)) {
        sseErrRes(res, visibleErr);
        return;
      }
      throw visibleErr;
    }
  };

  const pollUntil = async <T>({
    check,
    afterDelay,
    getIntervalMs = getResumePollIntervalMs,
    immediatePing = false
  }: {
    check: () => Promise<T | undefined>;
    afterDelay?: () => Promise<T | undefined>;
    getIntervalMs?: (elapsedMs: number) => number;
    immediatePing?: boolean;
  }): Promise<T | undefined> => {
    const startedAt = Date.now();
    const deadlineAt = startedAt + getStreamResumeTtlSeconds() * 1000;
    let lastPingAt = immediatePing ? 0 : startedAt;

    while (!isResponseClosed(res)) {
      const matched = await check();
      if (matched !== undefined) return matched;

      const now = Date.now();
      const remainingMs = deadlineAt - now;
      if (remainingMs <= 0) return;

      if (now - lastPingAt >= resumeUnavailablePollIntervalMs) {
        writeSseComment(res, 'ping');
        lastPingAt = now;
      }

      await delay(Math.min(getIntervalMs(now - startedAt), remainingMs));
      if (isResponseClosed(res)) return;

      if (afterDelay) {
        const after = await afterDelay();
        if (after !== undefined) return after;
      }
    }
  };

  type ActiveRunCheckResult =
    | { kind: 'active'; runId: string; epoch: number }
    | { kind: 'uncertain'; runId?: string }
    | { kind: 'inactive' };

  /**
   * 复核 DB 生成状态与 `wf:run` 权威状态机，防止租约因 `scheduled(E2)` 排队超时过期、
   * DB 或 Redis 瞬时读错导致 `/resume` 提前返回空白 AI 的 `resumeCompleted` 误报完成。
   */
  const checkActiveRunInDbAndRedis = async (
    expectedRunId?: string
  ): Promise<ActiveRunCheckResult> => {
    const chatRepo = injectRepo(ChatRepoToken);
    if (!chatRepo.findGenerationStateBySourceChatId) return { kind: 'inactive' };
    let genState: Awaited<ReturnType<typeof chatRepo.findGenerationStateBySourceChatId>>;
    try {
      genState = await chatRepo.findGenerationStateBySourceChatId({
        sourceType,
        sourceId: resolvedSourceId,
        chatId
      });
    } catch {
      // DAL I1：DB 瞬时读错绝不可降级为 null/inactive，返回 uncertain 保持 406 或等待轮询复核。
      return { kind: 'uncertain', ...(expectedRunId ? { runId: expectedRunId } : {}) };
    }
    if (!genState || genState.genFinalized !== false || !genState.genRunId) {
      return { kind: 'inactive' };
    }
    if (expectedRunId && genState.genRunId !== expectedRunId) {
      return { kind: 'inactive' };
    }
    try {
      const runState = await workflowRunStateStore.getState(genState.genRunId);
      if (runState?.phase === 'running' || runState?.phase === 'scheduled') {
        return {
          kind: 'active',
          runId: genState.genRunId,
          epoch: Math.max(1, runState.epoch)
        };
      }
      return { kind: 'inactive' };
    } catch {
      return { kind: 'uncertain', runId: genState.genRunId };
    }
  };

  await assertChatExists();
  const initialLease = await readLeaseState();
  const {
    status: chatGenerateStatus,
    token: leaseToken,
    runId: initialLeaseRunId,
    epoch: initialLeaseEpoch,
    streamResumeEnabled
  } = initialLease;

  let activeRunId = initialLeaseRunId;
  let activeEpoch = initialLeaseEpoch;
  let uncertainActiveRun = false;

  // Chat has been completed, no need to catch up history items and resume stream
  if (chatGenerateStatus !== ChatGenerateStatusEnum.generating) {
    const fallbackActiveRun = await checkActiveRunInDbAndRedis();
    if (fallbackActiveRun.kind === 'inactive') {
      await makeSureTheCompletedChatHasBeenRead();
      const completedChat = await findCompletedChat();

      if (!respondWithSse) {
        return completedChat;
      }

      startSseResponse();
      await writeCompletedChatAndDone(completedChat);
      res.end();
      return;
    }
    if (fallbackActiveRun.kind === 'active') {
      activeRunId = fallbackActiveRun.runId;
      activeEpoch = fallbackActiveRun.epoch;
    } else {
      activeRunId = fallbackActiveRun.runId;
      uncertainActiveRun = true;
    }
  }

  if (!respondWithSse) {
    res.status(406).json({
      code: 406,
      statusText: 'error',
      message: translateApiMessage(resumeGeneratingRequiresSseMessage, res),
      data: null
    });
    return;
  }

  startSseResponse();

  const isRoundInactive = async (expected: {
    token?: string;
    runId?: string;
  }): Promise<boolean> => {
    let leaseState: Awaited<ReturnType<typeof getChatGenerationLeaseState>>;
    try {
      leaseState = await getChatGenerationLeaseState({
        sourceType,
        sourceId: resolvedSourceId,
        chatId,
        fallbackOnError: false
      });
    } catch {
      // Redis 读租约瞬时失败按未知处理，继续轮询而非误判本轮已结束。
      return false;
    }
    if (!isInitialRoundEnded(leaseState, expected)) return false;
    return (await checkActiveRunInDbAndRedis(expected.runId)).kind === 'inactive';
  };

  // 合并收口非流式（stream=false）与不可续流（unavailableState）的等待释租回读路径：
  // 统一具名解绑 req.off('close')，超时且未关闭时写出 [DONE] 并必调 res.end() 防止 SSE 连接永久悬空。
  const waitLeaseReleaseAndComplete = async ({
    expected,
    unavailableState,
    pollIntervalMs,
    checkDbRunState = false
  }: {
    expected: { token?: string; runId?: string };
    unavailableState?: Awaited<ReturnType<typeof getStreamResumeUnavailableState>>;
    pollIntervalMs?: number;
    checkDbRunState?: boolean;
  }) => {
    const onClose = () => {
      res.end();
    };
    req.on('close', onClose);
    try {
      writeSseEvent(res, StreamResumePhaseEvent, StreamResumePhaseEnum.catchup);
      if (unavailableState) {
        writeResumeUnavailable(res, unavailableState);
      }
      const completed = await pollUntil({
        ...(pollIntervalMs !== undefined
          ? { getIntervalMs: () => pollIntervalMs, immediatePing: true }
          : {}),
        check: async () => {
          const ended = checkDbRunState
            ? await isRoundInactive(expected)
            : isInitialRoundEnded(await readLeaseState(), expected);
          return ended ? true : undefined;
        }
      });
      if (!isResponseClosed(res)) {
        if (completed) {
          await writeCompletedChatAndDone();
        } else {
          writeSseEvent(res, 'done', '[DONE]');
        }
        res.end();
      }
    } finally {
      req.off?.('close', onClose);
    }
  };

  if (uncertainActiveRun) {
    await waitLeaseReleaseAndComplete({
      expected: { runId: activeRunId, token: leaseToken },
      unavailableState: { reason: StreamResumeUnavailableReasonEnum.mirrorUnavailable },
      pollIntervalMs: resumeUnavailablePollIntervalMs,
      checkDbRunState: true
    });
    return;
  }

  // 非流式（stream=false）生成租约：不订阅空流，直接等待本轮租约释放后回读完整持久化记录推送。
  if (streamResumeEnabled === false) {
    await waitLeaseReleaseAndComplete({
      expected: { token: leaseToken, ...(activeRunId ? { runId: activeRunId } : {}) },
      checkDbRunState: true
    });
    return;
  }

  // 新版实时流路径：租约携带 runId（或由 DB + wf:run 恢复到活跃 runId）时先核对不可续流标记，再订阅进程单例 WorkflowStreamMux。
  if (activeRunId) {
    const runId = activeRunId;
    const unavailableState = await getStreamResumeUnavailableState({
      teamId,
      sourceType,
      sourceId: resolvedSourceId,
      chatId
    });
    // 严格校验 token 匹配（与传统分支 resume.ts:560 对齐）：避免无 token 的陈旧标记污染新轮次。
    if (unavailableState && (!leaseToken || unavailableState.token === leaseToken)) {
      await waitLeaseReleaseAndComplete({
        expected: { runId, token: leaseToken },
        unavailableState,
        pollIntervalMs: resumeUnavailablePollIntervalMs,
        checkDbRunState: true
      });
      return;
    }

    writeSseEvent(res, StreamResumePhaseEvent, StreamResumePhaseEnum.catchup);

    const streamEpoch = activeEpoch ?? 1;
    const finished = Promise.withResolvers<'terminal' | 'zombie' | 'overflow' | 'closed'>();
    let settled = false;
    let drainAttached = false;
    let pendingDrainResume = false;
    let terminalPayload: WorkflowStreamTerminalPayload | undefined;
    let subscription:
      | Awaited<ReturnType<ReturnType<typeof getWorkflowStreamMux>['subscribe']>>
      | undefined;

    const handleDrain = () => {
      drainAttached = false;
      if (subscription) {
        subscription.resume();
      } else {
        // 兼容未触发 onSubscription 的测试桩：待 subscribe() 返回句柄后立即补调 resume。
        pendingDrainResume = true;
      }
    };

    const attachDrainIfNeeded = () => {
      if (!drainAttached) {
        drainAttached = true;
        res.once('drain', handleDrain);
      }
    };

    const resolveOnce = (outcome: 'terminal' | 'zombie' | 'overflow' | 'closed') => {
      if (settled) return;
      settled = true;
      finished.resolve(outcome);
    };

    const handleReqClose = () => {
      resolveOnce('closed');
      void subscription?.unsubscribe().catch(() => undefined);
      if (!isResponseClosed(res)) {
        res.end();
      }
    };
    req.on('close', handleReqClose);
    // 10s 定时注释心跳，防止长耗时节点静默期或代次切换间隙被代理/网关提前断开 `/resume` 长连接。
    const resumePingTimer = setInterval(() => {
      if (isResponseClosed(res)) return;
      writeSseComment(res, 'ping');
    }, 10_000);
    resumePingTimer.unref?.();

    try {
      const sub = await getWorkflowStreamMux().subscribe({
        runId,
        epoch: streamEpoch,
        canReadModerationRecords,
        supportsStreamReset: true,
        idleTimeoutMs: WORKFLOW_STREAM_OBSERVER_IDLE_TIMEOUT_MS,
        onSubscription: (handle) => {
          subscription = handle;
          if (pendingDrainResume) {
            pendingDrainResume = false;
            handle.resume();
          }
        },
        checkLeaseAlive: async () => {
          const current = await getChatGenerationLeaseState({
            sourceType,
            sourceId: resolvedSourceId,
            chatId,
            fallbackOnError: false
          });
          if (!isInitialRoundEnded(current, { runId })) {
            return true;
          }
          // 透传 Redis 读异常由 Mux 视为未知并延后复检，不把瞬时网络错误误判为 run 已结束。
          const runState = await workflowRunStateStore.getState(runId);
          return runState?.phase === 'running' || runState?.phase === 'scheduled';
        },
        onCatchupComplete: ({ reachedTerminal }) => {
          if (!reachedTerminal && !isResponseClosed(res)) {
            if (!writeSseEvent(res, StreamResumePhaseEvent, StreamResumePhaseEnum.live)) {
              attachDrainIfNeeded();
              return false;
            }
          }
          return true;
        },
        onFrame: (frame) => {
          if (isResponseClosed(res)) {
            resolveOnce('closed');
            return true;
          }
          if (frame.kind === 'sse') {
            let backpressured = false;
            for (const item of frame.payload.items) {
              if (!writeSseEvent(res, item.event, item.data)) {
                backpressured = true;
              }
            }
            if (backpressured) {
              attachDrainIfNeeded();
              return false;
            }
            return true;
          }
          if (frame.kind === 'terminal') {
            terminalPayload = frame.payload;
            resolveOnce('terminal');
          }
          return true;
        },
        onZombieTimeout: () => {
          resolveOnce('zombie');
        },
        onGap: () => {
          resolveOnce('overflow');
        },
        onOverflow: () => {
          resolveOnce('overflow');
        },
        onError: () => {
          resolveOnce('zombie');
        }
      });

      if (settled) {
        await sub.unsubscribe().catch(() => undefined);
      } else {
        subscription = sub;
        if (pendingDrainResume) {
          pendingDrainResume = false;
          sub.resume();
        }
      }

      const outcome = await finished.promise;
      if (!isResponseClosed(res)) {
        const isTruncatedNonErrorTerminal =
          outcome === 'terminal' &&
          terminalPayload &&
          terminalPayload.status !== 'error' &&
          Boolean(terminalPayload.truncated);

        if (outcome === 'overflow' || isTruncatedNonErrorTerminal) {
          // 慢客户端背压溢出、流截断或帧序断档：绝不可静默发 [DONE] 让前端把半截回答当成完结，
          // 改为下发不可续流提示并等待本轮释租后回读完整持久化记录推送给前端。
          writeResumeUnavailable(res, {
            reason: StreamResumeUnavailableReasonEnum.mirrorUnavailable,
            ...(leaseToken ? { token: leaseToken } : {})
          });
          const completed = await pollUntil({
            getIntervalMs: () => resumeUnavailablePollIntervalMs,
            immediatePing: true,
            check: async () =>
              (await isRoundInactive({ runId, token: leaseToken })) ? true : undefined
          });
          if (!isResponseClosed(res)) {
            if (completed) {
              await writeCompletedChatAndDone();
            } else {
              writeSseEvent(res, 'done', '[DONE]');
            }
          }
        } else if (outcome === 'terminal' && terminalPayload) {
          if (terminalPayload.status === 'error') {
            // 统一经 sseErrRes / processError / translateApiMessage 脱敏与翻译后输出，严禁向访客裸露原始错误文本。
            const terminalErr = createErrorFromWorkflowTransportPayload(
              terminalPayload.error,
              'Workflow execution failed'
            );
            sseErrRes(res, isOutLink ? sanitizeOutLinkError(terminalErr) : terminalErr);
          } else {
            // `/v1` `detail=true` 的 `flowResponses` 不塞入 Redis Stream，终态在此回查 DB 按订阅者权限裁剪补发。
            let backfillFailed = false;
            if (terminalPayload.shouldBackfillFlowResponses && terminalPayload.responseChatItemId) {
              let rawFlowResponses: Awaited<ReturnType<typeof getChatItemResponseData>> = [];
              let appType: AppTypeEnum | null = null;
              let aiValueItem: { value?: unknown[] } | null = null;
              try {
                [rawFlowResponses, appType, aiValueItem] = await Promise.all([
                  getChatItemResponseData({
                    sourceType,
                    sourceId: resolvedSourceId,
                    chatId,
                    chatItemDataId: terminalPayload.responseChatItemId
                  }),
                  sourceType === ChatSourceTypeEnum.app
                    ? authRes.app
                      ? Promise.resolve(authRes.app.type)
                      : injectRepo(AppRepoToken)
                          .findTypeById({ id: resolvedSourceId })
                          .catch(() => null)
                    : Promise.resolve(null),
                  isOutLink && showCite && showFullText === false
                    ? injectRepo(ChatItemRepoToken)
                        .findByDataId({
                          sourceType,
                          sourceId: resolvedSourceId,
                          chatId,
                          dataId: terminalPayload.responseChatItemId,
                          obj: ChatRoleEnum.AI,
                          includeDeleted: true,
                          fields: ['obj', 'value']
                        })
                        .catch(() => null)
                    : Promise.resolve(null)
                ]);
              } catch (error) {
                if (isApiHttpError(error)) {
                  sseErrRes(res, isOutLink ? sanitizeOutLinkError(error) : error);
                  backfillFailed = true;
                } else {
                  rawFlowResponses = [];
                  appType = null;
                }
              }
              if (!backfillFailed) {
                const isPlugin = appType === AppTypeEnum.workflowTool;
                const feResponseData = filterWorkflowFinalResponseData({
                  responseData: rawFlowResponses,
                  canReadModerationRecords,
                  responseAllData: !isOutLink,
                  responseDetail: showCite,
                  isOutLink,
                  isPlugin,
                  ...(isOutLink
                    ? {
                        showFullText,
                        canDownloadSource,
                        ...(showFullText === false
                          ? { aiResponseValue: aiValueItem?.value ?? [] }
                          : {})
                      }
                    : {})
                });
                writeSseEvent(
                  res,
                  SseResponseEventEnum.flowResponses,
                  JSON.stringify(feResponseData)
                );
              }
            }
            if (!backfillFailed) {
              writeSseEvent(
                res,
                terminalPayload.doneEvent || SseResponseEventEnum.answer,
                '[DONE]'
              );
            }
          }

          // 终止帧已写出：确认本轮生成租约已释放或换轮后再关连接，防客户端立即续聊撞 409。
          await pollUntil({
            check: async () =>
              isInitialRoundEnded(await readLeaseState(), { runId }) ? true : undefined
          });
        } else if (outcome === 'zombie') {
          // 护栏 ③ 兜底：若 DB + wf:run 确认本轮仍在运行/排队（如租约过期或 Stream Redis 瞬时异常），
          // 严禁误发空 AI 的 resumeCompleted，转入不可续流等待直至本轮权威结束再回读持久化记录。
          const activeAfterZombie = await checkActiveRunInDbAndRedis(runId);
          if (activeAfterZombie.kind !== 'inactive') {
            writeResumeUnavailable(res, {
              reason: StreamResumeUnavailableReasonEnum.mirrorUnavailable,
              ...(leaseToken ? { token: leaseToken } : {})
            });
            const completed = await pollUntil({
              getIntervalMs: () => resumeUnavailablePollIntervalMs,
              immediatePing: true,
              check: async () =>
                (await isRoundInactive({ runId, token: leaseToken })) ? true : undefined
            });
            if (!isResponseClosed(res)) {
              if (completed) {
                await writeCompletedChatAndDone();
              } else {
                writeSseEvent(res, 'done', '[DONE]');
              }
            }
          } else {
            await writeCompletedChatAndDone();
          }
        }
      }
    } finally {
      clearInterval(resumePingTimer);
      req.off?.('close', handleReqClose);
      if (drainAttached) {
        res.off?.('drain', handleDrain);
      }
      await subscription?.unsubscribe().catch(() => undefined);
    }

    if (!isResponseClosed(res)) {
      res.end();
    }
    return;
  }

  // ==================== 滚动升级过渡兼容：旧格式 lease（无 runId）只读回退 ====================
  req.on('close', () => {
    res.end();
  });

  writeSseEvent(res, StreamResumePhaseEvent, StreamResumePhaseEnum.catchup);

  const mirrorState = (await pollUntil<
    | { kind: 'ready' }
    | {
        kind: 'unavailable';
        state: NonNullable<Awaited<ReturnType<typeof getStreamResumeUnavailableState>>>;
      }
    | { kind: 'completed' }
  >({
    check: async () => {
      const [unavailableState, activeState] = await Promise.all([
        getStreamResumeUnavailableState({
          teamId,
          sourceType,
          sourceId: resolvedSourceId,
          chatId
        }),
        getStreamResumeActiveState({
          teamId,
          sourceType,
          sourceId: resolvedSourceId,
          chatId
        })
      ]);

      if (unavailableState && (!leaseToken || unavailableState.token === leaseToken)) {
        return { kind: 'unavailable', state: unavailableState };
      }

      if (!leaseToken || activeState?.token === leaseToken) {
        return { kind: 'ready' };
      }
    },
    afterDelay: async () => {
      if (isInitialRoundEnded(await readLeaseState(), { token: leaseToken })) {
        return { kind: 'completed' };
      }
    }
  })) ?? { kind: 'timeout' as const };

  if (mirrorState.kind === 'unavailable') {
    writeResumeUnavailable(res, mirrorState.state);
    const completed = await pollUntil({
      getIntervalMs: () => resumeUnavailablePollIntervalMs,
      immediatePing: true,
      check: async () =>
        isInitialRoundEnded(await readLeaseState(), { token: leaseToken }) ? true : undefined
    });
    if (completed) {
      await writeCompletedChatAndDone();
    } else {
      writeSseEvent(res, 'done', '[DONE]');
    }
    res.end();
    return;
  }

  if (mirrorState.kind === 'completed') {
    await writeCompletedChatAndDone();
    res.end();
    return;
  }

  if (mirrorState.kind === 'timeout') {
    res.end();
    return;
  }

  const catchUpResult = await catchUpAllHistoryItems({
    res,
    teamId,
    sourceType,
    sourceId: resolvedSourceId,
    chatId,
    expectedLeaseToken: leaseToken,
    canReadModerationRecords
  });

  let roundChanged = catchUpResult.roundChanged;
  let reachedTerminalEvent = catchUpResult.reachedTerminalEvent;
  if (!roundChanged && !reachedTerminalEvent && !isResponseClosed(res)) {
    writeSseEvent(res, StreamResumePhaseEvent, StreamResumePhaseEnum.live);
    const resumeResult = await _resume({
      res,
      teamId,
      sourceType,
      sourceId: resolvedSourceId,
      chatId,
      cursor: catchUpResult.cursor,
      expectedLeaseToken: leaseToken,
      canReadModerationRecords
    });
    roundChanged = resumeResult.roundChanged;
    reachedTerminalEvent = resumeResult.reachedTerminalEvent;
  }

  if (!isResponseClosed(res)) {
    if (reachedTerminalEvent) {
      if (leaseToken) {
        await pollUntil({
          check: async () =>
            isInitialRoundEnded(await readLeaseState(), { token: leaseToken }) ? true : undefined
        });
      }
    } else if (roundChanged || isInitialRoundEnded(await readLeaseState(), { token: leaseToken })) {
      await writeCompletedChatAndDone();
    }
  }
  res.end();
}

export default NextAPI(handler);
