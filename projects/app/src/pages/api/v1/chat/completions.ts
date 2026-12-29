import type { NextApiRequest, NextApiResponse } from 'next';
import { markProfileError } from '@fastgpt/service/common/profiling';
import { sseErrRes, jsonRes } from '@fastgpt/service/common/response';
import { createClientAbortTracker } from '@fastgpt/service/core/workflow/dispatch/utils/clientAbort';
import {
  ChatSourceEnum,
  ChatSourceTypeEnum,
  NO_RECORD_CHAT_ID
} from '@fastgpt/global/core/chat/constants';
import {
  getWorkflowFileLimits,
  prepareWorkflowFileQuery
} from '@fastgpt/service/core/workflow/utils/fileLimits';
import { getMaxHistoryLimitFromNodes } from '@fastgpt/global/core/workflow/runtime/utils';
import { GPTMessages2Chats } from '@fastgpt/global/core/chat/adapt';
import { getChatItems } from '@fastgpt/service/core/chat/controller';
import { mergeChatRequestVariables } from '@fastgpt/service/core/chat/utils';
import { preChatRound, type PreChatRoundResult } from '@fastgpt/service/core/chat/utils/prepare';
import {
  createGenerationLeaseReleaser,
  finalizeChatStreamResponse
} from '@fastgpt/service/core/chat/generationLease';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { concatHistories } from '@fastgpt/global/core/chat/utils';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import type { UserChatItemType } from '@fastgpt/global/core/chat/type';
import { CompletionsPropsSchema } from '@fastgpt/global/openapi/core/chat/completion/api';

import { NextAPI } from '@/service/middleware/entry';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { serverGetWorkflowToolRunUserQuery } from '@fastgpt/service/core/app/tool/workflowTool/utils';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { getWorkflowToolInputsFromStoreNodes } from '@fastgpt/global/core/app/tool/workflowTool/utils';
import { UserError } from '@fastgpt/global/common/error/utils';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { formatTime2YMDHM } from '@fastgpt/global/common/string/time';
import { LimitTypeEnum, teamFrequencyLimit } from '@fastgpt/service/common/api/frequencyLimit';
import { getIpFromRequest } from '@fastgpt/service/common/geo';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getWorkflowRunTransport } from '@fastgpt/service/core/workflow/transport';
import {
  isWorkflowServiceUnavailableError,
  sanitizeOutLinkError
} from '@fastgpt/service/core/workflow/transport/errors';
import {
  assertWorkflowInputWithinTransportLimit,
  settleUnstartedPreparedRound,
  toTransportUserContent
} from '@fastgpt/service/core/workflow/transport/httpRunner';

