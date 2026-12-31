import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { NextApiRequest, NextApiResponse } from 'next';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import type { ChatCheckpointActiveRun } from '@fastgpt/dal/db/repos/chatCheckpoint/repo.type';
import { assertChatPublishSource } from '@fastgpt/service/core/chat/publishSource/utils';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { UserError } from '@fastgpt/global/common/error/utils';
import { delay } from '@fastgpt/global/common/system/utils';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  ChatGenerateStatusEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { ChatEntryModerationError } from '@fastgpt/global/core/chat/error';
import type { UserChatItemType } from '@fastgpt/global/core/chat/type';
import { isModerationBlockErrorMessage } from '@fastgpt/global/core/plugin/moderation/constants';
import { CHAT_TEST_DRAFT_RESUME_REQUIRED_ERROR } from '@fastgpt/global/core/workflow/checkpoint/type';
import { StreamResumeUnavailableReasonEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { getMaxHistoryLimitFromNodes } from '@fastgpt/global/core/workflow/runtime/utils';
import { getInteractiveContinuationMode } from '@fastgpt/global/core/workflow/template/system/interactive/constants';
import {
  SubmitChatInterruptBodySchema,
  SubmitChatInterruptResponseSchema,
  type SubmitChatInterruptResponse
} from '@fastgpt/global/openapi/core/chat/interrupt/api';
import { LimitTypeEnum, teamFrequencyLimit } from '@fastgpt/service/common/api/frequencyLimit';
import { getIpFromRequest } from '@fastgpt/service/common/geo';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';
import { jsonRes } from '@fastgpt/service/common/response';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import { getWorkflowToolInputsFromStoreNodes } from '@fastgpt/global/core/app/tool/workflowTool/utils';
import { mergeChatRequestVariables } from '@fastgpt/service/core/chat/utils';
import { assertChatInterruptWriteAccess, isTestChatRecord } from '@fastgpt/service/core/chat/auth';
import { getChatItems } from '@fastgpt/service/core/chat/controller';
import {
  createGenerationLeaseReleaser,
  getChatGenerationLeaseState
} from '@fastgpt/service/core/chat/generationLease';
import { formatInterruptAnswersAsUserContent } from '@fastgpt/service/core/chat/interrupt/service';
import { setStreamResumeUnavailableState } from '@fastgpt/service/core/chat/resume';
import { shouldWorkflowStop } from '@fastgpt/service/core/chat/stop';
import { preChatRound, type PreChatRoundResult } from '@fastgpt/service/core/chat/utils/prepare';
import { checkEntryModeration } from '@fastgpt/service/core/plugin/moderation/entry';
import {
  matchAndValidateInterruptAnswers,
  WORKFLOW_INTERRUPT_EXPIRED_ERROR
} from '@fastgpt/service/core/workflow/checkpoint/service';
import {
  exportAuthorizedManifest,
  stripPrivateFileUrlsForTransport
} from '@fastgpt/service/core/workflow/dispatch/context/file';
import {
  notifyWorkflowCommandWake,
  probeWorkflowCommandSubscribers
} from '@fastgpt/service/core/workflow/interrupt/hotChannel';
import {
  getWorkflowRunTransport,
  startLocalFallbackWorkflowRun
} from '@fastgpt/service/core/workflow/transport';
import { isWorkflowServiceUnavailableError } from '@fastgpt/service/core/workflow/transport/errors';
import {
  assertWorkflowInputWithinTransportLimit,
  toTransportUserContent
} from '@fastgpt/service/core/workflow/transport/httpRunner';
import {
  getWorkflowFileLimits,
  prepareWorkflowFileQuery
} from '@fastgpt/service/core/workflow/utils/fileLimits';
import { NextAPI } from '@/service/middleware/entry';
import { buildAppChatWorkflowRunInput } from '@/service/core/workflow/completionsTransport';
import { getWorkflowDatasetCiteRetention } from '@/service/core/workflow/nodeResponse';
import { ensureAppWorkflowLoopbackRegistered } from '@/service/core/workflow/realtimeWorker';
import {
  authChatCompletionHeaderRequest,
  authShareChatRequest
} from '@/service/support/permission/auth/chatCompletion';

const HANDOFF_WAIT_MAX_MS = 3_000;
const HANDOFF_WAIT_STEP_MS = 100;

/**
 * 统一提交一个或多个交互卡片答案（DB 单真相源 Durable Inbox + 热冷原子路由）：
 * - 热路径：若当前会话正在运行且 `chat_checkpoints.activeRun` 与在途 `runId` 匹配，经格式校验、文件归属脱敏与
 *   Entry Guard 审核后通过单文档版本 CAS 原子写入 `activeRun.queuedAnswers`，再发 0-状态 Redis 门铃唤醒在途 Worker；
 * - 临界交接：若在途 Worker 正处于启动初始化或封口落库交接窗口，有界等待 `activeRun` 就绪或租约释放；
 * - 冷路径：持 lease 校验断点与版本漂移后入队新 Worker，返回 `streamMode: 'attach'` 由客户端挂载 `GET /api/core/chat/resume`。
 */
async function handler(
  req: NextApiRequest,
  res: NextApiResponse
): Promise<SubmitChatInterruptResponse | void> {
  ensureAppWorkflowLoopbackRegistered();
  const transport = getWorkflowRunTransport();
  const body = parseApiInput({ req, bodySchema: SubmitChatInterruptBodySchema }).body;
  const {
    sourceId: requestedSourceId,
    chatId,
    answers,
    outLinkAuthData,
    customUid,
    authProxy,
    detail,
    retainDatasetCite,
    metadata
  } = body;
  let { variables = {} } = body;

  const shareId = outLinkAuthData?.shareId;
  const outLinkUid = outLinkAuthData?.outLinkUid;
  const originIp = getIpFromRequest(req);
  // 先行脱敏私有文件临时 URL，确保分享鉴权预览与后续跨进程文本副本不携带原始私有签名地址。
  const previewSanitizedAnswers = stripPrivateFileUrlsForTransport(answers);
  const synthesizedUserContent = formatInterruptAnswersAsUserContent(previewSanitizedAnswers);

  let preparedRound: PreChatRoundResult | undefined;
  let leaseHandedOff = false;
  const releaseGenerationLeaseOnce = createGenerationLeaseReleaser(() =>
    leaseHandedOff
      ? undefined
      : async () => {
          if (preparedRound?.releaseGenerationLeaseIfOwned) {
            await preparedRound.releaseGenerationLeaseIfOwned();
          } else {
            await preparedRound?.releaseGenerationLease?.();
          }
        }
  );

  try {
    const {
      teamId,
      tmbId,
      app,
      showCite,
      showFullText,
      canDownloadSource,
      authType,
      apiKeyType,
      isRoot,
      isProxy,
      sourceName,
      publishSource,
      responseAllData,
      canReadModerationRecords,
      outLinkUserId = customUid,
      hasVerifiedMember,
      isAnonymousVisitor,
      showRunningStatus,
      chat: authChat,
      isTestChat,
      canWrite
    } = await (async () => {
      if (shareId && outLinkUid) {
        if (authProxy) {
          return Promise.reject(ChatErrEnum.unAuthChat);
        }
        return authShareChatRequest({
          req,
          shareId,
          outLinkUid,
          chatId,
          requestedSourceId,
          question: '',
          // 仅在过期/配额/QPM 校验通过且配置 hookUrl 时按需执行：
          // 先核验 chat 存在性、teamId、publishSource 及 outLinkUid 归属，未通过直接拒绝或 fail-closed 返回空串，
          // 严禁拿未鉴权 chatId 查主库断点或将敏感答案拼入 question 外发 /shareAuth/start。
          resolveQuestion: async ({
            appId: verifiedAppId,
            teamId: verifiedTeamId,
            publishSource: verifiedPublishSource,
            outLinkUid: verifiedOutLinkUid,
            hasVerifiedMember: verifiedMember
          }) => {
            if (requestedSourceId && requestedSourceId !== verifiedAppId) {
              throw ChatErrEnum.unAuthChat;
            }
            const existingChat = await injectRepo(ChatRepoToken).findAuthCheckBySourceChatId({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: verifiedAppId,
              chatId
            });
            if (!existingChat) {
              return '';
            }
            if (String(existingChat.teamId) !== verifiedTeamId) {
              throw ChatErrEnum.unAuthChat;
            }
            assertChatPublishSource({
              previous: existingChat.publishSource,
              current: verifiedPublishSource
            });
            if (existingChat.outLinkUid !== verifiedOutLinkUid) {
              if (verifiedMember) {
                throw ChatErrEnum.unAuthChat;
              }
              return '';
            }
            const checkpoint = await injectRepo(ChatCheckpointRepoToken).findByChat({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: verifiedAppId,
              chatId,
              teamId: verifiedTeamId
            });
            const entriesById = new Map(
              [
                ...(checkpoint?.pendingInterrupts ?? []),
                ...(checkpoint?.activeRun?.activeInterrupts ?? [])
              ].map((entry) => [entry.interruptId, entry] as const)
            );
            const safeMatchedAnswers = previewSanitizedAnswers.flatMap((answer) => {
              const entry = entriesById.get(answer.interruptId.trim());
              return entry ? [{ ...answer, entry }] : [];
            });
            return (
              formatInterruptAnswersAsUserContent(safeMatchedAnswers, {
                omitPasswordFields: true
              }).value[0]?.text?.content || ''
            );
          }
        });
      }

      return authChatCompletionHeaderRequest({
        req,
        appId: requestedSourceId,
        chatId,
        customUid,
        authProxy
      });
    })();

    // 副作用前 Fail-Fast：校验未发布调试会话写权限、禁止 ReadChatLog 跨人代写或 App API Key 跨渠道操作非 api 会话。
    assertChatInterruptWriteAccess({
      chat: authChat,
      isTestChat: Boolean(isTestChat),
      authType: shareId ? AuthUserTypeEnum.outLink : authType,
      apiKeyType,
      tmbId: String(tmbId),
      isRoot: Boolean(isRoot),
      isProxy: Boolean(isProxy ?? authProxy),
      canWrite: Boolean(canWrite)
    });

    if (
      !(await teamFrequencyLimit({
        teamId,
        type: LimitTypeEnum.chat,
        res
      }))
    ) {
      return;
    }

    pushTrack.teamChatQPM({ teamId });

    const runningAppId = String(app._id);
    const chatSource = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: runningAppId
    };
    const uid = String(outLinkUserId || tmbId);
    const checkpointRepo = injectRepo(ChatCheckpointRepoToken);

    const readStrictLeaseState = async () => {
      try {
        return await getChatGenerationLeaseState({
          ...chatSource,
          chatId,
          fallbackOnError: false
        });
      } catch {
        // 中断提交依赖生成租约判定热/冷归属：Redis 异常时严禁降级为空闲并覆写在途 activeRun。
        throw ChatErrEnum.chatIsGenerating;
      }
    };

    const waitForLeaseRelease = async (targetRunId: string) => {
      const deadline = Date.now() + HANDOFF_WAIT_MAX_MS;
      while (Date.now() < deadline) {
        await delay(HANDOFF_WAIT_STEP_MS);
        const nextLease = await readStrictLeaseState();
        if (
          nextLease.status !== ChatGenerateStatusEnum.generating ||
          nextLease.runId !== targetRunId
        ) {
          return;
        }
      }
    };

    // 1. 热冷双模原子路由：仅当当前方言仓储实现热中断收件箱时走活跃收件箱，否则优雅降级冷恢复。
    const activeLease = await readStrictLeaseState();
    if (activeLease.status === ChatGenerateStatusEnum.generating && activeLease.runId) {
      const findActiveRunByChat = checkpointRepo.findActiveRunByChat?.bind(checkpointRepo);
      const enqueueActiveRunAnswers = checkpointRepo.enqueueActiveRunAnswers?.bind(checkpointRepo);
      if (!findActiveRunByChat || !enqueueActiveRunAnswers) {
        await waitForLeaseRelease(activeLease.runId);
      } else {
        let activeRun: ChatCheckpointActiveRun | undefined;
        const initialActiveRun = await findActiveRunByChat({
          ...chatSource,
          chatId,
          teamId
        });
        if (initialActiveRun?.runId === activeLease.runId) {
          activeRun = initialActiveRun;
        } else {
          // 可能命中 Worker 冷恢复刚启动（尚未 initActiveRun）或刚封口落库交接窗口，有界等待直至明确分支。
          const deadline = Date.now() + HANDOFF_WAIT_MAX_MS;
          while (Date.now() < deadline) {
            await delay(HANDOFF_WAIT_STEP_MS);
            const [nextLease, nextActiveRun] = await Promise.all([
              readStrictLeaseState(),
              findActiveRunByChat({
                ...chatSource,
                chatId,
                teamId
              })
            ]);
            if (
              nextLease.status !== ChatGenerateStatusEnum.generating ||
              nextLease.runId !== activeLease.runId
            ) {
              break;
            }
            if (nextActiveRun?.runId === activeLease.runId) {
              activeRun = nextActiveRun;
              break;
            }
          }
        }

        if (activeRun) {
          const matchedHotAnswers = matchAndValidateInterruptAnswers({
            entries: activeRun.activeInterrupts,
            answers,
            requireSubmitMode: true
          });
          const normalizedHotAnswers = matchedHotAnswers.map(({ entry, payload }) => ({
            interruptId: entry.interruptId,
            ...(payload !== undefined ? { payload } : {})
          }));

          const hotAuthorizedFiles = exportAuthorizedManifest({
            interruptAnswers: normalizedHotAnswers,
            scope: { ...chatSource, uid, chatId }
          });
          const hotAuthorizedObjectKeys = new Set(
            hotAuthorizedFiles
              .filter((item) => item.sourceType === 'chatObject')
              .map((item) => item.objectKey)
          );
          const sanitizedHotAnswers = stripPrivateFileUrlsForTransport(
            normalizedHotAnswers,
            hotAuthorizedObjectKeys
          );
          const hotModerationUserContent = formatInterruptAnswersAsUserContent(
            sanitizedHotAnswers.map((item, idx) => ({
              ...item,
              entry: matchedHotAnswers[idx]?.entry
            })),
            { omitPasswordFields: true }
          );

          try {
            await checkEntryModeration({
              query: hotModerationUserContent.value,
              variables,
              context: {
                teamId,
                tmbId: String(tmbId),
                appId: runningAppId,
                chatId,
                requestId:
                  typeof req.headers['x-request-id'] === 'string'
                    ? req.headers['x-request-id']
                    : undefined
              }
            });
          } catch (error) {
            if (error instanceof UserError && isModerationBlockErrorMessage(error.message)) {
              throw new ChatEntryModerationError(error.message);
            }
            throw error;
          }

          // 写入热收件箱前再次确认当前轮次未被主动停止，杜绝与 /api/v2/chat/stop 并发时假成功返 200 后丢答案。
          const stopScope = { ...chatSource, chatId, runId: activeLease.runId };
          if (await shouldWorkflowStop(stopScope, { includeRunReceipt: true })) {
            throw ChatErrEnum.chatIsGenerating;
          }

          // 写库前通过 Redis Pub/Sub 探活确认目标 Worker 存活，彻底阻断重启/崩溃残余租约期假 200 吞答卷；
          // 复核租约与 DB activeRun：仅确认仍属同 runId 时抛 409（不删租约防脑裂），已封口或释租则无缝回落冷恢复。
          if (!(await probeWorkflowCommandSubscribers({ runId: activeRun.runId }))) {
            const [latestLease, latestActiveRun] = await Promise.all([
              readStrictLeaseState(),
              findActiveRunByChat({ ...chatSource, chatId, teamId })
            ]);
            if (
              latestLease.status === ChatGenerateStatusEnum.generating &&
              latestLease.runId === activeLease.runId
            ) {
              if (latestActiveRun?.runId === activeLease.runId) {
                throw ChatErrEnum.chatIsGenerating;
              }
              await waitForLeaseRelease(activeLease.runId);
            }
          } else {
            const enqueueRes = await enqueueActiveRunAnswers({
              ...chatSource,
              chatId,
              runId: activeLease.runId,
              answers: sanitizedHotAnswers
            });

            if (enqueueRes.status === 'accepted') {
              // 写库后二次复核停止标记（含 runId 短 TTL 停止回执），即使 Worker finally 已清理主键亦绝不误返 200。
              if (await shouldWorkflowStop(stopScope, { includeRunReceipt: true })) {
                throw ChatErrEnum.chatIsGenerating;
              }
              void notifyWorkflowCommandWake(activeLease.runId);
              return SubmitChatInterruptResponseSchema.parse({
                runId: activeLease.runId,
                epoch: activeLease.epoch ?? 1,
                streamMode: 'existing',
                acceptedInterruptIds: enqueueRes.acceptedInterruptIds
              });
            }

            if (
              enqueueRes.status === 'already_submitted' ||
              enqueueRes.status === 'invalid_interrupt'
            ) {
              throw new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
            }

            // enqueue 返回 not_running：Worker 在校验/审核期间刚完成 DB 封口，等待释租后无缝转入冷恢复。
            await waitForLeaseRelease(activeLease.runId);
          }
        }
      }
    }

    const isPlugin = app.type === AppTypeEnum.workflowTool;
    const effectiveDetail = isPlugin ? true : Boolean(detail);
    const { workflowRetainDatasetCite, jsonRetainDatasetCite } = getWorkflowDatasetCiteRetention({
      requestedRetainDatasetCite: Boolean(retainDatasetCite),
      showCite: Boolean(showCite),
      isShare: Boolean(shareId)
    });

    const [workflowFileLimits, workflowVersion] = await Promise.all([
      getWorkflowFileLimits({ teamId }),
      getAppLatestVersion(app._id, app)
    ]);
    const { versionId, nodes, chatConfig } = workflowVersion;
    const historyLimit = getMaxHistoryLimitFromNodes(nodes);

    const [{ histories }, chatDetail] = await Promise.all([
      getChatItems({
        ...chatSource,
        chatId,
        offset: 0,
        limit: historyLimit,
        field: 'obj value memories nodeOutputs'
      }),
      injectRepo(ChatRepoToken).findInitDetailBySourceChatId({
        ...chatSource,
        chatId
      })
    ]);

    // 编辑器草稿调试会话（chatTest）的未保存画布仅存于前端，热通道闭合后严禁用线上已发布版冷恢复。
    if (isTestChat || isTestChatRecord(chatDetail)) {
      throw new UserError(CHAT_TEST_DRAFT_RESUME_REQUIRED_ERROR);
    }

    const pluginInputs = isPlugin ? getWorkflowToolInputsFromStoreNodes(nodes) : undefined;
    variables = mergeChatRequestVariables({
      storedVariables: chatDetail?.variables,
      incomingVariables: variables,
      variableConfig: chatConfig?.variables,
      pluginInputs
    });

    const entryVariables = variables;
    const runtimeVariables = isPlugin ? {} : variables;
    const source = shareId
      ? ChatSourceEnum.share
      : authType === 'apikey'
        ? ChatSourceEnum.api
        : ChatSourceEnum.online;

    const {
      query: workflowQuery,
      maxFileAmount,
      maxBytesPerFile
    } = await prepareWorkflowFileQuery({
      teamId,
      chatConfig,
      query: synthesizedUserContent.value,
      limits: workflowFileLimits
    });
    const workflowUserQuestion: UserChatItemType = {
      ...synthesizedUserContent,
      value: workflowQuery
    };

    assertWorkflowInputWithinTransportLimit(
      {
        userContent: toTransportUserContent(workflowUserQuestion, isPlugin),
        variables: runtimeVariables,
        ...(isPlugin ? { pluginInputVariables: entryVariables } : {}),
        interruptAnswers: answers,
        ...(metadata ? { metadata } : {})
      },
      'chatInterruptSubmit.preCheck'
    );

    preparedRound = await preChatRound({
      ...chatSource,
      chatId,
      teamId,
      tmbId: String(tmbId),
      source,
      publishSource,
      sourceName: sourceName || '',
      outLinkUid: outLinkUserId,
      userContent: workflowUserQuestion,
      variables: entryVariables,
      requestId:
        typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : undefined,
      interruptAnswers: answers,
      ...(versionId ? { appVersionId: String(versionId) } : {}),
      validateResolvedCheckpoint: ({ answeringInterrupts }) => {
        if (
          answeringInterrupts?.some(
            (item) => getInteractiveContinuationMode(item.entry.prompt.type) !== 'submit'
          )
        ) {
          throw new UserError(
            'Query-mode interactive prompts must be submitted via chat completions'
          );
        }
      },
      locale: getLocale(req),
      deferTitleGeneration: true,
      stream: true
    });

    if (preparedRound.stopped) {
      return SubmitChatInterruptResponseSchema.parse({
        runId: preparedRound.runId || randomUUID(),
        epoch: preparedRound.epoch ?? 1,
        streamMode: 'attach',
        acceptedInterruptIds: []
      });
    }

    const { runId, epoch, leaseValue, acceptedInterruptIds, runInput } =
      buildAppChatWorkflowRunInput({
        apiVersion: 'v2',
        req,
        preparedRound,
        teamId,
        tmbId: String(tmbId),
        uid,
        runningAppId,
        versionId: versionId ? String(versionId) : undefined,
        saveChatId: preparedRound.chatId,
        finalResponseChatItemId: preparedRound.responseChatItemId,
        stream: true,
        detail: effectiveDetail,
        showCite: Boolean(showCite),
        showFullText,
        canDownloadSource,
        showRunningStatus: showRunningStatus ?? true,
        responseAllData: Boolean(responseAllData),
        workflowRetainDatasetCite,
        jsonRetainDatasetCite,
        authType,
        apiKeyType,
        isRoot,
        source,
        sourceName: sourceName || '',
        publishSource,
        shareId,
        outLinkUserId,
        hasVerifiedMember,
        isAnonymousVisitor,
        isPlugin,
        shouldGenerateTitle: false,
        supportsStreamReset: true,
        originIp,
        workflowUserQuestion,
        newHistories: histories,
        historyLimit,
        maxFileAmount,
        maxBytesPerFile,
        runtimeVariables,
        entryVariables,
        metadata
      });

    const fallbackToLocal = Boolean(await transport.shouldFallbackToLocal?.());
    if (fallbackToLocal) {
      if (preparedRound.generationToken) {
        await setStreamResumeUnavailableState(
          {
            teamId,
            ...chatSource,
            chatId: preparedRound.chatId
          },
          {
            token: preparedRound.generationToken,
            reason: StreamResumeUnavailableReasonEnum.memoryPressure
          }
        ).catch(() => undefined);
      }
      const releaseLease = preparedRound.releaseGenerationLease;
      const runInRequestContext = AsyncLocalStorage.snapshot();
      const handle = startLocalFallbackWorkflowRun({
        input: runInput,
        stream: false,
        res: {},
        canReadModerationRecords: Boolean(canReadModerationRecords),
        runInRequestContext,
        leaseLostSignal: preparedRound.generationLeaseLostSignal,
        adoptLocalLease: () => {
          if (!leaseValue || !releaseLease) return undefined;
          leaseHandedOff = true;
          return () => releaseLease();
        },
        handoffLocalLease: () => {
          if (leaseValue && preparedRound?.handoffGenerationLease) {
            leaseHandedOff = true;
            preparedRound.handoffGenerationLease();
          }
        }
      });
      void handle.promise.catch(() => undefined);
    } else {
      try {
        await transport.enqueue({ input: runInput });
        if (leaseValue && preparedRound.handoffGenerationLease) {
          leaseHandedOff = true;
          preparedRound.handoffGenerationLease();
        }
      } catch (enqueueErr) {
        if (
          isWorkflowServiceUnavailableError(enqueueErr) &&
          enqueueErr.reason === 'enqueue_indeterminate' &&
          leaseValue &&
          preparedRound.handoffGenerationLease
        ) {
          leaseHandedOff = true;
          preparedRound.handoffGenerationLease();
        }
        throw enqueueErr;
      }
    }

    return SubmitChatInterruptResponseSchema.parse({
      runId,
      epoch,
      streamMode: 'attach',
      acceptedInterruptIds
    });
  } catch (err) {
    if (!leaseHandedOff) {
      await releaseGenerationLeaseOnce();
    }
    if (isWorkflowServiceUnavailableError(err) && !res.headersSent) {
      jsonRes(res, {
        code: 503,
        error: err
      });
      return;
    }
    throw err;
  }
}

export default NextAPI(handler);

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '10mb'
    }
  }
};
