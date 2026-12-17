import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { NextApiRequest, NextApiResponse } from 'next';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import type { WorkflowAppChatRunInput } from '@fastgpt/dal/redis/workflow/runPayload';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { UserError } from '@fastgpt/global/common/error/utils';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { AppEntityType } from '@fastgpt/global/core/app/type';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { UserChatItemType } from '@fastgpt/global/core/chat/type';
import { StreamResumeUnavailableReasonEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { getMaxHistoryLimitFromNodes } from '@fastgpt/global/core/workflow/runtime/utils';
import { getInteractiveContinuationMode } from '@fastgpt/global/core/workflow/template/system/interactive/constants';
import type { AuthResponseType } from '@fastgpt/global/openapi/core/chat/completion/api';
import {
  SubmitChatInterruptBodySchema,
  SubmitChatInterruptResponseSchema,
  type SubmitChatInterruptResponse
} from '@fastgpt/global/openapi/core/chat/interrupt/api';
import type { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import type { AuthOutLinkChatProps } from '@fastgpt/global/support/outLink/api';
import { LimitTypeEnum, teamFrequencyLimit } from '@fastgpt/service/common/api/frequencyLimit';
import { getIpFromRequest } from '@fastgpt/service/common/geo';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';
import { jsonRes } from '@fastgpt/service/common/response';
import { extractCurrentTraceCarrier } from '@fastgpt/service/common/tracing/client';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import { getChatItems } from '@fastgpt/service/core/chat/controller';
import { createGenerationLeaseReleaser } from '@fastgpt/service/core/chat/generationLease';
import { formatInterruptAnswersAsUserContent } from '@fastgpt/service/core/chat/interrupt/service';
import { assertChatPublishSource } from '@fastgpt/service/core/chat/publishSource/utils';
import { setStreamResumeUnavailableState } from '@fastgpt/service/core/chat/resume';
import { preChatRound, type PreChatRoundResult } from '@fastgpt/service/core/chat/utils/prepare';
import { exportAuthorizedManifest } from '@fastgpt/service/core/workflow/dispatch/context/file';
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
import { authOutLinkChatStart } from '@fastgpt/service/support/permission/publish/authChat';
import { resolveWorkflowRunAuthPolicy } from '@fastgpt/service/support/user/team/utils';
import { NextAPI } from '@/service/middleware/entry';
import { getWorkflowDatasetCiteRetention } from '@/service/core/workflow/nodeResponse';
import { ensureAppWorkflowLoopbackRegistered } from '@/service/core/workflow/realtimeWorker';
import { authChatCompletionHeaderRequest } from '@/service/support/permission/auth/chatCompletion';

/**
 * 统一提交一个或多个交互卡片答案：
 * - Commit 1 负责冷恢复（持 lease 校验断点与版本漂移、经 Entry Guard 后入队实时 Worker，返回 `streamMode: 'attach'`
 *   由客户端挂载既有 `GET /api/core/chat/resume` 零丢失续流）；
 * - Commit 2 将在此入口前置原子 Lua 热路由（运行期零重新入队直达 `streamMode: 'existing'`）。
 */
async function handler(
  req: NextApiRequest,
  res: NextApiResponse
): Promise<SubmitChatInterruptResponse | void> {
  ensureAppWorkflowLoopbackRegistered();
  const transport = getWorkflowRunTransport();
  const body = parseApiInput({ req, bodySchema: SubmitChatInterruptBodySchema }).body;
  const {
    sourceType,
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

  if (sourceType !== ChatSourceTypeEnum.app) {
    throw new UserError('Interrupt submit is only supported for app workflows');
  }

  const shareId = outLinkAuthData?.shareId;
  const outLinkUid = outLinkAuthData?.outLinkUid;
  const originIp = getIpFromRequest(req);
  const synthesizedUserContent = formatInterruptAnswersAsUserContent(answers);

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
      authType,
      apiKeyType,
      isRoot,
      sourceName,
      publishSource,
      responseAllData,
      canReadModerationRecords,
      outLinkUserId = customUid,
      hasVerifiedMember,
      isAnonymousVisitor,
      showRunningStatus
    } = await (async () => {
      if (shareId && outLinkUid) {
        if (authProxy) {
          return Promise.reject(ChatErrEnum.unAuthChat);
        }
        return authShareInterrupt({
          req,
          shareId,
          outLinkUid,
          chatId,
          requestedSourceId,
          question: synthesizedUserContent.value[0]?.text?.content || JSON.stringify(variables)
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
      injectRepo(ChatRepoToken).findVariablesBySourceChatId({
        ...chatSource,
        chatId
      })
    ]);

    if (chatDetail?.variables) {
      variables = {
        ...chatDetail.variables,
        ...variables
      };
    }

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
      validateResolvedCheckpoint: ({ activeCheckpoint, answeringInterrupts }) => {
        if (!activeCheckpoint || !answeringInterrupts || answeringInterrupts.length === 0) {
          throw new UserError('No active interactive prompt to submit');
        }
        const hasNonSubmit = answeringInterrupts.some(
          (item) => getInteractiveContinuationMode(item.entry.prompt.type) !== 'submit'
        );
        if (hasNonSubmit) {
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
        streamMode: 'existing',
        acceptedInterruptIds: []
      });
    }

    const runId = preparedRound.runId || randomUUID();
    const epoch = preparedRound.epoch ?? 1;
    const leaseValue = preparedRound.getGenerationLeaseValue?.();
    const leaseRecovery = preparedRound.getGenerationLeaseRecovery?.();
    const uid = String(outLinkUserId || tmbId);
    const interruptAnswersPayload =
      preparedRound.answeringInterrupts && preparedRound.answeringInterrupts.length > 0
        ? preparedRound.answeringInterrupts.map((item) => ({
            interruptId: item.entry.interruptId,
            ...(item.payload !== undefined ? { payload: item.payload } : {})
          }))
        : answers;
    const acceptedInterruptIds = interruptAnswersPayload.map((item) => item.interruptId);

    const authorizedFiles = exportAuthorizedManifest({
      query: workflowUserQuestion.value,
      histories,
      variables: entryVariables,
      checkpoint: preparedRound.activeCheckpoint,
      interruptAnswers: interruptAnswersPayload,
      scope: { ...chatSource, uid, chatId: preparedRound.chatId }
    });
    const apiKeyId =
      publishSource?.type === ChatSourceEnum.api && publishSource.id
        ? String(publishSource.id)
        : undefined;

    const runInput: WorkflowAppChatRunInput = {
      kind: 'appChat',
      apiVersion: 'v2',
      runId,
      epoch,
      teamId,
      tmbId: String(tmbId),
      uid,
      chatId: preparedRound.chatId,
      responseChatItemId: preparedRound.responseChatItemId,
      stream: true,
      enqueuedAt: Date.now(),
      shouldPersistChatRound: preparedRound.shouldPersistChatRound,
      shouldFinalizePreparedRound: preparedRound.shouldFinalizePreparedRound,
      shouldGenerateTitle: false,
      ...(hasVerifiedMember !== undefined ? { hasVerifiedMember } : {}),
      ...(isAnonymousVisitor !== undefined ? { isAnonymousVisitor } : {}),
      authPolicy: resolveWorkflowRunAuthPolicy({
        isRoot: Boolean(isRoot),
        authType,
        apiKeyType,
        isAnonymousShareLink: Boolean(shareId) && !hasVerifiedMember
      }),
      ...(preparedRound.activeCheckpoint
        ? { activeCheckpoint: preparedRound.activeCheckpoint }
        : {}),
      ...(preparedRound.answeringInterrupt
        ? { answeringInterrupt: preparedRound.answeringInterrupt }
        : {}),
      interruptAnswers: interruptAnswersPayload,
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
              chatId: preparedRound.chatId,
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
      userContent: toTransportUserContent(workflowUserQuestion, isPlugin),
      historyLimit,
      appId: runningAppId,
      ...(versionId ? { appVersionId: String(versionId) } : {}),
      detail: effectiveDetail,
      showCite: Boolean(showCite),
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
      ...(apiKeyId ? { apiKeyId } : {}),
      variables: runtimeVariables,
      ...(isPlugin ? { pluginInputVariables: entryVariables } : {}),
      ...(metadata ? { metadata } : {})
    };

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
        }
      });
      void handle.promise.catch(() => undefined);
    } else {
      await transport.enqueue({ input: runInput });
      if (leaseValue && preparedRound.handoffGenerationLease) {
        leaseHandedOff = true;
        preparedRound.handoffGenerationLease();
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

const authShareInterrupt = async ({
  chatId,
  requestedSourceId,
  req,
  ...data
}: AuthOutLinkChatProps & {
  shareId: string;
  chatId: string;
  requestedSourceId?: string;
  req: NextApiRequest;
}): Promise<
  Omit<AuthResponseType, 'app'> & {
    app: AppEntityType;
    isRoot?: boolean;
    apiKeyType?: ApiKeyTypeEnum;
  }
> => {
  const {
    teamId,
    tmbId,
    hasVerifiedMember,
    isRoot,
    appId,
    authType,
    showCite,
    showRunningStatus,
    showSkillReferences,
    uid,
    publishSource,
    sourceName
  } = await authOutLinkChatStart({ ...data, req });

  if (requestedSourceId && requestedSourceId !== String(appId)) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  const app = await injectRepo(AppRepoToken).findById({ id: appId });
  if (!app) {
    return Promise.reject('app is empty');
  }

  const chat = await injectRepo(ChatRepoToken).findAuthCheckBySourceChatId({
    sourceType: ChatSourceTypeEnum.app,
    sourceId: String(appId),
    chatId
  });
  if (chat) {
    assertChatPublishSource({ previous: chat.publishSource, current: publishSource });
    if (chat.outLinkUid !== uid) {
      return Promise.reject(ChatErrEnum.unAuthChat);
    }
  }

  return {
    publishSource,
    sourceName,
    teamId,
    tmbId,
    app,
    apikey: '',
    authType,
    canReadModerationRecords: false,
    responseAllData: app.type === AppTypeEnum.workflowTool,
    showCite,
    outLinkUserId: uid,
    hasVerifiedMember,
    isRoot,
    isAnonymousVisitor: !hasVerifiedMember,
    showRunningStatus,
    showSkillReferences
  };
};

export default NextAPI(handler);

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '10mb'
    }
  }
};
