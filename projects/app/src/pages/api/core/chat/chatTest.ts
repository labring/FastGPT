import { createWorkflowResourceContext } from '@fastgpt/service/core/workflow/dispatch/context/resource';
import type { NextApiRequest, NextApiResponse } from 'next';
import { sseErrRes } from '@fastgpt/service/common/response';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import type { AIChatItemType, UserChatItemType } from '@fastgpt/global/core/chat/type';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { dispatchWorkFlow } from '@fastgpt/service/core/workflow/dispatch';
import { prepareWorkflowFileQuery } from '@fastgpt/service/core/workflow/utils/fileLimits';
import { getRunningUserInfoByTmbId } from '@fastgpt/service/support/user/team/utils';
import { concatHistories, removeEmptyUserInput } from '@fastgpt/global/core/chat/utils';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  serverGetWorkflowToolRunUserQuery,
  updateWorkflowToolInputByVariables
} from '@fastgpt/service/core/app/tool/workflowTool/utils';
import { NextAPI } from '@/service/middleware/entry';
import { GPTMessages2Chats } from '@fastgpt/global/core/chat/adapt';
import {
  getMaxHistoryLimitFromNodes,
  getWorkflowEntryNodeIds,
  storeEdges2RuntimeEdges
} from '@fastgpt/global/core/workflow/runtime/utils';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';
import { reconcilePendingInteractiveCards } from '@fastgpt/service/core/chat/interactiveCard';
import { storeNodes2RuntimeNodes } from '@fastgpt/global/common/workflow/runtime';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import { getWorkflowToolInputsFromStoreNodes } from '@fastgpt/global/core/app/tool/workflowTool/utils';
import { getChatItems } from '@fastgpt/service/core/chat/controller';
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import {
  failChatRound,
  finalizeChatRound,
  updateInteractiveChat
} from '@fastgpt/service/core/chat/saveChat';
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
import {
  createWorkflowStreamResponseContext,
  type WorkflowStreamResponseContext
} from '@fastgpt/service/core/workflow/dispatch/context/streamResponse';
import { buildChatSourceQuery } from '@fastgpt/service/core/chat/source';
import { APP_SANDBOX_ENABLED_CHAT_METADATA_KEY } from '@fastgpt/global/core/ai/sandbox/constants';
import { isAppSandboxEnabledInNodes } from '@fastgpt/global/common/app/workflow';
import { prepareAppWorkflowResources } from '@fastgpt/service/core/app/resource/service';
import { getAppDraftWorkflow } from '@fastgpt/service/core/app/version/controller';
import { assertNodesTeamSecretAccess } from '@fastgpt/service/core/plugin/secret/nodeGuard';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  let streamResponseContext: WorkflowStreamResponseContext | undefined;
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
    interruptAction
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
  // console.log(JSON.stringify(chatMessages, null, 2), '====', chatMessages.length);

  try {
    /* user auth */
    // 测试对话会执行请求体传入的节点定义（包括代码节点），需要写入权限
    const { app, teamId, tmbId, isRoot } = await authApp({
      req,
      authToken: true,
      appId,
      per: WritePermissionVal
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
        loadPreviousNodes: async () => (await getAppDraftWorkflow(app._id, app)).nodes,
        teamId: String(app.teamId),
        tmbId
      })
    ]);
    const resourceContext = createWorkflowResourceContext({ resources, teamId, isRoot });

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

    // 获取用户问题
    const userQuestion: UserChatItemType = await (async () => {
      if (isPlugin) {
        return serverGetWorkflowToolRunUserQuery({
          pluginInputs: getWorkflowToolInputsFromStoreNodes(nodes),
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

      const latestHumanChat = chatMessages.pop() as UserChatItemType;
      if (!latestHumanChat) {
        throw new UserError('User question is empty');
      }
      return latestHumanChat;
    })();

    // 获取历史记录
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
        field: `obj value memories`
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
      // auth balance
    ]);

    // 把旧的历史变量值写入
    if (chatDetail?.variables) {
      variables = {
        ...chatDetail.variables,
        ...variables
      };
    }

    const newHistories = concatHistories(histories, chatMessages);

    // Get runtimeNodes
    let runtimeNodes = storeNodes2RuntimeNodes(nodes, getWorkflowEntryNodeIds(nodes));
    const entryVariables = variables;
    if (isPlugin) {
      runtimeNodes = updateWorkflowToolInputByVariables(runtimeNodes, variables);
      variables = {};
    }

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
      interruptAction,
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
      showNodeStatus: true
    });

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

    /* start process */
    const {
      assistantResponses,
      system_memories,
      newVariables,
      durationSeconds,
      customFeedbacks,
      workflowRuntimeSummary,
      workflowSuspendResult,
      usageId: workflowUsageId,
      stopped
    } = await dispatchWorkFlow({
      apiVersion: 'v2',
      res,
      lang: getLocale(req),
      requestOrigin: req.headers.origin,
      mode: 'test',
      usageSource: UsageSourceEnum.fastgpt,
      usageId: preparedRound.activeCheckpoint?.usageId,

      uid: tmbId,

      runningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: runningSourceId,
        name: appName,
        teamId: app.teamId,
        tmbId: app.tmbId
      },
      runningUserInfo: {
        ...(await getRunningUserInfoByTmbId(tmbId)),
        hasVerifiedMember: true
      },

      chatId: runningChatId,
      responseChatItemId,
      runtimeNodes,
      runtimeEdges: storeEdges2RuntimeEdges(edges),
      variables,
      query: removeEmptyUserInput(workflowQuery),
      maxFileAmount,
      maxBytesPerFile,
      checkpointContext,
      chatConfig,
      histories: reconciledHistories,
      stream: true,
      workflowStreamResponse: streamResponseContext.responseWrite,
      responseDetail: true,
      nodeResponseWriteConfig: {
        persistToDb: preparedRound.shouldPersistChatRound,
        retainInMemory: false
      },
      resourceContext
    });

    const aiResponse: AIChatItemType & { dataId?: string } = {
      dataId: responseChatItemId,
      obj: ChatRoleEnum.AI,
      value: assistantResponses,
      memories: system_memories,
      customFeedbacks
    };
    const params = {
      ...chatSource,
      chatId: runningChatId,
      teamId,
      tmbId: tmbId,
      nodes,
      appChatConfig: chatConfig,
      variables: newVariables,
      source,
      sourceName: appName || '',
      userContent: workflowUserQuestion,
      aiContent: aiResponse,
      durationSeconds,
      systemMetadata: {
        originIp,
        [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: appSandboxEnabled
      },
      workflowRuntimeSummary,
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

    streamResponseContext.responseWrite(workflowSseEvent.answerStop());
    streamResponseContext.responseWrite(workflowSseEvent.done(SseResponseEventEnum.answer));
  } catch (err: any) {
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
    res.status(500);
    if (streamResponseContext) {
      streamResponseContext.writeStreamError(err);
    } else {
      sseErrRes(res, err);
    }
  } finally {
    // 错误状态写入再次失败时，也要等待续流缓存收尾并释放生成租约后再关闭响应。
    await finalizeChatStreamResponse({
      flushResume: () => streamResponseContext?.flushResume(),
      releaseGenerationLease: () => roundState.preparedRound?.releaseGenerationLease?.(),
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
