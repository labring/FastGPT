import { assertChatPublishSource } from '@fastgpt/service/core/chat/publishSource/utils';
import type { NextApiRequest, NextApiResponse } from 'next';
import { sseErrRes, jsonRes } from '@fastgpt/service/common/response';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { dispatchWorkFlow } from '@fastgpt/service/core/workflow/dispatch';
import {
  getWorkflowFileLimits,
  prepareWorkflowFileQuery
} from '@fastgpt/service/core/workflow/utils/fileLimits';
import {
  getWorkflowEntryNodeIds,
  getMaxHistoryLimitFromNodes,
  storeEdges2RuntimeEdges
} from '@fastgpt/global/core/workflow/runtime/utils';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';
import { reconcilePendingInteractiveCards } from '@fastgpt/service/core/chat/interactiveCard';
import { storeNodes2RuntimeNodes } from '@fastgpt/global/common/workflow/runtime';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import { GPTMessages2Chats } from '@fastgpt/global/core/chat/adapt';
import { getChatItems } from '@fastgpt/service/core/chat/controller';
import {
  type Props as SaveChatProps,
  failChatRound,
  finalizeChatRound,
  updateInteractiveChat
} from '@fastgpt/service/core/chat/saveChat';
import { preChatRound, type PreChatRoundResult } from '@fastgpt/service/core/chat/utils/prepare';
import {
  createGenerationLeaseReleaser,
  finalizeChatStreamResponse
} from '@fastgpt/service/core/chat/generationLease';
import { createGeneratedChatTitleSender } from '@fastgpt/service/core/chat/title';
import { authOutLinkChatStart } from '@fastgpt/service/support/permission/publish/authChat';
import { appRecordService } from '@fastgpt/service/core/app/record/service';
import { pushResult2Remote, addOutLinkUsage } from '@fastgpt/service/support/outLink/tools';
import { getUsageSourceByAuthType } from '@fastgpt/global/support/wallet/usage/tools';
import {
  concatHistories,
  removeAIResponseCite,
  removeEmptyUserInput,
  stripModerationRecordsFromNodeResponses
} from '@fastgpt/global/core/chat/utils';
import { updateApiKeyUsage } from '@fastgpt/service/support/openapi/tools';
import { getRunningUserInfoByTmbId } from '@fastgpt/service/support/user/team/utils';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { type AuthOutLinkChatProps } from '@fastgpt/global/support/outLink/api';
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { type AIChatItemType, type UserChatItemType } from '@fastgpt/global/core/chat/type';
import { NextAPI } from '@/service/middleware/entry';
import { markProfileError } from '@fastgpt/service/common/profiling';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import { createWorkflowResourceContext } from '@fastgpt/service/core/workflow/dispatch/context/resource';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  serverGetWorkflowToolRunUserQuery,
  updateWorkflowToolInputByVariables
} from '@fastgpt/service/core/app/tool/workflowTool/utils';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { getWorkflowToolInputsFromStoreNodes } from '@fastgpt/global/core/app/tool/workflowTool/utils';
import { UserError } from '@fastgpt/global/common/error/utils';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { formatTime2YMDHM } from '@fastgpt/global/common/string/time';
import { LimitTypeEnum, teamFrequencyLimit } from '@fastgpt/service/common/api/frequencyLimit';
import { getIpFromRequest } from '@fastgpt/service/common/geo';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';
import {
  type AuthResponseType,
  CompletionsPropsSchema
} from '@fastgpt/global/openapi/core/chat/completion/api';

