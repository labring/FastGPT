import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { OutLinkErrEnum } from '@fastgpt/global/common/error/code/outLink';
import { removeDatasetCiteText } from '@fastgpt/global/core/ai/llm/utils';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getWorkflowToolInputsFromStoreNodes } from '@fastgpt/global/core/app/tool/workflowTool/utils';
import {
  ChatFileTypeEnum,
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { type AIChatItemType, type UserChatItemType } from '@fastgpt/global/core/chat/type';
import { removeEmptyUserInput } from '@fastgpt/global/core/chat/utils';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  getWorkflowEntryNodeIds,
  storeEdges2RuntimeEdges
} from '@fastgpt/global/core/workflow/runtime/utils';
import { storeNodes2RuntimeNodes } from '@fastgpt/global/common/workflow/runtime';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { McpOutLinkAppTypes, PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { McpOutLinkAppSchema } from '@fastgpt/global/support/outLink/type';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import {
  LimitTypeEnum,
  assertTeamFrequencyLimit
} from '@fastgpt/service/common/api/frequencyLimit';
import { markProfileError, profileStage, setProfileMeta } from '@fastgpt/service/common/profiling';
import { isProVersion } from '@fastgpt/service/common/system/constants';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import {
  serverGetWorkflowToolRunUserQuery,
  updateWorkflowToolInputByVariables
} from '@fastgpt/service/core/app/tool/workflowTool/utils';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import {
  failChatRound,
  finalizeChatRound,
  type Props as SaveChatProps
} from '@fastgpt/service/core/chat/saveChat';
import { preChatRound } from '@fastgpt/service/core/chat/utils/prepare';
import { dispatchWorkFlow } from '@fastgpt/service/core/workflow/dispatch';
import { createWorkflowResourceContext } from '@fastgpt/service/core/workflow/dispatch/context/resource';
import { getWorkflowRuntimeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import { prepareWorkflowFileQuery } from '@fastgpt/service/core/workflow/utils/fileLimits';
import { authOutLinkLimit } from '@fastgpt/service/support/outLink/runtime/auth';
import { addOutLinkUsage } from '@fastgpt/service/support/outLink/tools';
import { authAppByTmbId } from '@fastgpt/service/support/permission/app/auth';
import { loadOutlinkProviderConfig } from '@fastgpt/service/support/permission/publish/authLink';
import { assertCancellation } from '@fastgpt/service/support/user/account/cancellation/guard';
import { buildActiveOrPendingLeaveMemberFilter } from '@fastgpt/service/support/user/team/controller';
import { MongoTeamMember } from '@fastgpt/service/support/user/team/teamMemberSchema';
import { MongoTeam } from '@fastgpt/service/support/user/team/teamSchema';
import { getRunningUserInfoByTmbId } from '@fastgpt/service/support/user/team/utils';
import { type Tool } from '@modelcontextprotocol/sdk/types.js';
import { pluginNodes2InputSchema, workflow2InputSchema } from '../../mcp/utils';

const stringifyMcpPluginOutput = (pluginOutput: unknown) => {
  if (pluginOutput === undefined || pluginOutput === null) {
    return 'Can not get response from plugin';
  }
  return JSON.stringify(pluginOutput);
};

const assertOutLinkTeamUsable = async (outLink: { teamId: string; tmbId: string }) => {
  const [team, publisher] = await Promise.all([
    MongoTeam.exists({ _id: outLink.teamId, deleteTime: null }),
    MongoTeamMember.findOne(
      {
        _id: outLink.tmbId,
        teamId: outLink.teamId,
        ...buildActiveOrPendingLeaveMemberFilter()
      },
      'userId'
    ).lean()
  ]);

  if (!team || !publisher) {
    return Promise.reject(ERROR_ENUM.unAuthorization);
  }

  await assertCancellation({
    teamId: String(outLink.teamId),
    userId: String(publisher.userId)
  });
};

const loadMcpOutLinkContext = async (shareId: string) => {
  const outLink = await profileStage({ event: 'outLinkMcp.read' }, () =>
    loadOutlinkProviderConfig({
      shareId,
      channel: PublishChannelEnum.mcp,
      appSchema: McpOutLinkAppSchema
    })
  );

  await profileStage({ event: 'team.check' }, () =>
    assertOutLinkTeamUsable({
      teamId: String(outLink.teamId),
      tmbId: String(outLink.tmbId)
    })
  );

  const app = await profileStage({ event: 'app.read' }, () =>
    MongoApp.findOne({
      _id: outLink.appId,
      teamId: outLink.teamId,
      deleteTime: null,
      type: { $in: McpOutLinkAppTypes }
    }).lean()
  );

  if (!app) {
    return Promise.reject(OutLinkErrEnum.linkUnInvalid);
  }

  return { outLink, app };
};

/**
 * 通过 OutLink shareId 获取单应用 MCP 发布的工具定义（仅单个工具）。
 */
export const getOutLinkMcpTools = async (shareId: string): Promise<Tool[]> => {
  const { outLink, app } = await loadMcpOutLinkContext(shareId);
  const version = await profileStage({ event: 'app.version' }, () =>
    getAppLatestVersion(app._id, app)
  );

  const isPlugin = Boolean(
    version.nodes.find((node) => node.flowNodeType === FlowNodeTypeEnum.pluginInput)
  );

  return [
    {
      name: outLink.app.toolName,
      description: outLink.app.description,
      inputSchema: isPlugin
        ? pluginNodes2InputSchema(version.nodes)
        : workflow2InputSchema(version.chatConfig)
    }
  ];
};

/**
 * 通过 OutLink shareId 调用单应用 MCP 发布的工具，按 OutLink 限流与配额执行并累计用量。
 */
export const callOutLinkMcpTool = async ({
  shareId,
  toolName,
  inputs
}: {
  shareId: string;
  toolName: string;
  inputs: Record<string, any>;
}): Promise<string> => {
  setProfileMeta({ toolName });

  const { outLink, app } = await loadMcpOutLinkContext(shareId);

  if (toolName !== outLink.app.toolName) {
    return Promise.reject(CommonErrEnum.missingParams);
  }

  // 商业版执行过期时间、最大积分与 QPM 校验；MCP 发布不支持外部身份验证，显式忽略 hookUrl。
  if (isProVersion() && outLink.limit) {
    const { hookUrl: _ignoredHookUrl, ...mcpLimit } = outLink.limit;
    await profileStage({ event: 'outLink.limit' }, () =>
      authOutLinkLimit({
        outLink: {
          ...outLink,
          app: undefined,
          limit: mcpLimit
        },
        outLinkUid: outLink.shareId,
        question: typeof inputs.question === 'string' ? inputs.question : ''
      })
    );
  }

  const effectiveTmbId = String(outLink.tmbId);
  await profileStage({ event: 'app.auth', params: { appId: String(app._id) } }, () =>
    authAppByTmbId({
      tmbId: effectiveTmbId,
      appId: String(app._id),
      per: ReadPermissionVal
    })
  );

  await profileStage({ event: 'team.frequency' }, () =>
    assertTeamFrequencyLimit({
      teamId: String(app.teamId),
      type: LimitTypeEnum.chat
    })
  );

  const isPlugin = app.type === AppTypeEnum.workflowTool;
  const pluginFixedTitle = isPlugin ? 'Mcp call' : undefined;

  const { versionId, nodes, edges, chatConfig, resources } = await profileStage(
    { event: 'app.version', params: { appId: String(app._id) } },
    () => getAppLatestVersion(app._id, app)
  );

  setProfileMeta({
    appId: String(app._id),
    isPlugin,
    nodeCount: nodes.length
  });

  let variables: Record<string, any> = { ...inputs };
  const userQuestion: UserChatItemType = (() => {
    if (isPlugin) {
      return serverGetWorkflowToolRunUserQuery({
        pluginInputs: getWorkflowToolInputsFromStoreNodes(nodes),
        variables
      });
    }
    return {
      obj: ChatRoleEnum.Human,
      value: [
        ...(Array.isArray(variables.fileUrlList) ? variables.fileUrlList : []).map(
          (url: string) => ({
            file: {
              type: ChatFileTypeEnum.unknown,
              name: url,
              url
            }
          })
        ),
        {
          text: {
            content: variables.question
          }
        }
      ]
    };
  })();

  let runtimeNodes = storeNodes2RuntimeNodes(nodes, getWorkflowEntryNodeIds(nodes));
  const entryVariables = { ...variables };
  if (isPlugin) {
    runtimeNodes = updateWorkflowToolInputByVariables(runtimeNodes, variables);
    variables = {};
  } else {
    delete variables.question;
    delete variables.fileUrlList;
    delete entryVariables.question;
    delete entryVariables.fileUrlList;
  }

  const chatId = getNanoid();
  const responseChatItemId = getNanoid(24);
  const chatSource = {
    sourceType: ChatSourceTypeEnum.app,
    sourceId: String(app._id)
  };
  const {
    query: workflowQuery,
    maxFileAmount,
    maxBytesPerFile
  } = await profileStage({ event: 'file.limit' }, () =>
    prepareWorkflowFileQuery({
      teamId: String(app.teamId),
      chatConfig,
      query: userQuestion.value
    })
  );
  const workflowUserQuestion: UserChatItemType = {
    ...userQuestion,
    value: workflowQuery
  };
  const publishSource = {
    type: ChatSourceEnum.mcpPublish,
    id: String(outLink._id)
  };
  const preparedRound = await profileStage({ event: 'chat.prepare' }, () =>
    preChatRound({
      ...chatSource,
      chatId,
      teamId: String(app.teamId),
      tmbId: effectiveTmbId,
      source: ChatSourceEnum.mcpPublish,
      publishSource,
      sourceName: outLink.name,
      userContent: workflowUserQuestion,
      variables: entryVariables,
      responseChatItemId,
      fixedTitle: pluginFixedTitle
    })
  );
  if (preparedRound.stopped) {
    return '';
  }

  let chatRoundFinalized = false;

  try {
    // 无身份验证渠道：以发布者作为运行归属，但显式标记未校验终端成员身份（与免登录窗口一致）。
    const runningUserInfo = await profileStage({ event: 'runningUser.read' }, async () => ({
      ...(await getRunningUserInfoByTmbId(effectiveTmbId)),
      hasVerifiedMember: false
    }));
    const resourceContext = createWorkflowResourceContext({
      resources,
      teamId: app.teamId
    });

    const {
      flowUsages,
      assistantResponses,
      newVariables,
      durationSeconds,
      system_memories,
      workflowRuntimeSummary
    } = await profileStage(
      { event: 'workflow.dispatch', params: { nodeCount: runtimeNodes.length } },
      () =>
        dispatchWorkFlow({
          chatId: preparedRound.chatId,
          mode: 'chat',
          usageSource: UsageSourceEnum.mcpPublish,
          runningAppInfo: {
            sourceType: ChatSourceTypeEnum.app,
            sourceId: String(app._id),
            name: app.name,
            teamId: String(app.teamId),
            tmbId: String(app.tmbId)
          },
          runningUserInfo,
          uid: effectiveTmbId,
          runtimeNodes,
          runtimeEdges: storeEdges2RuntimeEdges(edges),
          resourceContext,
          variables,
          responseChatItemId: preparedRound.responseChatItemId,
          query: removeEmptyUserInput(workflowQuery),
          maxFileAmount,
          maxBytesPerFile,
          chatConfig,
          histories: [],
          stream: false,
          nodeResponseWriteConfig: {
            persistToDb: true,
            retainInMemory: false
          }
        })
    );

    if (workflowRuntimeSummary?.errorCount || workflowRuntimeSummary?.errorText) {
      markProfileError(workflowRuntimeSummary.errorText || 'Workflow run failed');
    }

    const aiResponse: AIChatItemType & { dataId?: string } = {
      dataId: preparedRound.responseChatItemId,
      obj: ChatRoleEnum.AI,
      value: assistantResponses,
      memories: system_memories
    };
    const saveParams: SaveChatProps = {
      ...chatSource,
      chatId: preparedRound.chatId,
      versionId,
      teamId: String(app.teamId),
      tmbId: effectiveTmbId,
      nodes,
      appChatConfig: chatConfig,
      variables: newVariables,
      source: ChatSourceEnum.mcpPublish,
      publishSource: preparedRound.publishSource,
      sourceName: outLink.name,
      userContent: workflowUserQuestion,
      aiContent: aiResponse,
      durationSeconds,
      workflowRuntimeSummary
    };
    await profileStage({ event: 'chat.finalize' }, () => finalizeChatRound(saveParams));
    chatRoundFinalized = true;

    const totalPoints = flowUsages.reduce((sum, item) => sum + (item.totalPoints || 0), 0);
    void addOutLinkUsage({ shareId: outLink.shareId, totalPoints });

    let responseContent = (() => {
      if (isPlugin) {
        const { pluginOutput } = getWorkflowRuntimeSummary({ workflowRuntimeSummary });
        return stringifyMcpPluginOutput(pluginOutput);
      }

      return assistantResponses
        .map((item) => item?.text?.content)
        .filter(Boolean)
        .join('\n');
    })();

    responseContent = removeDatasetCiteText(responseContent.trim(), Boolean(outLink.showCite));

    return responseContent;
  } catch (error) {
    if (!chatRoundFinalized && preparedRound.shouldPersistChatRound) {
      await failChatRound({
        ...chatSource,
        chatId: preparedRound.chatId,
        responseChatItemId: preparedRound.responseChatItemId,
        error
      });
    }
    throw error;
  } finally {
    await preparedRound?.releaseGenerationLease?.();
  }
};
