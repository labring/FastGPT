import z from 'zod';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { McpKeyRepoToken } from '@fastgpt/dal/db/repos/mcpKey/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import { type Tool } from '@modelcontextprotocol/sdk/types.js';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { toolValueTypeList, valueTypeJsonSchemaMap } from '@fastgpt/global/core/workflow/constants';
import type { AppChatConfigType, AppEntityType } from '@fastgpt/global/core/app/type';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { type FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import { type toolCallProps } from './type';

import { getRunningUserInfoByTmbId } from '@fastgpt/service/support/user/team/utils';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { type AIChatItemType, type UserChatItemType } from '@fastgpt/global/core/chat/type';
import {
  serverGetWorkflowToolRunUserQuery,
  updateWorkflowToolInputByVariables
} from '@fastgpt/service/core/app/tool/workflowTool/utils';
import { getWorkflowToolInputsFromStoreNodes } from '@fastgpt/global/core/app/tool/workflowTool/utils';
import {
  ChatFileTypeEnum,
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import {
  getWorkflowEntryNodeIds,
  storeEdges2RuntimeEdges
} from '@fastgpt/global/core/workflow/runtime/utils';
import { storeNodes2RuntimeNodes } from '@fastgpt/global/common/workflow/runtime';
import { dispatchWorkFlow } from '@fastgpt/service/core/workflow/dispatch';
import { prepareWorkflowFileQuery } from '@fastgpt/service/core/workflow/utils/fileLimits';
import { removeEmptyUserInput } from '@fastgpt/global/core/chat/utils';
import {
  failChatRound,
  finalizeChatRound,
  type Props as SaveChatProps
} from '@fastgpt/service/core/chat/saveChat';
import { preChatRound } from '@fastgpt/service/core/chat/utils/prepare';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { removeDatasetCiteText } from '@fastgpt/global/core/ai/llm/utils';
import { getWorkflowRuntimeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import { authAppByTmbId } from '@fastgpt/service/support/permission/app/auth';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { resolveMcpEffectiveTmbId } from './auth';
import { assertCancellation } from '@fastgpt/service/support/user/account/cancellation/guard';
import { markProfileError, profileStage, setProfileMeta } from '@fastgpt/service/common/profiling';
import { createWorkflowResourceContext } from '@fastgpt/service/core/workflow/dispatch/context/resource';
import {
  LimitTypeEnum,
  assertTeamFrequencyLimit
} from '@fastgpt/service/common/api/frequencyLimit';

/** 校验团队与凭据发布者的状态，供两个 MCP 发布渠道共用。 */
export const assertMcpTeamUsable = async ({ teamId, tmbId }: { teamId: string; tmbId: string }) => {
  // 发布者在 active 与非停用转入的 pendingLeave 暂存期间保持 MCP 服务可用；
  // 手动停用（含停用后转入 pendingLeave）与正式离职（leave，且事务内已删除 MCP 凭证）期间统一拒绝（含 tools/list 与 authProxy 代理调用）；
  // 同步投影 userId 供注销检查复用，省去一次查询。
  const [team, publisher] = await Promise.all([
    injectRepo(TeamRepoToken).existsActiveById({ id: teamId }),
    injectRepo(TeamMemberRepoToken).findActiveOrPendingLeaveUserId({
      id: tmbId,
      teamId
    })
  ]);
  if (!team || !publisher) {
    return Promise.reject(ERROR_ENUM.unAuthorization);
  }
  await assertCancellation({
    teamId,
    userId: publisher.userId
  });
};

const stringifyMcpPluginOutput = (pluginOutput: unknown) => {
  if (pluginOutput === undefined || pluginOutput === null) {
    return 'Can not get response from plugin';
  }

  return JSON.stringify(pluginOutput);
};

/** 将工作流工具的可发布参数转成 MCP 工具契约。 */
export const pluginInputs2InputSchema = (inputs: FlowNodeInputItemType[]) => {
  const schema: Tool['inputSchema'] = {
    type: 'object',
    properties: {},
    required: []
  };

  inputs.forEach((input) => {
    const jsonSchema = input.valueType
      ? valueTypeJsonSchemaMap[input.valueType] || toolValueTypeList[0].jsonSchema
      : toolValueTypeList[0].jsonSchema;

    const enumValues = input.enum?.split('\n').filter(Boolean);
    schema.properties![input.key] = {
      ...jsonSchema,
      description: input.description,
      ...(enumValues?.length ? { enum: enumValues } : {})
    };

    if (input.required) {
      (schema.required ??= []).push(input.key);
    }
  });

  return schema;
};
export const workflow2InputSchema = (chatConfig?: {
  fileSelectConfig?: AppChatConfigType['fileSelectConfig'];
  variables?: AppChatConfigType['variables'];
}) => {
  const schema: Tool['inputSchema'] = {
    type: 'object',
    properties: {
      question: {
        type: 'string',
        description: 'Question from user'
      },
      ...(chatConfig?.fileSelectConfig?.canSelectFile || chatConfig?.fileSelectConfig?.canSelectImg
        ? {
            fileUrlList: {
              type: 'array',
              items: {
                type: 'string'
              },
              description: 'File linkage'
            }
          }
        : {})
    },
    required: ['question']
  };

  chatConfig?.variables?.forEach((item) => {
    const jsonSchema = item.valueType
      ? valueTypeJsonSchemaMap[item.valueType] || toolValueTypeList[0].jsonSchema
      : toolValueTypeList[0].jsonSchema;

    const enumValues = item.enums?.map(({ value }) => value);
    schema.properties![item.key] = {
      ...jsonSchema,
      description: item.description,
      ...(enumValues?.length ? { enum: enumValues } : {})
    };

    if (item.required) {
      (schema.required ??= []).push(item.key);
    }
  });

  return schema;
};
/**
 * 获取 MCP key 当前绑定的工具列表。
 *
 * MCP key 在创建或更新绑定应用时已经完成权限校验；运行时按 key 中保存的应用快照提供工具，
 * 不再因为创建人的应用权限后续变化而隐藏工具，避免已发布集成被普通权限调整意外中断。
 */
export const getMcpServerTools = async (key: string): Promise<Tool[]> => {
  const mcp = await profileStage({ event: 'mcpKey.read' }, () =>
    injectRepo(McpKeyRepoToken).findByKey({ key })
  );
  if (!mcp) {
    return Promise.reject(CommonErrEnum.invalidResource);
  }

  const callableApps = mcp.apps.filter((app) => app.toolName.trim().length > 0);
  setProfileMeta({ appCount: callableApps.length });
  await profileStage({ event: 'team.check' }, () => assertMcpTeamUsable(mcp));

  if (callableApps.length === 0) {
    return [];
  }

  // Get app list
  const appList = await profileStage(
    { event: 'app.list', params: { appCount: callableApps.length } },
    () =>
      injectRepo(AppRepoToken).listMcpSummariesByIds({
        ids: callableApps.map((app) => app.appId),
        types: [AppTypeEnum.simple, AppTypeEnum.workflow, AppTypeEnum.workflowTool]
      })
  );

  // Get latest version
  const versionList = await profileStage({ event: 'app.versions' }, () =>
    Promise.all(appList.map((app) => getAppLatestVersion(app._id, app)))
  );

  // Compute mcp tools
  const tools = versionList.map<Tool>((version, index) => {
    const app = appList[index];
    const mcpApp = callableApps.find((mcpApp) => String(mcpApp.appId) === String(app._id))!;

    const pluginInput = version.nodes.find(
      (node) => node.flowNodeType === FlowNodeTypeEnum.pluginInput
    );

    return {
      name: mcpApp.toolName,
      description: mcpApp.description,
      inputSchema: pluginInput
        ? pluginInputs2InputSchema(pluginInput.inputs)
        : workflow2InputSchema(version.chatConfig)
    };
  });

  return tools;
};

// 工作台历史调用允许省略问题，例如只传文件。应用内发布先按实际工具契约校验必填字段。
const McpChatArgumentsSchema = z
  .object({
    question: z.string().optional(),
    fileUrlList: z.array(z.string()).optional()
  })
  .catchall(z.unknown());

export const getMcpAppVersion = (app: AppEntityType) =>
  profileStage({ event: 'app.version', params: { appId: String(app._id) } }, () =>
    getAppLatestVersion(app._id, app)
  );

/** 使用已经鉴权的身份及已选定的正式版本执行一次独立 MCP 会话。 */
export const runMcpApp = async ({
  app,
  version,
  inputs,
  effectiveTmbId,
  publishSource,
  sourceName,
  showCite = false
}: {
  app: AppEntityType;
  version: Awaited<ReturnType<typeof getAppLatestVersion>>;
  inputs: Record<string, unknown>;
  effectiveTmbId: string;
  publishSource: { type: ChatSourceEnum.mcp | ChatSourceEnum.mcpPublish; id: string };
  sourceName: string;
  showCite?: boolean;
}): Promise<{ text: string; totalPoints?: number }> => {
  const isPlugin = app.type === AppTypeEnum.workflowTool;
  const pluginFixedTitle = isPlugin ? 'Mcp call' : undefined;

  const { versionId, nodes, edges, chatConfig, resources } = version;
  const { type: source } = publishSource;

  setProfileMeta({
    appId: String(app._id),
    isPlugin,
    nodeCount: nodes.length
  });

  const { userQuestion, entryVariables } = (() => {
    if (isPlugin) {
      return {
        userQuestion: serverGetWorkflowToolRunUserQuery({
          pluginInputs: getWorkflowToolInputsFromStoreNodes(nodes),
          variables: inputs
        }),
        entryVariables: inputs
      };
    }
    const { question, fileUrlList = [], ...entryVariables } = McpChatArgumentsSchema.parse(inputs);
    const userQuestion: UserChatItemType = {
      obj: ChatRoleEnum.Human,
      value: [
        ...fileUrlList.map((url) => ({ file: { type: ChatFileTypeEnum.unknown, name: url, url } })),
        ...(question === undefined ? [] : [{ text: { content: question } }])
      ]
    };
    return { userQuestion, entryVariables };
  })();

  const entryNodes = storeNodes2RuntimeNodes(nodes, getWorkflowEntryNodeIds(nodes));
  const runtimeNodes = isPlugin
    ? updateWorkflowToolInputByVariables(entryNodes, inputs)
    : entryNodes;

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
  const preparedRound = await profileStage({ event: 'chat.prepare' }, () =>
    preChatRound({
      ...chatSource,
      chatId,
      teamId: String(app.teamId),
      tmbId: effectiveTmbId,
      source,
      publishSource,
      sourceName,
      userContent: workflowUserQuestion,
      variables: entryVariables,
      responseChatItemId,
      fixedTitle: pluginFixedTitle,
      resolveInteractiveCheckpoint: false
    })
  );
  if (preparedRound.stopped) {
    return { text: '' };
  }
  let chatRoundFinalized = false;

  try {
    // 保持在 dispatchWorkFlow 参数求值时的原始顺序：先读运行成员，再构建资源快照。
    const runningUserInfo = await profileStage({ event: 'runningUser.read' }, async () => ({
      ...(await getRunningUserInfoByTmbId(effectiveTmbId)),
      hasVerifiedMember: source === ChatSourceEnum.mcp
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
          usageSource:
            source === ChatSourceEnum.mcp ? UsageSourceEnum.mcp : UsageSourceEnum.mcpPublish,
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
          variables: isPlugin ? {} : entryVariables,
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

    // dispatchWorkFlow 正常返回但工作流内部存在未捕获错误时，本次调用仍应视为失败，
    // 避免失败请求进入成功分位数；响应与落库行为保持不变。
    if (workflowRuntimeSummary?.errorCount || workflowRuntimeSummary?.errorText) {
      markProfileError(workflowRuntimeSummary.errorText || 'Workflow run failed');
    }

    // Save chat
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
      source,
      publishSource: preparedRound.publishSource,
      sourceName,
      userContent: workflowUserQuestion,
      aiContent: aiResponse,
      durationSeconds,
      workflowRuntimeSummary
    };
    await profileStage({ event: 'chat.finalize' }, () => finalizeChatRound(saveParams));
    chatRoundFinalized = true;

    // Get MCP response type
    const responseContent = (() => {
      if (isPlugin) {
        const { pluginOutput } = getWorkflowRuntimeSummary({ workflowRuntimeSummary });
        return stringifyMcpPluginOutput(pluginOutput);
      }

      return assistantResponses
        .map((item) => item?.text?.content)
        .filter(Boolean)
        .join('\n');
    })();

    return {
      text: removeDatasetCiteText(responseContent.trim(), showCite),
      ...(source === ChatSourceEnum.mcpPublish
        ? { totalPoints: flowUsages.reduce((sum, item) => sum + (item.totalPoints ?? 0), 0) }
        : {})
    };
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

/**
 * 调用 MCP key 已绑定的工具。
 *
 * 发布 key 用于定位绑定关系；每次执行都按发布者或 authProxy 代理成员重新校验应用读权限，
 * 并将对话与运行用户上下文归属到该有效成员。
 */
export const callMcpServerTool = async ({ key, toolName, inputs, authProxy }: toolCallProps) => {
  setProfileMeta({ toolName });
  const mcp = await profileStage({ event: 'mcpKey.read' }, () =>
    injectRepo(McpKeyRepoToken).findByKey({ key })
  );

  if (!mcp) {
    return Promise.reject(CommonErrEnum.invalidResource);
  }

  if (toolName.trim().length === 0) {
    return Promise.reject(CommonErrEnum.missingParams);
  }

  const callableApps = mcp.apps.filter((app) => app.toolName.trim().length > 0);
  setProfileMeta({ appCount: callableApps.length });
  await profileStage({ event: 'team.check' }, () => assertMcpTeamUsable(mcp));

  if (callableApps.length === 0) {
    return Promise.reject(CommonErrEnum.missingParams);
  }

  // Get app list
  const appList = await profileStage(
    { event: 'app.list', params: { appCount: callableApps.length } },
    () =>
      injectRepo(AppRepoToken).listMcpAppsByIds({
        ids: callableApps.map((app) => app.appId),
        types: [AppTypeEnum.simple, AppTypeEnum.workflow, AppTypeEnum.workflowTool]
      })
  );

  const app = appList.find((app) => {
    const mcpApp = callableApps.find((mcpApp) => String(mcpApp.appId) === String(app._id));

    return mcpApp !== undefined && toolName === mcpApp.toolName;
  });

  if (!app) {
    return Promise.reject(CommonErrEnum.missingParams);
  }

  const effectiveTmbId = await profileStage({ event: 'identity.resolve' }, () =>
    resolveMcpEffectiveTmbId({ mcp, authProxy })
  );
  await profileStage({ event: 'app.auth', params: { appId: String(app._id) } }, () =>
    authAppByTmbId({
      tmbId: effectiveTmbId,
      appId: String(app._id),
      per: ReadPermissionVal
    })
  );

  // 校验所属团队的对话 QPM 频次限制，防止无限制调用打满集群或下游模型并发
  await profileStage({ event: 'team.frequency' }, () =>
    assertTeamFrequencyLimit({
      teamId: String(app.teamId),
      type: LimitTypeEnum.chat
    })
  );

  const { text } = await runMcpApp({
    app,
    version: await getMcpAppVersion(app),
    inputs,
    effectiveTmbId,
    publishSource: { type: ChatSourceEnum.mcp, id: String(mcp._id) },
    sourceName: mcp.name
  });
  return text;
};