import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  filterWorkflowFinalResponseData,
  getWorkflowDatasetCiteRetention,
  getWorkflowFinalResponseData,
  getWorkflowFinalResponseError,
  shouldRetainWorkflowNodeResponses
} from '@/service/core/workflow/nodeResponse';
import { formatCompletionResponseContent } from '@/service/core/chat/utils';
import { writeStoppedChatCompletionResponse } from '@fastgpt/service/core/chat/stoppedResponse';
import {
  createModerationFilteredWorkflowResponse,
  createWorkflowStreamResponseContext,
  type WorkflowStreamResponseContext
} from '@fastgpt/service/core/workflow/dispatch/context/streamResponse';
import { authChatCompletionHeaderRequest } from '@/service/support/permission/auth/chatCompletion';
import { buildChatSourceQuery } from '@fastgpt/service/core/chat/source';
import {
  getCompletionStartHookText,
  normalizeCompletionMessages
} from '@fastgpt/service/core/chat/completionMessage';
const logger = getLogger(LogCategories.MODULE.CHAT.ITEM);

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const completionBody = parseApiInput({ req, bodySchema: CompletionsPropsSchema }).body;
  const {
    chatId,
    appId,
    customUid,
    outLinkAuthData,

    stream,
    messages,
    responseChatItemId,
    metadata,
    authProxy,
    interruptId,
    interruptAction
  } = completionBody;
  const { retainDatasetCite } = completionBody;
  let { detail, variables } = completionBody;
  const shareId = outLinkAuthData?.shareId;
  const outLinkUid = outLinkAuthData?.outLinkUid;

  const originIp = getIpFromRequest(req);

  const startTime = Date.now();
  let streamResponseContext: WorkflowStreamResponseContext | undefined;
  let titleSender: ReturnType<typeof createGeneratedChatTitleSender> | undefined;
  const roundState = {
    preparedRound: undefined as PreChatRoundResult | undefined,
    sourceId: undefined as string | undefined,
    chatId: undefined as string | undefined,
    responseChatItemId: responseChatItemId || getNanoid(24)
  };
  const releaseGenerationLeaseOnce = createGenerationLeaseReleaser(
    () => roundState.preparedRound?.releaseGenerationLease
  );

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
      authType,
      sourceName,
      publishSource,
      apikey,
      responseAllData,
      canReadModerationRecords,
      outLinkUserId = customUid,
      hasVerifiedMember,
      isAnonymousVisitor,
      showRunningStatus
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

        return authShareChat({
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

    // Check message type
    if (isPlugin) {
      detail = true;
    } else {
      if (messages.length === 0) {
        throw new UserError('messages is empty');
      }
    }

    const workflowVersion = await getAppLatestVersion(app._id, app);
    const { versionId, nodes, edges, chatConfig, resources } = workflowVersion;

    // Get obj=Human history
    const userQuestion: UserChatItemType = (() => {
      if (isPlugin) {
        return serverGetWorkflowToolRunUserQuery({
          pluginInputs: getWorkflowToolInputsFromStoreNodes(nodes),
          variables,
          files: variables.files
        });
      }

      const latestHumanChat = chatMessages.pop() as UserChatItemType | undefined;
      if (!latestHumanChat) {
        throw new Error('User question is empty');
      }
      return latestHumanChat;
    })();

    // Get and concat history;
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
      MongoChat.findOne(
        {
          ...buildChatSourceQuery({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: String(app._id)
          }),
          chatId
        },
        'source variableList variables'
      )
    ]);

    // Get store variables(Api variable precedence)
    if (chatDetail?.variables) {
      variables = {
        ...chatDetail.variables,
        ...variables
      };
    }

    // Get chat histories
    const newHistories = concatHistories(histories, chatMessages);

    // Get runtimeNodes
    let runtimeNodes = storeNodes2RuntimeNodes(nodes, getWorkflowEntryNodeIds(nodes));
    const entryVariables = variables;
    if (isPlugin) {
      // Assign values to runtimeNodes using variables
      runtimeNodes = updateWorkflowToolInputByVariables({
        nodes: runtimeNodes,
        variables,
        inputFormat: 'legacyForm'
      });
      // Plugin runtime does not need global variables(It has been injected into the pluginInputNode)
      variables = {};
    }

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
      interruptAction,
      fixedTitle: pluginFixedTitle,
      locale: getLocale(req)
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
        inputVariables: variables,
        maxFileAmount
      });
      return;
    }

    streamResponseContext = await createWorkflowStreamResponseContext({
      req,
      res,
      stream,
      detail,
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: runningAppId,
      chatId: saveChatId,
      generationToken: preparedRound.generationToken,
      responseId: saveChatId,
      showNodeStatus: showRunningStatus
    });
    const shouldCollectFinalResponseData = shouldRetainWorkflowNodeResponses({
      apiVersion: 'v2',
      stream,
      detail,
      isShare: !!shareId
    });
    titleSender = createGeneratedChatTitleSender({
      titleGeneration: preparedRound.titleGeneration,
      stream,
      detail,
      writeChatTitle: streamResponseContext.responseWrite
    });
    if (stream) {
      void titleSender.start();
    }

    const checkpointContext = createWorkflowCheckpointContext(
      preparedRound.activeCheckpoint
        ? {
            checkpoint: preparedRound.activeCheckpoint,
            answeringInterrupt: preparedRound.answeringInterrupt
          }
        : undefined
    );
    // 持锁拿到权威断点后直接零查询对账：将已过期（7d TTL）或历史已答的 pending 卡片投影为 expired/submitted。
    const reconciledHistories = await reconcilePendingInteractiveCards({
      histories: newHistories,
      hasMoreNext: false,
      activeCheckpoint: preparedRound.activeCheckpoint ?? null
    });

    /* start flow controller */
    const {
      flowUsages,
      assistantResponses,
      newVariables,
      durationSeconds,
      system_memories,
      customFeedbacks,
      workflowRuntimeSummary,
      flatNodeResponses,
      workflowSuspendResult,
      usageId: workflowUsageId,
      stopped
    } = await dispatchWorkFlow({
      apiVersion: 'v2',
      res,
      lang: getLocale(req),
      requestOrigin: req.headers.origin,
      mode: 'chat',

      usageSource: getUsageSourceByAuthType({ shareId, authType }),
      usageId: preparedRound.activeCheckpoint?.usageId,
      runningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: String(app._id),
        name: app.name,
        teamId: String(app.teamId),
        tmbId: String(app.tmbId)
      },
      runningUserInfo: {
        ...(await getRunningUserInfoByTmbId(tmbId)),
        ...(hasVerifiedMember && !isAnonymousVisitor ? { hasVerifiedMember: true } : {}),
        ...(isAnonymousVisitor ? { isAnonymousVisitor: true } : {})
      },
      uid: String(outLinkUserId || tmbId),

      chatId: saveChatId,
      responseChatItemId: finalResponseChatItemId,
      runtimeNodes,
      runtimeEdges: storeEdges2RuntimeEdges(edges),
      variables,
      query: removeEmptyUserInput(workflowQuery),
      maxFileAmount,
      maxBytesPerFile,
      checkpointContext,
      chatConfig,
      resourceContext: createWorkflowResourceContext({
        resources,
        teamId
      }),
      histories: reconciledHistories,
      stream,
      retainDatasetCite: workflowRetainDatasetCite,
      workflowStreamResponse: createModerationFilteredWorkflowResponse({
        responseWrite: streamResponseContext.responseWrite,
        canReadModerationRecords
      }),
      responseAllData,
      responseDetail: showCite,
      nodeResponseWriteConfig: {
        persistToDb: preparedRound.shouldPersistChatRound,
        retainInMemory: shouldCollectFinalResponseData
      }
    });

    const aiResponse: AIChatItemType & { dataId?: string } = {
      dataId: finalResponseChatItemId,
      obj: ChatRoleEnum.AI,
      value: assistantResponses,
      memories: system_memories,
      customFeedbacks
    };

    const params: SaveChatProps = {
      ...chatSource,
      chatId: saveChatId,
      versionId,
      teamId,
      tmbId: tmbId,
      nodes,
      appChatConfig: chatConfig,
      variables: newVariables,
      outLinkUid: outLinkUserId,
      source,
      publishSource: preparedRound.publishSource,
      sourceName: sourceName || '',
      userContent: workflowUserQuestion,
      aiContent: aiResponse,
      metadata,
      systemMetadata: {
        originIp
      },
      workflowRuntimeSummary,
      durationSeconds,
      workflowSuspendResult,
      usageId: workflowUsageId,
      stopped
    };
    if (preparedRound.activeCheckpoint && preparedRound.answeringInterrupt) {
      await updateInteractiveChat({
        activeCheckpoint: preparedRound.activeCheckpoint,
        answeringInterrupt: preparedRound.answeringInterrupt,
        shouldFinalizePreparedRound: preparedRound.shouldFinalizePreparedRound,
        ...params
      });
    } else if (preparedRound.shouldFinalizePreparedRound) {
      await finalizeChatRound(params);
    }
    const isOwnerUse = !shareId;
    if (isOwnerUse && source === ChatSourceEnum.online) {
      await appRecordService.recordUsage({
        appId: runningAppId,
        tmbId,
        teamId
      });
    }

    logger.info(`completions running time: ${(Date.now() - startTime) / 1000}s`);

    /* select fe response field */
    const finalResponseData = getWorkflowFinalResponseData({
      flatNodeResponses,
      shouldCollect: shouldCollectFinalResponseData
    });
    const finalError = getWorkflowFinalResponseError({
      workflowRuntimeSummary,
      finalResponseData
    });
    const feResponseData = filterWorkflowFinalResponseData({
      responseData: finalResponseData,
      responseAllData,
      responseDetail: showCite,
      canReadModerationRecords
    });

    if (stream) {
      if (!stopped) {
        await titleSender.send();
      }
      titleSender.close();

      streamResponseContext.responseWrite(workflowSseEvent.answerStop());

      streamResponseContext.responseWrite(
        workflowSseEvent.done(detail ? SseResponseEventEnum.answer : undefined)
      );
    } else {
      const generatedTitle = stopped ? undefined : await titleSender.send();
      titleSender.close();
      const formatResponseContent = removeAIResponseCite(assistantResponses, jsonRetainDatasetCite);
      const formattdResponse = formatCompletionResponseContent({
        responseContent: formatResponseContent,
        detail,
        includeLegacyType: false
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
    }

    const totalPoints = flowUsages.reduce((sum, item) => sum + (item.totalPoints || 0), 0);
    if (shareId) {
      pushResult2Remote({
        outLinkUid,
        shareId,
        appName: app.name,
        flowResponses: stripModerationRecordsFromNodeResponses(finalResponseData),
        chatId: saveChatId
      });
      void Promise.resolve(
        addOutLinkUsage({
          shareId,
          totalPoints
        })
      ).catch(() => undefined);
    }
    if (apikey) {
      updateApiKeyUsage({
        apikey,
        totalPoints
      });
    }

    if (finalError) markProfileError(finalError);
  } catch (err) {
    markProfileError(err);
    const { preparedRound } = roundState;
    if (preparedRound?.shouldPersistChatRound && roundState.sourceId && roundState.chatId) {
      if (preparedRound.shouldFinalizePreparedRound) {
        await failChatRound({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: roundState.sourceId,
          chatId: roundState.chatId,
          responseChatItemId: roundState.responseChatItemId,
          error: err
        });
      }
    }
    if (stream) {
      titleSender?.close();
      if (streamResponseContext) {
        streamResponseContext.writeStreamError(err);
      } else {
        sseErrRes(res, err);
      }
    } else {
      await releaseGenerationLeaseOnce();
      const errKey = typeof err === 'string' ? err : (err as Error)?.message;
      jsonRes(res, {
        code: errKey === ChatErrEnum.chatIsGenerating ? 409 : 500,
        error: err
      });
    }
  } finally {
    // 失败状态写入再次报错时，也必须等待续流缓存收尾并释放生成租约后再关闭响应。
    await finalizeChatStreamResponse({
      stream,
      flushResume: () => streamResponseContext?.flushResume(),
      releaseGenerationLease: releaseGenerationLeaseOnce,
      res
    });
  }
}
export default NextAPI(handler);

