import type { StoreSecretValueType } from '@fastgpt/global/common/secret/type';
import type { ReferenceValueType } from '@fastgpt/global/core/workflow/type/io';
import { getReferenceVariableValue } from '@fastgpt/global/common/workflow/runtime';
import { jsonSchema2SecretInput } from '@fastgpt/global/core/app/jsonschema';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import type { DispatchSubAppResponse } from '../../type';
import {
  getToolNameCandidates,
  isDebugToolSource,
  isTeamPluginSource,
  parseToolsetToolId
} from '@fastgpt/global/core/app/tool/utils';
import { getSecretValue } from '../../../../../../../common/secret/utils';
import { resolveToolInputValues } from '../../../../../../app/tool/secretConfig';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type { WorkflowDispatchProps } from '../../../../../types/runtime';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import { NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';

import { pushTrack } from '../../../../../../../common/middle/tracks/utils';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { getMCPToolErrorText } from '@fastgpt/global/core/app/tool/mcpTool/utils';
import { assertMCPUrlNotInternal, getMCPChildren, MCPClient } from '../../../../../../app/mcp';
import { withMcpOAuthRetry } from '../../../../../../app/mcpOAuth/runtime';
import { getHTTPToolList, runHTTPTool } from '../../../../../../app/http';
import { getAppVersionById } from '../../../../../../app/version/controller';
import {
  HttpToolSetRuntimeConfigSchema,
  McpToolSetRuntimeConfigSchema
} from '@fastgpt/global/core/workflow/type/node';
import { isPluginAnswerType, parseToolId } from '../../../../child/runTool';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { RequireOnlyOne } from '@fastgpt/global/common/type/utils';
import { pluginClient } from '../../../../../../../thirdProvider/fastgptPlugin';
import { SystemToolRepo } from '../../../../../../app/tool/systemTool/systemTool.repo';
import { computedSystemToolUsage } from '../../../../../../app/tool/runtime/utils';
import { prepareSystemToolInvoke } from '../../../../../../../support/invoke/invoke';
import { getLogger, LogCategories } from '../../../../../../../common/logger';
import { isWorkflowResourceError, loadWorkflowAppResource } from '../../../../../resource/service';
import {
  getWorkflowContext,
  getWorkflowResourceContext,
  isWorkflowStopping
} from '../../../../context';
import {
  raceWithAbortSignal,
  STOPPED_TOOL_RESPONSE_TEXT
} from '../../../../../../../common/system/abort';
import { getWorkflowAppId } from '../../../../utils/source';
import {
  assertTeamPluginSourceAccess,
  getRawPluginIdFromSystemToolId
} from '../../../../../../plugin/teamPluginPolicy';
import {
  convertMcpToolContentToToolContent,
  extractAgentLoopCoreToolContent,
  projectPluginModelContent,
  maskToolImagePayload
} from '../../../agentLoopCore/domain/toolContent';

type SystemInputConfigType = {
  type: SystemToolSecretInputTypeEnum;
  value: StoreSecretValueType;
};
export type Props = {
  tool: {
    name: string;
    avatar?: string;
    version?: string;
    toolConfig: RuntimeNodeItemType['toolConfig'];
  };
  params: {
    [NodeInputKeyEnum.systemInputConfig]?: SystemInputConfigType;
    [key: string]: any;
  };
  /** 当前 Agent 工具持久化的静态手动绑定参数（排除 AI 生成参数），用于反向调用快照授权校验。 */
  fixedInputBindings?: Record<string, unknown>;
  runningUserInfo: WorkflowDispatchProps['runningUserInfo'];
  runningAppInfo: WorkflowDispatchProps['runningAppInfo'];
  chatId: WorkflowDispatchProps['chatId'];
  usageId?: WorkflowDispatchProps['usageId'];
  uid: WorkflowDispatchProps['uid'];
  runtimeNodesMap?: Map<string, RuntimeNodeItemType>;
};

/** 执行 Agent 选择的工具；协议执行错误保留原结果，并返回模型可处理的错误标记。 */
export const dispatchTool = async ({
  tool: { name, avatar, version, toolConfig },
  params: { system_input_config, ...params },
  fixedInputBindings,
  runningUserInfo,
  runningAppInfo,
  chatId,
  usageId,
  uid,
  runtimeNodesMap
}: Props): Promise<DispatchSubAppResponse> => {
  const workflowContext = getWorkflowContext();
  const { variableContext: variableState, workflowStreamResponse, stopSignal } = workflowContext;
  const isStopping = () => isWorkflowStopping(workflowContext);
  const resolveReference = (value: ReferenceValueType) =>
    getReferenceVariableValue({
      value,
      nodesMap: runtimeNodesMap ?? new Map(),
      variables: variableState.toRuntimeRecord(),
      isReferenceVal: true
    });
  const getNodeResponse = ({
    result,
    response
  }: RequireOnlyOne<{
    result?: any;
    response?: string;
  }>): NonNullable<DispatchSubAppResponse['nodeResponse']> => {
    return {
      moduleType: FlowNodeTypeEnum.tool,
      moduleName: name,
      moduleLogo: avatar,
      toolInput: params,
      toolRes: result || response
    };
  };
  const getErrResponse = (error: any): DispatchSubAppResponse => {
    const response = getErrText(error, 'Call tool error');
    return {
      response,
      errorMessage: response,
      nodeResponse: getNodeResponse({
        response
      })
    };
  };

  const logger = getLogger(LogCategories.MODULE.APP.TOOL);
  const getSystemToolSource = () => {
    const toolConfigSource = toolConfig?.systemTool?.source;
    if (isDebugToolSource(toolConfigSource)) return toolConfigSource;
    if (isTeamPluginSource(toolConfigSource)) return toolConfigSource;

    return 'system';
  };

  const resolveSystemToolRuntimeSource = async ({
    source,
    toolId
  }: {
    source: string;
    toolId: string;
  }) => {
    if (!isTeamPluginSource(source)) return source;

    await assertTeamPluginSourceAccess({
      teamId: String(runningUserInfo.teamId),
      source,
      pluginId: getRawPluginIdFromSystemToolId(toolId)
    });

    return source;
  };

  try {
    /**
     * Agent 工具调用也会按持久化 toolId 解析 HTTP/MCP 父工具集。
     * 这里优先命中当前工作流资源快照，未命中时回退到运行用户的 tmbId 做运行时授权。
     */
    const authRuntimeToolset = async (parentId: string, toolName?: string) =>
      loadWorkflowAppResource({
        tmbId: runningUserInfo.tmbId,
        appId: parentId,
        type: 'tool',
        toolName
      });

    if (toolConfig?.systemTool?.toolId) {
      const toolSource = getSystemToolSource();
      const runtimeToolSource = await resolveSystemToolRuntimeSource({
        source: toolSource,
        toolId: toolConfig.systemTool.toolId
      });
      const systemToolRepo = SystemToolRepo.getInstance();
      const tool = await systemToolRepo.getSystemToolRuntime({
        pluginId: toolConfig.systemTool.toolId,
        source: runtimeToolSource,
        version
      });
      const toolDetail = systemToolRepo.getSystemToolDetail
        ? await systemToolRepo.getSystemToolDetail({
            pluginId: toolConfig.systemTool.toolId,
            source: toolSource,
            version: tool.version ?? version,
            fallbackLatestVersion: true
          })
        : undefined;
      const inputList = jsonSchema2SecretInput({ jsonSchema: toolDetail?.secretSchema });
      const inputConfigParams = await (async () => {
        switch (system_input_config?.type) {
          case SystemToolSecretInputTypeEnum.team:
            return Promise.reject('This is not supported yet');
          case SystemToolSecretInputTypeEnum.manual:
            return resolveToolInputValues({
              value: system_input_config.value || {},
              inputList,
              resolveReference
            });
          case SystemToolSecretInputTypeEnum.system:
          default:
            if (isDebugToolSource(runtimeToolSource)) return {};
            return tool.secretsVal ?? {};
        }
      })();

      const { parentId: pluginId, toolName: childId } = parseToolsetToolId(
        toolConfig.systemTool.toolId
      );
      const appId = getWorkflowAppId(runningAppInfo);

      // 系统工具的用户信息反向调用必须使用实际运行成员，不能使用应用 owner。
      const boundToolInput = fixedInputBindings
        ? Object.fromEntries(
            Object.entries(fixedInputBindings).filter(
              ([key, value]) =>
                key !== NodeInputKeyEnum.systemInputConfig &&
                value !== undefined &&
                value !== null &&
                !(typeof value === 'string' && value.includes('{{'))
            )
          )
        : undefined;
      const { pluginInput, invokeToken } = prepareSystemToolInvoke({
        appId,
        chatId,
        uId: uid,
        teamId: String(runningUserInfo.teamId),
        tmbId: String(runningUserInfo.tmbId),
        hasVerifiedMember: runningUserInfo.hasVerifiedMember,
        isAnonymousVisitor: runningUserInfo.isAnonymousVisitor,
        usageId,
        toolId: toolConfig.systemTool.toolId,
        permissions: tool.permissions,
        resourceContext: getWorkflowResourceContext(),
        inputSchema: toolDetail?.inputSchema,
        rawToolInput: Object.fromEntries(Object.entries(params)),
        boundToolInput
      });

      const streamParams = {
        pluginId,
        ...(childId ? { childId } : {}),
        version: tool.version ?? version ?? '',
        source: runtimeToolSource,
        input: pluginInput,
        secrets: inputConfigParams,
        systemVar: {
          app: {
            id: appId || '',
            name: appId ? runningAppInfo.name : ''
          },
          chat: {
            chatId,
            uid,
            usageId
          },
          time: String(variableState.get('cTime') ?? ''),
          invokeToken: invokeToken || '',
          usageId
        },
        onMessage: ({ type, content }: { type: string; content?: string }) => {
          if (isStopping()) return;
          if (!workflowStreamResponse || !content || !isPluginAnswerType(type)) return;

          workflowStreamResponse(
            type === 'fastAnswer'
              ? workflowSseEvent.fastAnswerDelta(content)
              : workflowSseEvent.answerDelta(content)
          );
        }
      };
      const streamRace = await raceWithAbortSignal(
        stopSignal
          ? pluginClient.runToolStream(streamParams, { signal: stopSignal })
          : pluginClient.runToolStream(streamParams),
        stopSignal
      );

      // Agent 内工具运行在禁流作用域，按同步工具处理：停止时立即抛弃未完成结果。
      if (streamRace.aborted || isStopping()) {
        return {
          response: STOPPED_TOOL_RESPONSE_TEXT
        };
      }
      const res = streamRace.value;

      const result: any = res.output || {};

      if (res.error) {
        logger.error('Call tool error', { error: res.error });
        return getErrResponse(res.error);
      }

      const usagePoints = computedSystemToolUsage({
        tool,
        useSystemKey:
          system_input_config?.type !== SystemToolSecretInputTypeEnum.team &&
          system_input_config?.type !== SystemToolSecretInputTypeEnum.manual
      });
      pushTrack.runSystemTool({
        teamId: runningUserInfo.teamId,
        tmbId: runningUserInfo.tmbId,
        toolId: tool.id,
        result: 1,
        usagePoint: usagePoints,
        msg: result[NodeOutputKeyEnum.systemError]
      });

      // 插件多模态字段由当前执行版本的 outputSchema 标记。
      const projected = projectPluginModelContent({
        result,
        outputSchema: toolDetail?.outputSchema,
        onInvalidField: (field, reason) =>
          logger.warn('Invalid plugin model content field', { field, reason })
      });

      return {
        response: JSON.stringify(projected.responseResult),
        ...(projected.content ? { content: projected.content } : {}),
        nodeResponse: getNodeResponse({
          result
        }),
        usages: [
          {
            moduleName: name,
            totalPoints: usagePoints
          }
        ]
      };
    } else if (toolConfig?.mcpTool && 'toolId' in toolConfig.mcpTool) {
      const { parentId, toolName } = parseToolId(toolConfig.mcpTool.toolId);
      if (!parentId || !toolName) {
        return Promise.reject(`Invalid MCP tool id: ${toolConfig.mcpTool.toolId}`);
      }
      const app = await authRuntimeToolset(parentId, toolName);
      const workflow = await getAppVersionById({ appId: parentId, app });
      const mcpToolSet = McpToolSetRuntimeConfigSchema.safeParse(
        workflow.nodes[0]?.toolConfig?.mcpToolSet
      ).data;
      // 加载资源时已按子工具名称授权，执行阶段只检查最新定义和参数。
      const mcpToolList = await getMCPChildren(app, workflow);
      if (!mcpToolSet || !mcpToolList.length) {
        return Promise.reject(`MCP tool set is missing`);
      }
      const mcpTool = getToolNameCandidates(toolName)
        .map((name) => mcpToolList.find((tool) => tool.name === name))
        .find(Boolean);
      if (!mcpTool) {
        return Promise.reject(`MCP tool not found: ${toolConfig.mcpTool.toolId}`);
      }
      const url = mcpToolSet?.url ?? mcpTool.url;
      const headerSecret = mcpToolSet?.headerSecret ?? mcpTool.headerSecret;
      if (!url) {
        return Promise.reject('MCP tool set URL is missing');
      }

      await assertMCPUrlNotInternal(url);

      const oauthNodeId = mcpToolSet.authMode === 'oauth' ? workflow.nodes[0]?.nodeId : undefined;
      if (mcpToolSet.authMode === 'oauth' && !oauthNodeId) {
        // OAuth 模式没有节点上下文会退化成无鉴权请求，必须 fail fast。
        return Promise.reject('MCP OAuth tool set is missing the workflow node context (nodeId)');
      }

      const mcpClient = new MCPClient({
        url,
        headers: getSecretValue({
          storeSecret: headerSecret ?? undefined,
          resolveReference
        })
      });

      const mcpRace = await raceWithAbortSignal(
        oauthNodeId
          ? withMcpOAuthRetry({
              appId: parentId,
              nodeId: String(oauthNodeId),
              run: async (headers) => {
                // OAuth 分支每次尝试都是临时 client，调用后必须关闭传输。
                const oauthClient = new MCPClient({ url, headers });
                return oauthClient.toolCall({
                  toolName,
                  params,
                  closeConnection: true,
                  signal: stopSignal
                });
              }
            })
          : mcpClient.toolCall({
              toolName,
              params,
              signal: stopSignal
            }),
        stopSignal
      );
      if (mcpRace.aborted || isStopping()) {
        return {
          response: STOPPED_TOOL_RESPONSE_TEXT
        };
      }
      const result = mcpRace.value;
      const errorMessage = getMCPToolErrorText(result);
      // MCP 图片块是 { type: 'image', data, mimeType }，需要先转成 data URI image_url。
      const content = convertMcpToolContentToToolContent(
        (result as { content?: unknown } | undefined)?.content
      );
      // 图片走 image_url part；文本里把 base64 换成占位。
      const response = JSON.stringify(maskToolImagePayload(result));
      return {
        response,
        ...(content ? { content: [{ type: 'text' as const, text: response }, ...content] } : {}),
        ...(errorMessage !== undefined ? { errorMessage } : {}),
        nodeResponse: {
          ...getNodeResponse({ result }),
          ...(errorMessage !== undefined ? { errorText: errorMessage } : {})
        }
      };
    } else if (toolConfig?.httpTool && 'toolId' in toolConfig.httpTool) {
      const { parentId, toolName } = parseToolId(toolConfig.httpTool.toolId);
      if (!parentId || !toolName) {
        return Promise.reject(`Invalid HTTP tool id: ${toolConfig.httpTool.toolId}`);
      }
      const app = await authRuntimeToolset(parentId, toolName);
      const workflow = await getAppVersionById({
        appId: parentId,
        versionId: version,
        app
      });
      const toolSetData = HttpToolSetRuntimeConfigSchema.safeParse(
        workflow.nodes[0]?.toolConfig?.httpToolSet
      ).data;
      const toolList = await getHTTPToolList(app, workflow);
      if (!toolSetData || !toolList.length) {
        return Promise.reject(`HTTP tool set not found: ${toolConfig.httpTool.toolId}`);
      }

      const { headerSecret, baseUrl, customHeaders } = toolSetData ?? {};

      const httpTool = getToolNameCandidates(toolName)
        .map((name) => toolList?.find((tool) => tool.name === name))
        .find(Boolean);
      if (!httpTool) {
        return Promise.reject(`HTTP tool ${toolName} not found`);
      }

      const httpRace = await raceWithAbortSignal(
        runHTTPTool({
          apiSchemaStr: toolSetData?.apiSchemaStr,
          baseUrl: baseUrl || '',
          toolPath: httpTool.path,
          method: httpTool.method,
          params,
          headerSecret: httpTool.headerSecret || headerSecret,
          customHeaders: customHeaders
            ? typeof customHeaders === 'string'
              ? JSON.parse(customHeaders)
              : customHeaders
            : undefined,
          staticParams: httpTool.staticParams,
          staticHeaders: httpTool.staticHeaders,
          staticBody: httpTool.staticBody,
          resolveReference,
          signal: stopSignal
        }),
        stopSignal
      );
      if (httpRace.aborted || isStopping()) {
        return {
          response: STOPPED_TOOL_RESPONSE_TEXT
        };
      }
      const { data, errorMsg } = httpRace.value;

      if (errorMsg) {
        return {
          errorMessage: errorMsg,
          nodeResponse: getNodeResponse({
            response: errorMsg
          }),
          response: errorMsg
        };
      }

      const content = extractAgentLoopCoreToolContent(data);
      // 图片数据只保留在 content 通道里一份，业务文本里换成占位。
      const responseData =
        content && data && typeof data === 'object'
          ? maskToolImagePayload(data, { maskDataUrlParts: true })
          : data;

      return {
        nodeResponse: getNodeResponse({
          result: data
        }),
        response: typeof responseData === 'object' ? JSON.stringify(responseData) : responseData,
        ...(content
          ? {
              content: [
                {
                  type: 'text' as const,
                  text:
                    typeof responseData === 'object' ? JSON.stringify(responseData) : responseData
                },
                ...content.filter((part) => part.type === 'image_url')
              ]
            }
          : {})
      };
    } else {
      return getErrResponse("Can't find the tool");
    }
  } catch (error) {
    if (isWorkflowResourceError(error)) throw error;
    if (isStopping()) {
      return {
        response: STOPPED_TOOL_RESPONSE_TEXT
      };
    }
    if (toolConfig?.systemTool?.toolId) {
      pushTrack.runSystemTool({
        teamId: runningUserInfo.teamId,
        tmbId: runningUserInfo.tmbId,
        toolId: toolConfig.systemTool.toolId,
        result: 0,
        msg: getErrText(error)
      });
    }
    logger.error('Call tool error', { error });
    return getErrResponse(error);
  }
};
