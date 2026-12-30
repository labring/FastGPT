import { createHash } from 'node:crypto';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { NodeOutputKeyEnum, NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  getSelectedInputRenderType,
  nodeInputIsReference
} from '@fastgpt/global/common/workflow/reference';
import { getReferenceVariableValue } from '@fastgpt/global/common/workflow/runtime';
import { jsonSchema2SecretInput } from '@fastgpt/global/core/app/jsonschema';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import {
  assertMCPUrlNotInternal,
  getMCPChildren,
  MCPClient,
  normalizeLegacyMcpHeaderSecret
} from '../../../app/mcp';
import { getSecretValue } from '../../../../common/secret/utils';
import { resolveSystemToolInputConfig } from '../../../plugin/secret/service';
import type { SystemToolInputConfigParamType } from '@fastgpt/global/core/plugin/secret/type';
import type { McpToolDataType } from '@fastgpt/global/core/app/tool/mcpTool/type';
import { getMCPToolErrorText } from '@fastgpt/global/core/app/tool/mcpTool/utils';
import type { HttpToolConfigReadType } from '@fastgpt/global/core/app/tool/httpTool/type';
import type { StoreSecretValueType } from '@fastgpt/global/common/secret/type';
import type { ReferenceValueType } from '@fastgpt/global/core/workflow/type/io';
import { pushTrack } from '../../../../common/middle/tracks/utils';
import { getNodeErrResponse } from '../utils';
import { getOptionalToolInput } from '../utils/toolInput';
import { getHTTPToolList, runHTTPTool } from '../../../app/http';
import {
  getWorkflowContext,
  getWorkflowResourceContext,
  isInsideToolCall,
  isWorkflowStopping
} from '../context';
import { raceWithAbortSignal } from '../../../../common/system/abort';
import { getAppVersionById } from '../../../app/version/controller';
import {
  HttpToolSetRuntimeConfigReadSchema,
  McpToolSetRuntimeConfigSchema
} from '@fastgpt/global/core/workflow/type/node';
import { isWorkflowResourceError, loadWorkflowAppResource } from '../../resource/service';
import {
  getToolNameCandidates,
  isDebugToolSource,
  isTeamPluginSource,
  parseToolsetToolId
} from '@fastgpt/global/core/app/tool/utils';
import {
  pluginClient,
  withPluginClientIdempotencyKey
} from '../../../../thirdProvider/fastgptPlugin';
import { SystemToolRepo } from '../../../app/tool/systemTool/systemTool.repo';
import { computedSystemToolUsage } from '../../../app/tool/runtime/utils';
import { prepareSystemToolInvoke } from '../../../../support/invoke/invoke';
import { getLogger, LogCategories } from '../../../../common/logger';
import { getWorkflowAppId } from '../utils/source';
import {
  assertDebugToolSourceAccess,
  assertTeamPluginSourceAccess,
  getRawPluginIdFromSystemToolId
} from '../../../plugin/teamPluginPolicy';
import {
  createPluginToolResponse,
  projectPluginModelContent
} from '../ai/agentLoopCore/domain/toolContent';

export const isPluginAnswerType = (type: string): type is 'answer' | 'fastAnswer' =>
  type === 'answer' || type === 'fastAnswer';

type RunToolProps = ModuleDispatchProps<{
  [NodeInputKeyEnum.toolData]?: McpToolDataType;
  [NodeInputKeyEnum.systemInputConfig]?: SystemToolInputConfigParamType;
  [key: string]: any;
}>;

type RunToolResponse = DispatchNodeResultType<
  {
    [NodeOutputKeyEnum.rawResponse]?: any;
    [key: string]: any;
  },
  Record<string, any>
>;