const authShareChat = async ({
  chatId,
  req,
  ...data
}: AuthOutLinkChatProps & {
  shareId: string;
  chatId?: string;
  req: NextApiRequest;
}): Promise<AuthResponseType> => {
  const {
    teamId,
    tmbId,
    hasVerifiedMember,
    appId,
    authType,
    showCite,
    showRunningStatus,
    showSkillReferences,
    uid,
    publishSource,
    sourceName
  } = await authOutLinkChatStart({ ...data, req });
  const app = await MongoApp.findById(appId).lean();

  if (!app) {
    return Promise.reject('app is empty');
  }

  // get chat
  const chat = await MongoChat.findOne({
    ...buildChatSourceQuery({ sourceType: ChatSourceTypeEnum.app, sourceId: String(appId) }),
    chatId
  }).lean();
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
    // 工作流工具的分享运行需要把完整节点链路返回给运行面板；普通对话仍按公开字段过滤。
    responseAllData: app.type === AppTypeEnum.workflowTool,
    showCite,
    outLinkUserId: uid,
    hasVerifiedMember,
    isAnonymousVisitor: !hasVerifiedMember,
    showRunningStatus,
    showSkillReferences
  };
};
export const config = {
  api: {
    bodyParser: {
      sizeLimit: '10mb'
    },
    responseLimit: '10mb'
  }
};
