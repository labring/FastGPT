import { randomUUID } from 'node:crypto';
import type { WorkflowAppTestRunInput } from '@fastgpt/dal/redis/workflow/runPayload';
import type { NextApiRequest, NextApiResponse } from 'next';
import { jsonRes, sseErrRes } from '@fastgpt/service/common/response';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { UserChatItemType } from '@fastgpt/global/core/chat/type';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { prepareWorkflowFileQuery } from '@fastgpt/service/core/workflow/utils/fileLimits';
import { concatHistories } from '@fastgpt/global/core/chat/utils';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { serverGetWorkflowToolRunUserQuery } from '@fastgpt/service/core/app/tool/workflowTool/utils';
import { NextAPI } from '@/service/middleware/entry';
import { GPTMessages2Chats } from '@fastgpt/global/core/chat/adapt';
import { getMaxHistoryLimitFromNodes } from '@fastgpt/global/core/workflow/runtime/utils';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import { getWorkflowToolInputsFromStoreNodes } from '@fastgpt/global/core/app/tool/workflowTool/utils';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { isTestChatRecord } from '@fastgpt/service/core/chat/auth';
import { getChatItems } from '@fastgpt/service/core/chat/controller';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum,
  STREAM_RESET_REQUEST_HEADER,
  STREAM_RESET_REQUEST_HEADER_ENABLED
} from '@fastgpt/global/core/chat/constants';
import { preChatRound, type PreChatRoundResult } from '@fastgpt/service/core/chat/utils/prepare';
import { finalizeChatStreamResponse } from '@fastgpt/service/core/chat/generationLease';
import { writeStoppedWorkflowStreamResponse } from '@fastgpt/service/core/chat/stoppedResponse';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { formatTime2YMDHM } from '@fastgpt/global/common/string/time';
import { LimitTypeEnum, teamFrequencyLimit } from '@fastgpt/service/common/api/frequencyLimit';
import { getIpFromRequest } from '@fastgpt/service/common/geo';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { UserError } from '@fastgpt/global/common/error/utils';
import { ChatTestPropsSchema } from '@fastgpt/global/openapi/core/chat/completion/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { extractCurrentTraceCarrier } from '@fastgpt/service/common/tracing/client';
import {
  exportAuthorizedManifest,
  stripPrivateFileUrlsForTransport
} from '@fastgpt/service/core/workflow/dispatch/context/file';
import {
  createWorkflowStreamResponseContext,
  type WorkflowStreamResponseContext
} from '@fastgpt/service/core/workflow/dispatch/context/streamResponse';
import { getWorkflowRunTransport } from '@fastgpt/service/core/workflow/transport';
import {
  createErrorFromWorkflowTransportPayload,
  isWorkflowServiceUnavailableError,
  WorkflowServiceUnavailableError
} from '@fastgpt/service/core/workflow/transport/errors';
import {
  assertWorkflowInputWithinTransportLimit,
  createTransportLeaseCallbacks,
  resolveZombieTimeoutRound,
  runWorkflowViaTransport,
  settleUnstartedPreparedRound,
  toTransportUserContent,
  writeZombieTimeoutStreamError
} from '@fastgpt/service/core/workflow/transport/httpRunner';
import { resolveWorkflowRunAuthPolicy } from '@fastgpt/service/support/user/team/utils';
import { isAppSandboxEnabledInNodes } from '@fastgpt/global/common/app/workflow';
import { prepareAppWorkflowResources } from '@fastgpt/service/core/app/resource/service';
import { getAppDraftWorkflow } from '@fastgpt/service/core/app/version/controller';
import { assertNodesTeamSecretAccess } from '@fastgpt/service/core/plugin/secret/nodeGuard';
import { formatInterruptAnswersAsUserContent } from '@fastgpt/service/core/chat/interrupt/service';
import {
  containsMaskedSecretValue,
  hydrateClientWorkflowSecrets
} from '@fastgpt/service/core/app/tool/secretConfig';
import { mergeChatRequestVariables } from '@fastgpt/service/core/chat/utils';
import { ensureAppWorkflowLoopbackRegistered } from '@/service/core/workflow/realtimeWorker';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  ensureAppWorkflowLoopbackRegistered();
  const transport = getWorkflowRunTransport();
  let streamResponseContext: WorkflowStreamResponseContext | undefined;
  let leaseHandedOff = false;
  let roundFinalized = false;
  const chatTestProps = parseApiInput({ req, bodySchema: ChatTestPropsSchema }).body;

  const {
    nodes,
    edges,
    messages = [],
    responseChatItemId: responseChatItemIdFromBody,
    appName,
    appId,
    chatConfig,
    chatId,
    interruptId,
    interruptAnswers
  } = chatTestProps;
  const roundState = {
    preparedRound: undefined as PreChatRoundResult | undefined,
    sourceId: undefined as string | undefined,
    chatId: undefined as string | undefined,
    responseChatItemId: responseChatItemIdFromBody ?? getNanoid(24)
  };
  let { variables = {} } = chatTestProps;
  const source = ChatSourceEnum.test;
  const originIp = getIpFromRequest(req);
  const chatMessages = GPTMessages2Chats({ messages });

  try {
    /* user auth */
    // 测试对话会执行请求体传入的节点定义（包括代码节点），需要写入权限
    const { app, teamId, tmbId, isRoot } = await authApp({
      req,
      authToken: true,
      appId,
      per: WritePermissionVal
    });
    const chatSource = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: String(app._id)
    };
    if (chatId) {
      const existingChat = await injectRepo(ChatRepoToken).findAuthCheckBySourceChatId({
        ...chatSource,
        chatId
      });
      if (
        existingChat &&
        (String(existingChat.teamId) !== String(teamId) ||
          !isTestChatRecord(existingChat) ||
          !existingChat.tmbId ||
          String(existingChat.tmbId) !== String(tmbId))
      ) {
        throw ChatErrEnum.unAuthChat;
      }
    }

    let draftWorkflowPromise: ReturnType<typeof getAppDraftWorkflow> | undefined;
    const loadDraftWorkflow = () => {
      if (!draftWorkflowPromise) {
        draftWorkflowPromise = getAppDraftWorkflow(app._id, app);
      }
      return draftWorkflowPromise;
    };
    const needsDraftForSecrets =
      containsMaskedSecretValue(nodes) ||
      containsMaskedSecretValue(chatConfig) ||
      containsMaskedSecretValue(variables);
    const draftWorkflow = needsDraftForSecrets ? await loadDraftWorkflow() : undefined;
    hydrateClientWorkflowSecrets({
      nodes,
      previousNodes: draftWorkflow?.nodes,
      chatConfig,
      previousChatConfig: draftWorkflow?.chatConfig
    });

    const [resources] = await Promise.all([
      prepareAppWorkflowResources({
        appId,
        nodes,
        chatConfig,
        teamId,
        tmbId,
        isRoot
      }),
      assertNodesTeamSecretAccess({
        nodes,
        loadPreviousNodes: async () => (await loadDraftWorkflow()).nodes,
        teamId: String(app.teamId),
        tmbId
      })
    ]);

    // 类型获取
    const isPlugin = app.type === AppTypeEnum.workflowTool;
    const isTool = app.type === AppTypeEnum.tool;
    const pluginFixedTitle = isPlugin ? variables.cTime || formatTime2YMDHM(new Date()) : undefined;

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

    // 获取历史记录与持久化会话变量；先拒绝客户端密码密文并回填脱敏占位，再构建插件运行入参。
    const limit = getMaxHistoryLimitFromNodes(nodes);
    const [{ histories }, chatDetail] = await Promise.all([
      getChatItems({
        ...chatSource,
        chatId,
        offset: 0,
        limit,
        field: `obj value memories`
      }),
      injectRepo(ChatRepoToken).findVariablesBySourceChatId({
        ...chatSource,
        chatId
      })
    ]);

    const effectiveVariableConfig = chatConfig?.variables ?? draftWorkflow?.chatConfig?.variables;
    const pluginInputs = isPlugin ? getWorkflowToolInputsFromStoreNodes(nodes) : undefined;
    variables = mergeChatRequestVariables({
      storedVariables: chatDetail?.variables,
      incomingVariables: variables,
      variableConfig: effectiveVariableConfig,
      pluginInputs
    });

    // 获取用户问题
    const userQuestion: UserChatItemType = await (async () => {
      if (isPlugin) {
        return serverGetWorkflowToolRunUserQuery({
          pluginInputs: pluginInputs ?? [],
          variables,
          files: variables.files
        });
      }
      if (isTool) {
        return {
          obj: ChatRoleEnum.Human,
          value: [
            {
              text: { content: 'tool test' }
            }
          ]
        };
      }

      const latestHumanChat = chatMessages.pop() as UserChatItemType | undefined;
      if (latestHumanChat) {
        return latestHumanChat;
      }
      if (interruptAnswers && interruptAnswers.length > 0) {
        return formatInterruptAnswersAsUserContent(interruptAnswers);
      }
      throw new UserError('User question is empty');
    })();

    const newHistories = concatHistories(histories, chatMessages);
    const entryVariables = variables;
    const runtimeVariables = isPlugin ? {} : variables;

    const {
      query: workflowQuery,
      maxFileAmount,
      maxBytesPerFile
    } = await prepareWorkflowFileQuery({
      teamId: String(teamId),
      chatConfig,
      query: userQuestion.value
    });
    const workflowUserQuestion: UserChatItemType = {
      ...userQuestion,
      value: workflowQuery
    };

    assertWorkflowInputWithinTransportLimit(
      {
        userContent: toTransportUserContent(workflowUserQuestion, isPlugin),
        variables: runtimeVariables,
        ...(isPlugin ? { pluginInputVariables: entryVariables } : {}),
        extraMessages: chatMessages,
        nodes,
        edges,
        chatConfig,
        resources
      },
      'chatTest.preCheck'
    );

    const appSandboxEnabled = isAppSandboxEnabledInNodes(nodes);
    const preparedRound = await preChatRound({
      ...chatSource,
      chatId,
      teamId: String(teamId),
      tmbId: String(tmbId),
      source,
      sourceName: appName || '',
      userContent: workflowUserQuestion,
      variables: entryVariables,
      requestId:
        typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : undefined,
      responseChatItemId: roundState.responseChatItemId,
      interruptId,
      ...(interruptAnswers && interruptAnswers.length > 0 ? { interruptAnswers } : {}),
      fixedTitle: pluginFixedTitle,
      appSandboxEnabled,
      locale: getLocale(req)
    });

    const runningChatId = preparedRound.chatId;
    const runningSourceId = String(app._id);
    const responseChatItemId = preparedRound.responseChatItemId;
    roundState.preparedRound = preparedRound;
    roundState.sourceId = runningSourceId;
    roundState.chatId = runningChatId;
    roundState.responseChatItemId = responseChatItemId;

    if (preparedRound.stopped) {
      await writeStoppedWorkflowStreamResponse({
        req,
        res,
        teamId: String(teamId),
        sourceType: ChatSourceTypeEnum.app,
        sourceId: runningSourceId,
        chatId: runningChatId
      });
      return;
    }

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
      query: workflowQuery,
      histories: newHistories,
      variables: entryVariables,
      checkpoint: preparedRound.activeCheckpoint,
      interruptAnswers: interruptAnswersPayload,
      scope: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: runningSourceId,
        uid: String(tmbId),
        chatId: runningChatId
      }
    });
    const authorizedObjectKeys = new Set(
      authorizedFiles
        .filter((item) => item.sourceType === 'chatObject')
        .map((item) => item.objectKey)
    );
    const sanitizedInterruptAnswers = interruptAnswersPayload
      ? stripPrivateFileUrlsForTransport(interruptAnswersPayload, authorizedObjectKeys)
      : undefined;
    const effectiveTransportUserQuestion =
      sanitizedInterruptAnswers && !preparedRound.shouldFinalizePreparedRound
        ? formatInterruptAnswersAsUserContent(sanitizedInterruptAnswers)
        : workflowUserQuestion;

    const traceCarrier = extractCurrentTraceCarrier();
    const runInput: WorkflowAppTestRunInput = {
      kind: 'appTest',
      runId,
      epoch,
      teamId: String(teamId),
      tmbId: String(tmbId),
      uid: String(tmbId),
      chatId: runningChatId,
      responseChatItemId,
      stream: true,
      enqueuedAt: Date.now(),
      shouldPersistChatRound: preparedRound.shouldPersistChatRound,
      shouldFinalizePreparedRound: preparedRound.shouldFinalizePreparedRound,
      ...(preparedRound.chatEpochArmed !== undefined
        ? { chatEpochArmed: preparedRound.chatEpochArmed }
        : {}),
      ...(req.headers[STREAM_RESET_REQUEST_HEADER] === STREAM_RESET_REQUEST_HEADER_ENABLED
        ? { supportsStreamReset: true }
        : {}),
      shouldGenerateTitle: false,
      hasVerifiedMember: true,
      authPolicy: resolveWorkflowRunAuthPolicy({
        isRoot: Boolean(isRoot)
      }),
      ...(preparedRound.activeCheckpoint
        ? { activeCheckpoint: preparedRound.activeCheckpoint }
        : {}),
      ...(preparedRound.answeringInterrupt
        ? { answeringInterrupt: preparedRound.answeringInterrupt }
        : {}),
      ...(sanitizedInterruptAnswers ? { interruptAnswers: sanitizedInterruptAnswers } : {}),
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
              sourceType: ChatSourceTypeEnum.app,
              sourceId: runningSourceId,
              chatId: runningChatId,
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
      ...(chatMessages.length > 0 ? { extraMessages: chatMessages } : {}),
      historyLimit: limit,
      appId: runningSourceId,
      appName: appName || '',
      isRoot: Boolean(isRoot),
      nodes,
      edges,
      chatConfig: (chatConfig ?? {}) as Record<string, unknown>,
      resources,
      variables: runtimeVariables,
      ...(isPlugin ? { pluginInputVariables: entryVariables } : {}),
      appSandboxEnabled
    };

    const ensureStreamContext = async () => {
      if (streamResponseContext) return streamResponseContext;
      streamResponseContext = await createWorkflowStreamResponseContext({
        req,
        res,
        stream: true,
        detail: true,
        teamId: String(teamId),
        sourceType: ChatSourceTypeEnum.app,
        sourceId: runningSourceId,
        chatId: runningChatId,
        generationToken: preparedRound.generationToken,
        responseId: runningChatId,
        showNodeStatus: true,
        enableStreamResume: false
      });
      return streamResponseContext;
    };

    await runWorkflowViaTransport({
      input: runInput,
      transport,
      stream: true,
      req,
      res,
      canReadModerationRecords: true,
      leaseTarget:
        preparedRound.shouldPersistChatRound && leaseValue
          ? {
              sourceType: ChatSourceTypeEnum.app,
              sourceId: runningSourceId,
              chatId: runningChatId,
              roundToken: preparedRound.generationToken
            }
          : undefined,
      ...createTransportLeaseCallbacks({
        preparedRound,
        leaseValue,
        setLeaseHandedOff: (handedOff) => {
          leaseHandedOff = handedOff;
        }
      }),
      onCancelUnstartedRound: async (cancelError) => {
        roundFinalized = true;
        await settleUnstartedPreparedRound({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: runningSourceId,
          chatId: runningChatId,
          responseChatItemId,
          preparedRound,
          error: cancelError
        });
      },
      onStarted: async () => {
        await ensureStreamContext();
      },
      writeSseItem: (item) =>
        streamResponseContext?.responseWrite({
          event: item.event as SseResponseEventEnum | undefined,
          data: item.data
        }),
      onDirtyStreamReset: async (dirtyError) => {
        roundFinalized = true;
        const ctx = await ensureStreamContext();
        ctx.writeStreamError(dirtyError);
      },
      onTerminal: async ({ terminal }) => {
        roundFinalized = true;
        const ctx = await ensureStreamContext();
        if (terminal.status === 'error') {
          ctx.writeStreamError(createErrorFromWorkflowTransportPayload(terminal.error));
          return;
        }
        if (terminal.truncated) {
          ctx.writeStreamError(
            new WorkflowServiceUnavailableError({
              reason: 'stream_truncated',
              message: 'Workflow stream output was truncated'
            })
          );
          return;
        }
        ctx.responseWrite(
          workflowSseEvent.done(
            (terminal.doneEvent as SseResponseEventEnum | undefined) ?? SseResponseEventEnum.answer
          )
        );
      },
      onZombieTimeout: async ({ epoch: liveEpoch }) => {
        roundFinalized = true;
        const recovery = await resolveZombieTimeoutRound({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: runningSourceId,
          chatId: runningChatId,
          responseChatItemId,
          shouldPersistChatRound: preparedRound.shouldPersistChatRound,
          shouldFinalizePreparedRound: preparedRound.shouldFinalizePreparedRound,
          runId,
          epoch: liveEpoch
        });
        const ctx = await ensureStreamContext();
        writeZombieTimeoutStreamError({ ctx, recovery });
      }
    });
  } catch (err: any) {
    const { preparedRound } = roundState;
    if (
      !roundFinalized &&
      !leaseHandedOff &&
      preparedRound?.shouldPersistChatRound &&
      roundState.sourceId &&
      roundState.chatId
    ) {
      await settleUnstartedPreparedRound({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: roundState.sourceId,
        chatId: roundState.chatId,
        responseChatItemId: roundState.responseChatItemId,
        preparedRound,
        error: err
      });
    }
    if (err === ChatErrEnum.unAuthChat && !res.headersSent) {
      jsonRes(res, { error: err });
      return;
    }
    if (isWorkflowServiceUnavailableError(err) && !res.headersSent) {
      jsonRes(res, { code: 503, error: err });
      return;
    }
    res.status(500);
    if (streamResponseContext) {
      streamResponseContext.writeStreamError(err);
    } else {
      sseErrRes(res, err);
    }
  } finally {
    await finalizeChatStreamResponse({
      flushResume: () => streamResponseContext?.flushResume(),
      releaseGenerationLease: () =>
        leaseHandedOff ? undefined : roundState.preparedRound?.releaseGenerationLease?.(),
      res
    });
  }
}

export default NextAPI(handler);

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '10mb'
    },
    responseLimit: '20mb'
  }
};