/** 执行系统、HTTP 和 MCP 工具，并把协议执行错误转换为节点错误分支与展示详情。 */
export const dispatchRunTool = async (props: RunToolProps): Promise<RunToolResponse> => {
  const {
    params,
    runningUserInfo,
    runningAppInfo,
    node: { name, avatar, toolConfig, version, catchError }
  } = props;
  const workflowContext = getWorkflowContext();
  const { variableContext: variableState, workflowStreamResponse, stopSignal } = workflowContext;
  const cTime = String(variableState.get('cTime') ?? '');
  const logger = getLogger(LogCategories.MODULE.APP.TOOL);

  const { uid: uId, chatId = '' } = props;
  const appId = getWorkflowAppId(runningAppInfo);

  const systemToolId = toolConfig?.systemTool?.toolId;
  let toolInput: Record<string, any> | undefined;
  /** MCP 执行失败通过 isError 返回，保留原结果供详情和模型读取，不构造重复的 rawError。 */
  const isStopping = () => isWorkflowStopping(workflowContext);
  const getMcpResponse = (result: any): RunToolResponse => {
    if (isStopping()) {
      return {};
    }
    const errorText = getMCPToolErrorText(result);
    return {
      data: { [NodeOutputKeyEnum.rawResponse]: result },
      ...(errorText !== undefined ? { error: { [NodeOutputKeyEnum.errorText]: errorText } } : {}),
      [DispatchNodeResponseKeyEnum.nodeResponse]: {
        ...getOptionalToolInput(toolInput),
        toolRes: result,
        moduleLogo: avatar,
        ...(errorText !== undefined ? { errorText } : {})
      },
      [DispatchNodeResponseKeyEnum.toolResponse]: result
    };
  };
  const resolveReference = (value: ReferenceValueType) =>
    getReferenceVariableValue({
      value,
      nodesMap: props.runtimeNodesMap,
      variables: variableState.toRuntimeRecord(),
      isReferenceVal: true
    });

  /** 按当前引用解析鉴权并复用同认证客户端；外部引用与内联工具共用执行行为。 */
  const callMcpTool = async ({
    toolName,
    url,
    headerSecret
  }: {
    toolName: string;
    url: string;
    headerSecret?: StoreSecretValueType | null;
  }) => {
    await assertMCPUrlNotInternal(url);

    const context = getWorkflowContext();
    const headers = getSecretValue({ storeSecret: headerSecret ?? undefined, resolveReference });
    // 认证引用会随 workflow 变量变化；缓存键保存摘要，避免包含密钥原文。
    const headersFingerprint = createHash('sha256')
      .update(
        JSON.stringify(Object.entries(headers).sort(([left], [right]) => left.localeCompare(right)))
      )
      .digest('hex');
    const cacheKey = JSON.stringify([url, headersFingerprint]);
    const mcpClient = context.mcpClientMemory?.[cacheKey] ?? new MCPClient({ url, headers });
    context.mcpClientMemory[cacheKey] = mcpClient;

    toolInput = params;
    const mcpRace = await raceWithAbortSignal(
      mcpClient.toolCall({
        toolName,
        params,
        closeConnection: false,
        signal: stopSignal,
        ...(workflowContext.nodeIdempotencyKey
          ? { idempotencyKey: workflowContext.nodeIdempotencyKey }
          : {})
      }),
      stopSignal
    );
    return mcpRace.aborted ? undefined : mcpRace.value;
  };

  /** HTTP 子工具沿用现有参数透传、工具级凭据优先级与标准节点响应。 */
  const callHttpTool = async ({
    tool,
    apiSchemaStr,
    baseUrl,
    headerSecret,
    customHeaders
  }: {
    tool: HttpToolConfigReadType;
    apiSchemaStr?: string;
    baseUrl?: string;
    headerSecret?: StoreSecretValueType | null;
    customHeaders?: string | Record<string, string>;
  }) => {
    toolInput = params;
    const httpRace = await raceWithAbortSignal(
      runHTTPTool({
        apiSchemaStr,
        baseUrl: baseUrl || '',
        toolPath: tool.path,
        method: tool.method,
        params,
        headerSecret: tool.headerSecret || headerSecret,
        customHeaders: customHeaders
          ? typeof customHeaders === 'string'
            ? JSON.parse(customHeaders)
            : customHeaders
          : undefined,
        staticParams: tool.staticParams,
        staticHeaders: tool.staticHeaders,
        staticBody: tool.staticBody,
        resolveReference,
        signal: stopSignal,
        idempotencyKey: workflowContext.nodeIdempotencyKey
      }),
      stopSignal
    );

    if (httpRace.aborted || isStopping()) {
      return {};
    }
    const { data, errorMsg } = httpRace.value;

    if (errorMsg) {
      return getNodeErrResponse({
        error: errorMsg,
        [DispatchNodeResponseKeyEnum.nodeResponse]: {
          ...getOptionalToolInput(toolInput),
          toolRes: errorMsg,
          moduleLogo: avatar
        }
      });
    }

    return {
      data: { [NodeOutputKeyEnum.rawResponse]: data, ...(typeof data === 'object' ? data : {}) },
      [DispatchNodeResponseKeyEnum.nodeResponse]: {
        ...getOptionalToolInput(toolInput),
        toolRes: data,
        moduleLogo: avatar
      },
      [DispatchNodeResponseKeyEnum.toolResponse]: data
    };
  };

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
    if (isDebugToolSource(source)) {
      return assertDebugToolSourceAccess({
        tmbId: String(runningUserInfo.tmbId),
        source
      });
    }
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
     * 子工具按名称命中版本快照时沿用发布授权，未命中时检查运行成员的工具集读取权限。
     */
    const authRuntimeToolset = async (parentId: string, toolName?: string) =>
      loadWorkflowAppResource({
        tmbId: runningUserInfo.tmbId,
        hasVerifiedMember: runningUserInfo.hasVerifiedMember,
        isAnonymousVisitor: runningUserInfo.isAnonymousVisitor,
        appId: parentId,
        type: 'tool',
        toolName
      });

    // run system tool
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

      const toolDetail = await systemToolRepo.getSystemToolDetail({
        pluginId: toolConfig.systemTool.toolId,
        source: runtimeToolSource,
        version: tool.version ?? version,
        fallbackLatestVersion: true
      });
      const inputList = jsonSchema2SecretInput({ jsonSchema: toolDetail.secretSchema });

      const { inputConfigParams, useSystemKey } = await resolveSystemToolInputConfig({
        systemInputConfig: params.system_input_config,
        teamId: String(runningAppInfo?.teamId || runningUserInfo.teamId),
        toolId: toolConfig.systemTool.toolId,
        runtimeToolSource,
        toolSecretsVal: tool.secretsVal,
        inputList,
        resolveReference
      });
      const rawToolInput = Object.fromEntries(
        Object.entries(params).filter(([key]) => key !== NodeInputKeyEnum.systemInputConfig)
      );
      toolInput = rawToolInput;
      const boundToolInput = Object.fromEntries(
        (props.node.inputs ?? []).flatMap((input) => {
          if (
            input.key === NodeInputKeyEnum.systemInputConfig ||
            input.debugValueOverride === true ||
            nodeInputIsReference(input) ||
            getSelectedInputRenderType(input) === FlowNodeInputTypeEnum.agentGenerated ||
            input.value === undefined ||
            input.value === null ||
            (typeof input.value === 'string' && input.value.includes('{{'))
          ) {
            return [];
          }
          return [[input.key, input.value]];
        })
      );
      const preparedInvoke = await prepareSystemToolInvoke({
        appId,
        chatId,
        uId,
        teamId: String(runningUserInfo.teamId),
        tmbId: String(runningUserInfo.tmbId),
        hasVerifiedMember: runningUserInfo.hasVerifiedMember,
        isAnonymousVisitor: runningUserInfo.isAnonymousVisitor,
        usageId: props.usageId,
        toolId: toolConfig.systemTool.toolId,
        permissions: tool.permissions,
        resourceContext: getWorkflowResourceContext(),
        inputSchema: toolDetail.inputSchema,
        rawToolInput,
        boundToolInput
      });
      toolInput = preparedInvoke.toolInput;
      const { pluginInput, invokeToken } = preparedInvoke;

      const { parentId: pluginId, toolName: childId } = parseToolsetToolId(
        toolConfig.systemTool.toolId
      );
      let answerText = '';

      const streamParams = {
        pluginId,
        version: tool.version ?? version ?? '',
        source: runtimeToolSource,
        input: pluginInput,
        secrets: inputConfigParams,
        ...(childId ? { childId } : {}),
        systemVar: {
          app: {
            id: appId || '',
            name: appId ? runningAppInfo.name : ''
          },
          chat: {
            chatId,
            uid: uId,
            usageId: props.usageId
          },
          invokeToken: invokeToken || '',
          time: cTime,
          usageId: props.usageId
        },
        onMessage: ({ type, content }: { type: string; content?: string }) => {
          if (isStopping()) return;
          if (!workflowStreamResponse || !content || !isPluginAnswerType(type)) return;

          answerText += content;
          workflowStreamResponse(
            type === 'fastAnswer'
              ? workflowSseEvent.fastAnswerDelta(content)
              : workflowSseEvent.answerDelta(content)
          );
        }
      };
      const streamRace = await raceWithAbortSignal(
        withPluginClientIdempotencyKey(workflowContext.nodeIdempotencyKey, () =>
          stopSignal
            ? pluginClient.runToolStream(streamParams, { signal: stopSignal })
            : pluginClient.runToolStream(streamParams)
        ),
        stopSignal
      );

      // 主动停止时立即抛弃插件流未完成结果；若有已流出的 answerText 则立即随结果带回，同步/无正文工具直接丢弃。
      if (streamRace.aborted || isStopping()) {
        if (answerText) {
          return {
            [DispatchNodeResponseKeyEnum.answerText]: answerText,
            [DispatchNodeResponseKeyEnum.nodeResponse]: {
              ...getOptionalToolInput(toolInput),
              moduleLogo: avatar,
              finishReason: 'close'
            }
          };
        }
        return {};
      }
      const res = streamRace.value;

      const result = (res.output as any) || {};

      if (res.error) {
        // 适配旧版：旧版本没有catchError，部分工具会正常返回 error 字段作为响应。
        if (catchError === undefined && typeof res.error === 'object' && 'error' in res.error) {
          return {
            data: res.error,
            [DispatchNodeResponseKeyEnum.nodeResponse]: {
              ...getOptionalToolInput(toolInput),
              toolRes: res.error,
              moduleLogo: avatar
            },
            [DispatchNodeResponseKeyEnum.toolResponse]: res.error
          };
        }

        // String error(Common error, not custom)
        if (typeof res.error === 'string') {
          logger.error('Tool Run Error', { error: res.error });
          throw new Error(res.error);
        }

        // Custom error field
        return getNodeErrResponse({
          error: res.error,
          [DispatchNodeResponseKeyEnum.nodeResponse]: {
            ...getOptionalToolInput(toolInput),
            error: res.error,
            moduleLogo: avatar
          }
        });
      }

      const usagePoints = computedSystemToolUsage({
        tool,
        useSystemKey
      });
      props.usagePush([
        {
          moduleName: name,
          totalPoints: usagePoints
        }
      ]);

      pushTrack.runSystemTool({
        teamId: runningUserInfo.teamId,
        tmbId: runningUserInfo.tmbId,
        toolId: tool.id,
        result: 1,
        usagePoint: usagePoints,
        msg: String(res.error || '')
      });

      const projected = projectPluginModelContent({
        result,
        outputSchema: toolDetail.outputSchema,
        onInvalidField: (field, reason) =>
          logger.warn('Invalid plugin model content field', { field, reason })
      });
      return {
        data: projected.workflowResult as Record<string, any>,
        [DispatchNodeResponseKeyEnum.answerText]: answerText,
        [DispatchNodeResponseKeyEnum.nodeResponse]: {
          ...getOptionalToolInput(toolInput),
          toolRes: projected.workflowResult,
          moduleLogo: avatar,
          totalPoints: usagePoints
        },
        [DispatchNodeResponseKeyEnum.toolResponse]: isInsideToolCall(
          getWorkflowContext().runtimeControl
        )
          ? createPluginToolResponse({
              result: projected.responseResult,
              content: projected.content
            })
          : projected.workflowResult
      };
    } else if (toolConfig?.mcpTool) {
      const mcpTool = toolConfig.mcpTool;
      if ('toolId' in mcpTool) {
        // pluginId: toolSetAppId/toolsetName/toolName
        const { parentId, toolName } = parseToolId(mcpTool.toolId);
        if (!parentId || !toolName) {
          throw new Error(`Invalid MCP tool id: ${mcpTool.toolId}`);
        }
        const app = await authRuntimeToolset(parentId, toolName);
        const workflow = await getAppVersionById({ appId: parentId, app });
        const mcpToolSet = McpToolSetRuntimeConfigSchema.safeParse(
          workflow.nodes[0]?.toolConfig?.mcpToolSet
        ).data;
        const mcpToolList = await getMCPChildren(app, workflow);
        if (!mcpToolSet || !mcpToolList.length) throw new Error('MCP tool set is missing');
        const referencedTool = getToolNameCandidates(toolName)
          .map((name) => mcpToolList.find((tool) => tool.name === name))
          .find(Boolean);
        if (!referencedTool) throw new Error(`MCP tool ${toolName} not found`);
        const url = mcpToolSet.url ?? referencedTool.url;
        const headerSecret = mcpToolSet.headerSecret ?? referencedTool.headerSecret;
        if (!url) throw new Error('MCP tool set URL is missing');
        return getMcpResponse(await callMcpTool({ toolName, url, headerSecret }));
      }

      if (!mcpTool.url) throw new Error('MCP tool set URL is missing');
      return getMcpResponse(
        await callMcpTool({
          toolName: mcpTool.name,
          url: mcpTool.url,
          headerSecret: mcpTool.headerSecret
        })
      );
    } else if (toolConfig?.httpTool) {
      const httpToolConfig = toolConfig.httpTool;
      if (!('toolId' in httpToolConfig)) {
        return await callHttpTool({
          tool: httpToolConfig,
          apiSchemaStr: httpToolConfig.apiSchemaStr,
          baseUrl: httpToolConfig.baseUrl,
          headerSecret: httpToolConfig.headerSecret,
          customHeaders: httpToolConfig.customHeaders
        });
      }

      const { parentId, toolName } = parseToolId(httpToolConfig.toolId);
      if (!parentId || !toolName) {
        throw new Error(`Invalid HTTP tool id: ${httpToolConfig.toolId}`);
      }
      const app = await authRuntimeToolset(parentId, toolName);
      const workflow = await getAppVersionById({
        appId: parentId,
        versionId: version,
        app
      });
      const toolSetData = HttpToolSetRuntimeConfigReadSchema.safeParse(
        workflow.nodes[0]?.toolConfig?.httpToolSet
      ).data;
      const toolList = await getHTTPToolList(app, workflow);
      if (!toolSetData || !toolList.length) {
        throw new Error('HTTP tool set not found');
      }

      const httpTool = getToolNameCandidates(toolName)
        .map((name) => toolList?.find((tool: HttpToolConfigReadType) => tool.name === name))
        .find(Boolean);
      if (!httpTool) {
        throw new Error(`HTTP tool ${toolName} not found`);
      }

      return await callHttpTool({
        tool: httpTool,
        apiSchemaStr: toolSetData.apiSchemaStr,
        baseUrl: toolSetData.baseUrl,
        headerSecret: toolSetData.headerSecret,
        customHeaders: toolSetData.customHeaders
      });
    } else {
      // mcp tool (old version compatible)
      const { toolData, system_toolData, ...restParams } = params;
      const { name: toolName, url, headerSecret } = toolData || system_toolData;

      await assertMCPUrlNotInternal(url);

      const mcpClient = new MCPClient({
        url,
        headers: getSecretValue({
          storeSecret: normalizeLegacyMcpHeaderSecret(headerSecret),
          resolveReference
        })
      });
      toolInput = restParams;
      const mcpRace = await raceWithAbortSignal(
        mcpClient.toolCall({
          toolName,
          params: restParams,
          signal: stopSignal,
          ...(workflowContext.nodeIdempotencyKey
            ? { idempotencyKey: workflowContext.nodeIdempotencyKey }
            : {})
        }),
        stopSignal
      );
      return mcpRace.aborted ? {} : getMcpResponse(mcpRace.value);
    }
  } catch (error) {
    if (isDbTransactionOutcomeUnknownError(error)) throw error;
    if (isWorkflowResourceError(error)) throw error;
    if (isStopping()) {
      return {};
    }
    if (systemToolId) {
      pushTrack.runSystemTool({
        teamId: runningUserInfo.teamId,
        tmbId: runningUserInfo.tmbId,
        toolId: systemToolId,
        result: 0,
        msg: getErrText(error)
      });
    }

    logger.error('Tool Run Error', { error });

    return getNodeErrResponse({
      error,
      [DispatchNodeResponseKeyEnum.nodeResponse]: {
        ...getOptionalToolInput(toolInput),
        moduleLogo: avatar
      }
    });
  }
};

export const parseToolId = (id: string) => {
  const formatId = id.split('-').slice(1).join('-');
  const [parentId, toolsetNameOrToolName, ...restToolNameParts] = formatId.split('/');

  if (restToolNameParts.length > 0) {
    const toolName = restToolNameParts.join('/');

    // 新版格式允许 toolName 以 `/` 开头，此时 ID 会表现为 source-appId//toolName。
    if (!toolsetNameOrToolName) {
      return { parentId, toolName: `/${toolName}` };
    }

    // 旧版格式: source-appId/toolsetName/toolName
    return { parentId, toolName };
  }

  // 新版格式: source-appId/toolName
  return { parentId, toolName: toolsetNameOrToolName };
};
