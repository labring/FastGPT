import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { getChatGenerationLeaseState } from '@fastgpt/service/core/chat/generationLease';
import type { NextApiRequest, NextApiResponse } from 'next';
import {
  ResumeStreamParamsSchema,
  StreamNoNeedToBeResumeSchema,
  type StreamNoNeedToBeResumeType
} from '@fastgpt/global/openapi/core/ai/api';
import { NextAPI } from '@/service/middleware/entry';
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import {
  ChatGenerateStatusEnum,
  ChatRoleEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import {
  StreamResumeCompletedEvent,
  StreamResumePhaseEnum,
  StreamResumePhaseEvent,
  StreamResumeUnavailableEvent
} from '@fastgpt/global/core/workflow/runtime/constants';
import {
  getStreamResumeTtlSeconds,
  catchUpAllHistoryItems,
  _resume,
  getStreamResumeActiveState,
  getStreamResumeUnavailableState
} from '@fastgpt/service/core/chat/resume';
import { getChatItems } from '@fastgpt/service/core/chat/controller';
import { reconcilePendingInteractiveCards } from '@fastgpt/service/core/chat/interactiveCard';
import { workflowCheckpointService } from '@fastgpt/service/core/workflow/checkpoint/service';
import { addPreviewUrlToChatItems } from '@fastgpt/service/core/chat/utils';
import {
  sanitizeOutLinkChatHistoryItem,
  transformPreviewHistories
} from '@/global/core/chat/utils';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import {
  removeAIResponseCite,
  stripModerationRecordsFromNodeResponses
} from '@fastgpt/global/core/chat/utils';
import { getChatItemValueType } from '@/service/core/chat/utils';
import { delay } from '@fastgpt/global/common/system/utils';
import { buildChatSourceQuery } from '@fastgpt/service/core/chat/source';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { translateApiMessage } from '@fastgpt/service/common/i18n/request';

const completedChatPageSize = 10;
const resumeUnavailablePollIntervalMs = 3000;
const resumeReadyInitialPollIntervalMs = 100;
const resumeReadyMidPollIntervalMs = 500;
const resumeGeneratingRequiresSseMessage = i18nT('common:api_error.resume_requires_sse');

const isResponseClosed = (res: NextApiResponse) =>
  !!(res.closed || res.writableEnded || res.destroyed);

const writeSseEvent = (res: NextApiResponse, event: string, data: string) => {
  if (isResponseClosed(res)) return;
  res.write(`event: ${event}\ndata: ${data}\n\n`);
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
  leaseState: { status: ChatGenerateStatusEnum; token?: string },
  initialLeaseToken?: string
) =>
  leaseState.status !== ChatGenerateStatusEnum.generating ||
  Boolean(initialLeaseToken && leaseState.token !== initialLeaseToken);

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
  const { teamId, showCite = true, canWrite = false } = authRes;
  const isOutLink = authRes.authType === AuthUserTypeEnum.outLink;
  const canReadModerationRecords = Boolean(canWrite);
  const resolvedSourceId = authRes.sourceId;

  const readLeaseState = () =>
    // 恢复沿用默认空闲降级：读取异常可能提前结束当前连接，后台任务仍可继续执行。
    // Redis 恢复正常且原任务 lease 仍有效时，后续发送会被 chatIsGenerating 拦截；
    // 启用自动恢复的客户端会保留输入、刷新记录并重新恢复原任务。持续 Redis 故障仍按降级处理。
    getChatGenerationLeaseState({
      sourceType,
      sourceId: resolvedSourceId,
      chatId
    });

  const assertChatExists = async () => {
    const chat = await MongoChat.findOne(
      { chatId, ...buildChatSourceQuery({ sourceType, sourceId: resolvedSourceId }) },
      { _id: 1 }
    ).lean();
    if (!chat) {
      return Promise.reject(new Error('Chat not found'));
    }
  };

  const findCompletedChat = async (): Promise<StreamNoNeedToBeResumeType> => {
    const [leaseState, app] = await Promise.all([
      readLeaseState(),
      sourceType === ChatSourceTypeEnum.app
        ? (authRes.app ?? MongoApp.findById(resolvedSourceId, 'type').lean())
        : null
    ]);
    const isPlugin = app?.type === AppTypeEnum.workflowTool;
    const result = await getChatItems({
      sourceType,
      sourceId: resolvedSourceId,
      chatId,
      field:
        'obj value adminFeedback userGoodFeedback userBadFeedback time hideInUI durationSeconds errorMsg customFeedbacks isFeedbackRead deleteTime',
      limit: completedChatPageSize,
      nodeResponseMode: isPlugin ? 'full' : 'preview'
    });

    const reconciledHistories = await reconcilePendingInteractiveCards({
      histories: result.histories,
      hasMoreNext: result.hasMoreNext,
      loadActiveInterruptId: () =>
        workflowCheckpointService.findActiveHeadInterruptIdByChat({
          sourceType,
          sourceId: resolvedSourceId,
          chatId
        })
    });

    const previewHistories = await addPreviewUrlToChatItems({
      histories: reconciledHistories,
      type: isPlugin ? 'workflowTool' : 'chatFlow'
    });
    const histories =
      isOutLink && !isPlugin
        ? previewHistories.map((item) => sanitizeOutLinkChatHistoryItem(item, showCite))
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
      if (!canReadModerationRecords && chatItem.obj === ChatRoleEnum.AI && chatItem.responseData) {
        chatItem.responseData = stripModerationRecordsFromNodeResponses(chatItem.responseData);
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

  const makeSureTheCompletedChatHasBeenRead = async () => {
    await MongoChat.updateOne(
      { ...buildChatSourceQuery({ sourceType, sourceId: resolvedSourceId }), chatId },
      { $set: { hasBeenRead: true } }
    );
  };

  const writeCompletedChatAndDone = async (completedChat?: StreamNoNeedToBeResumeType) => {
    const payload =
      completedChat ?? (await makeSureTheCompletedChatHasBeenRead(), await findCompletedChat());
    writeSseEvent(res, StreamResumeCompletedEvent, JSON.stringify(payload));
    writeSseEvent(res, 'done', '[DONE]');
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

  await assertChatExists();
  const { status: chatGenerateStatus, token: leaseToken } = await readLeaseState();

  // Chat has been completed, no need to catch up history items and resume stream
  if (chatGenerateStatus !== ChatGenerateStatusEnum.generating) {
    await makeSureTheCompletedChatHasBeenRead();
    const completedChat = await findCompletedChat();

    if (!respondWithSse) {
      return completedChat;
    }

    initSseResponse(res);
    await writeCompletedChatAndDone(completedChat);
    res.end();
    return;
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

  initSseResponse(res);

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

      // 读侧严格核对镜像归属与建连时的租约 token 一致，避免未就绪或旧缓存被误回放。
      if (!leaseToken || activeState?.token === leaseToken) {
        return { kind: 'ready' };
      }
    },
    afterDelay: async () => {
      // 固定初始轮次：租约结束或已切换为新一轮，说明本轮已完成，直接回读持久化结果结束恢复。
      if (isInitialRoundEnded(await readLeaseState(), leaseToken)) {
        return { kind: 'completed' };
      }
    }
  })) ?? { kind: 'timeout' as const };

  if (mirrorState.kind === 'unavailable') {
    writeResumeUnavailable(res, mirrorState.state);
    const completedChat = await pollUntil({
      getIntervalMs: () => resumeUnavailablePollIntervalMs,
      immediatePing: true,
      check: async () => {
        if (isInitialRoundEnded(await readLeaseState(), leaseToken)) {
          await makeSureTheCompletedChatHasBeenRead();
          return findCompletedChat();
        }
      }
    });
    if (completedChat) {
      await writeCompletedChatAndDone(completedChat);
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
      // 同轮终止帧已写入流，等待该轮生成租约释放或换轮后再关闭连接，
      // 避免客户端按恢复流 HTTP EOF 判定结束后立即续聊命中上一轮租约（409）。
      if (leaseToken) {
        await pollUntil({
          check: async () =>
            isInitialRoundEnded(await readLeaseState(), leaseToken) ? true : undefined
        });
      }
    } else if (roundChanged || isInitialRoundEnded(await readLeaseState(), leaseToken)) {
      // 进程退出或连接存续期间发生换轮时，不再继续转发异轮流帧，补齐持久化记录并结束本次恢复。
      await writeCompletedChatAndDone();
    }
  }
  res.end();
}

export default NextAPI(handler);