import { getWorkflowDatasetCiteRetention } from '@/service/core/workflow/nodeResponse';
import { ensureAppWorkflowLoopbackRegistered } from '@/service/core/workflow/realtimeWorker';
import { runAppChatCompletionsViaTransport } from '@/service/core/workflow/completionsTransport';
import { writeStoppedChatCompletionResponse } from '@fastgpt/service/core/chat/stoppedResponse';
import type { WorkflowStreamResponseContext } from '@fastgpt/service/core/workflow/dispatch/context/streamResponse';
import {
  authChatCompletionHeaderRequest,
  authShareChatRequest
} from '@/service/support/permission/auth/chatCompletion';
import { CHAT_TEST_DRAFT_RESUME_REQUIRED_ERROR } from '@fastgpt/global/core/workflow/checkpoint/type';
import { assertTestChatWriteAccess } from '@fastgpt/service/core/chat/auth';
import { formatInterruptAnswersAsUserContent } from '@fastgpt/service/core/chat/interrupt/service';
import {
  getCompletionStartHookText,
  normalizeCompletionMessages
} from '@fastgpt/service/core/chat/completionMessage';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  ensureAppWorkflowLoopbackRegistered();
  const transport = getWorkflowRunTransport();
  const { body: completionProps } = parseApiInput({ req, bodySchema: CompletionsPropsSchema });
  const {
    chatId,
    appId,
    customUid,
    outLinkAuthData,

    stream,
    messages = [],
    responseChatItemId = getNanoid(),
    metadata,
    authProxy,
    interruptId,
    interruptAnswers
  } = completionProps;
  const { retainDatasetCite } = completionProps;
  let { detail, variables = {} } = completionProps;
  const shareId = outLinkAuthData?.shareId;
  const outLinkUid = outLinkAuthData?.outLinkUid;

  const originIp = getIpFromRequest(req);
  let streamResponseContext: WorkflowStreamResponseContext | undefined;
  let leaseHandedOff = false;
  let roundFinalized = false;
  const roundState = {
    preparedRound: undefined as PreChatRoundResult | undefined,
    sourceId: undefined as string | undefined,
    chatId: undefined as string | undefined,
    responseChatItemId
  };
  const releaseGenerationLeaseOnce = createGenerationLeaseReleaser(() =>
    leaseHandedOff ? undefined : roundState.preparedRound?.releaseGenerationLease
  );
  // 紧贴 try/finally 前挂接 clientAbortTracker：既避免 400 入参异常向 Keep-Alive req.socket 泄漏监听器，
  // 又能同步快照 req.aborted 并覆盖 auth/prepare/preChatRound 期间的客户端主动断连。
  const clientAbortTracker = createClientAbortTracker({ req, res });

  try {
    if (!Array.isArray(messages)) {
      throw new Error('messages is not array');
    }

    /*
      1. auth app permission
      2. auth balance
      3. get app
      4. parse outLink token
    */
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
      sourceName,
      publishSource,
      responseAllData,
      canReadModerationRecords,
      outLinkUserId = customUid,
      hasVerifiedMember,
      isAnonymousVisitor,
      showRunningStatus,
      isTestChat,
      canWrite
    } = await (async () => {
      // share chat
      if (shareId && outLinkUid) {
        if (authProxy) {
          return Promise.reject(ChatErrEnum.unAuthChat);
        }

        const startHookText = getCompletionStartHookText({
          messages,
          fallback: JSON.stringify(variables)
        });

        return authShareChatRequest({
          req,
          shareId,
          outLinkUid,
          chatId,
          question: startHookText
        });
      }

      /* parse req: api or token */
      return authChatCompletionHeaderRequest({
        req,
        appId,
        chatId,
        customUid,
        authProxy,
        showSkillReferences: true
      });
    })();

    // 未发布调试会话（chatTest）禁止借线上已发布 completions 执行或被覆写 publishSource。
    assertTestChatWriteAccess({
      isTestChat: Boolean(isTestChat),
      authType,
      isProxy: Boolean(authProxy),
      canWrite: Boolean(canWrite)
    });
    if (isTestChat) {
      throw new UserError(CHAT_TEST_DRAFT_RESUME_REQUIRED_ERROR);
    }

    if (
      !(await teamFrequencyLimit({
        teamId,
        type: LimitTypeEnum.chat,
        res
      }))
    ) {
      markProfileError();
      return;
    }

    const workflowFileLimits = await getWorkflowFileLimits({ teamId });

    const chatMessages = GPTMessages2Chats({
      messages: await normalizeCompletionMessages({
        messages,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: String(app._id),
        chatId,
        uid: String(outLinkUserId || tmbId),
        ...workflowFileLimits
      })
    });

    pushTrack.teamChatQPM({ teamId });

    const { workflowRetainDatasetCite, jsonRetainDatasetCite } = getWorkflowDatasetCiteRetention({
      requestedRetainDatasetCite: retainDatasetCite,
      showCite: !!showCite,
      isShare: !!shareId
    });
    const isPlugin = app.type === AppTypeEnum.workflowTool;
    const pluginFixedTitle = isPlugin ? variables.cTime || formatTime2YMDHM(new Date()) : undefined;

    const hasInterruptAnswers = Boolean(interruptAnswers && interruptAnswers.length > 0);
    // Check message type
    if (isPlugin) {
      detail = true;
    } else if (!hasInterruptAnswers && messages.length === 0) {
      throw new UserError('messages is empty');
    }

    const workflowVersion = await getAppLatestVersion(app._id, app);
    const { versionId, nodes, chatConfig } = workflowVersion;

    // Get and concat history; hydrate masked passwords before serializing plugin userQuery
    const limit = getMaxHistoryLimitFromNodes(nodes);
    const chatSource = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: String(app._id)
    };
    const [{ histories }, chatDetail] = await Promise.all([
      getChatItems({
        ...chatSource,
        chatId,
        offset: 0,
        limit,
        field: `obj value memories nodeOutputs`
      }),
      injectRepo(ChatRepoToken).findVariablesBySourceChatId({
        ...chatSource,
        chatId
      })
    ]);

    const pluginInputs = isPlugin ? getWorkflowToolInputsFromStoreNodes(nodes) : undefined;
    // Get store variables(Api variable precedence); reject client ciphertexts and hydrate masked passwords
    variables = mergeChatRequestVariables({
      storedVariables: chatDetail?.variables,
      incomingVariables: variables,
      variableConfig: chatConfig?.variables,
      pluginInputs
    });

    // Get obj=Human history
    const userQuestion: UserChatItemType = (() => {
      if (isPlugin) {
        return serverGetWorkflowToolRunUserQuery({
          pluginInputs: pluginInputs ?? [],
          variables,
          files: variables.files
        });
      }

      const latestHumanChat = chatMessages.pop() as UserChatItemType | undefined;
      if (latestHumanChat) {
        return latestHumanChat;
      }
      if (hasInterruptAnswers && interruptAnswers) {
        return formatInterruptAnswersAsUserContent(interruptAnswers);
      }
      throw new Error('User question is empty');
    })();

    // Get chat histories
    const newHistories = concatHistories(histories, chatMessages);
    const entryVariables = variables;
    const runtimeVariables = isPlugin ? {} : variables;

    const source = (() => {
      if (shareId) {
        return ChatSourceEnum.share;
      }
      if (authType === 'apikey') {
        return ChatSourceEnum.api;
      }
      return ChatSourceEnum.online;
    })();

    const {
      query: workflowQuery,
      maxFileAmount,
      maxBytesPerFile
    } = await prepareWorkflowFileQuery({
      teamId,
      chatConfig,
      query: userQuestion.value,
      limits: workflowFileLimits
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
        extraMessages: chatId === NO_RECORD_CHAT_ID ? newHistories : chatMessages,
        ...(metadata ? { metadata } : {})
      },
      'chatCompletions.preCheck'
    );

    const preparedRound = await preChatRound({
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
      responseChatItemId: roundState.responseChatItemId,
      interruptId,
      ...(hasInterruptAnswers ? { interruptAnswers } : {}),
      ...(versionId ? { appVersionId: String(versionId) } : {}),
      fixedTitle: pluginFixedTitle,
      locale: getLocale(req),
      deferTitleGeneration: true,
      stream
    });
    const saveChatId = preparedRound.chatId;
    const finalResponseChatItemId = preparedRound.responseChatItemId;
    const runningAppId = String(app._id);
    roundState.preparedRound = preparedRound;
    roundState.sourceId = runningAppId;
    roundState.chatId = saveChatId;
    roundState.responseChatItemId = finalResponseChatItemId;

    if (preparedRound.stopped) {
      await writeStoppedChatCompletionResponse({
        req,
        res,
        stream,
        detail,
        teamId,
        sourceId: runningAppId,
        chatId: saveChatId,
        showNodeStatus: showRunningStatus,
        variablesConfig: chatConfig?.variables,
        inputVariables: runtimeVariables,
        maxFileAmount
      });
      return;
    }

    await runAppChatCompletionsViaTransport({
      apiVersion: 'v1',
      req,
      res,
      transport,
      clientAbortTracker,
      variableConfig: chatConfig?.variables,
      preparedRound,
      teamId,
      tmbId: String(tmbId),
      uid: String(outLinkUserId || tmbId),
      runningAppId,
      versionId: versionId ? String(versionId) : undefined,
      saveChatId,
      finalResponseChatItemId,
      stream,
      detail,
      showCite: Boolean(showCite),
      showFullText,
      canDownloadSource,
      showRunningStatus: showRunningStatus ?? true,
      responseAllData: Boolean(responseAllData),
      canReadModerationRecords: Boolean(canReadModerationRecords),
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
      pluginFixedTitle,
      originIp,
      workflowUserQuestion,
      newHistories,
      chatMessages,
      historyLimit: limit,
      maxFileAmount,
      maxBytesPerFile,
      runtimeVariables,
      entryVariables,
      metadata,
      getStreamResponseContext: () => streamResponseContext,
      setStreamResponseContext: (ctx) => {
        streamResponseContext = ctx;
      },
      setLeaseHandedOff: (handedOff) => {
        leaseHandedOff = handedOff;
      },
      markRoundFinalized: () => {
        roundFinalized = true;
      },
      releaseGenerationLeaseOnce
    });
  } catch (err) {
    markProfileError(err);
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
    const visibleErr = shareId ? sanitizeOutLinkError(err) : err;
    if (isWorkflowServiceUnavailableError(visibleErr) && !res.headersSent) {
      await releaseGenerationLeaseOnce();
      jsonRes(res, {
        code: 503,
        error: visibleErr
      });
      return;
    }
    if (stream) {
      if (streamResponseContext) {
        streamResponseContext.writeStreamError(visibleErr);
      } else {
        sseErrRes(res, visibleErr);
      }
    } else {
      await releaseGenerationLeaseOnce();
      jsonRes(res, {
        code: 500,
        error: visibleErr
      });
    }
  } finally {
    clientAbortTracker.cleanup();
    await finalizeChatStreamResponse({
      stream,
      flushResume: () => streamResponseContext?.flushResume(),
      releaseGenerationLease: releaseGenerationLeaseOnce,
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
    responseLimit: '10mb'
  }
};
