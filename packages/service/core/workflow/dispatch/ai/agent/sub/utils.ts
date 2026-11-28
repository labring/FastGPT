import type { localeType } from '@fastgpt/global/common/i18n/type';
import type { AgentToolType } from '@fastgpt/global/core/app/tool/type';
import type { DispatchSubAppResponse, GetSubAppInfoFnType, SubAppRuntimeType } from '../type';
import { getAgentRuntimeTools } from './tool/utils';
import type {
  ChatCompletionTool,
  ChatCompletionToolMessageContentPart
} from '@fastgpt/global/core/ai/llm/type';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import type { DispatchAgentModuleProps } from '..';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { parseJsonArgs } from '../../../../../ai/utils';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { dispatchTool } from './tool';
import { getWorkflowContext, runWithContext } from '../../../context';
import { dispatchApp, dispatchPlugin } from './app';
import { SystemToolRepo } from '../../../../../app/tool/systemTool/systemTool.repo';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import type { AppFormEditFormType } from '@fastgpt/global/core/app/formEdit/type';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import { mergeToolRuntimeParams } from '@fastgpt/global/core/app/tool/runtime';
import { formatRefKey } from '@fastgpt/global/core/workflow/node/agent/promptRef/protocol';
import type { AgentPromptRefEntry } from '@fastgpt/global/core/workflow/node/agent/promptRef/registry';
import { AGENT_TOOL_STOP_GRACE_MS } from '../../../../../ai/llm/agentLoop/domain/stopGrace';
import { getNestedStopGraceMs } from '../../../../../chat/stop';

export type RuntimePromptRefMeta = {
  modelToolNames?: string[];
};

/**
 * 收集 Agent 节点可用的 workflow runtime tools 和用户选择的子应用工具。
 * 新 agentLoop 入口不会在这里混入 plan/ask/sandbox 这类 provider internal tools。
 */
export const getSubapps = async ({
  tmbId,
  tools,
  lang
}: {
  tmbId: string;
  tools: AgentToolType[];
  lang?: localeType;
}): Promise<{
  completionTools: ChatCompletionTool[];
  subAppsMap: Map<string, SubAppRuntimeType>;
  promptToolRefEntries: AgentPromptRefEntry<RuntimePromptRefMeta>[];
}> => {
  const completionTools: ChatCompletionTool[] = [];

  /* User tools */
  const subAppsMap = new Map<string, SubAppRuntimeType>();
  const promptToolRefEntryMap = new Map<string, AgentPromptRefEntry<RuntimePromptRefMeta>>();
  const formatTools = await getAgentRuntimeTools({
    tools,
    tmbId,
    lang
  });
  const registerPromptReference = (
    promptReference: (typeof formatTools)[number]['promptReference'],
    modelToolName?: string
  ) => {
    if (!promptReference) return;

    const { ref, name, legacyExactKeys } = promptReference;
    const canonicalKey = formatRefKey(ref);
    const existing = promptToolRefEntryMap.get(canonicalKey);
    if (existing) {
      if (modelToolName && !existing.meta.modelToolNames?.includes(modelToolName)) {
        existing.meta.modelToolNames = [...(existing.meta.modelToolNames ?? []), modelToolName];
      }
      if (legacyExactKeys?.length) {
        const mergedLegacyKeys = new Set([...(existing.legacyExactKeys ?? []), ...legacyExactKeys]);
        existing.legacyExactKeys = Array.from(mergedLegacyKeys);
      }
      return;
    }
    promptToolRefEntryMap.set(canonicalKey, {
      ref,
      canonicalKey,
      displayName: name,
      ...(legacyExactKeys?.length ? { legacyExactKeys: [...legacyExactKeys] } : {}),
      meta: modelToolName ? { modelToolNames: [modelToolName] } : {}
    });
  };
  formatTools.forEach((tool) => {
    const modelToolName = tool.requestSchema?.function?.name;
    registerPromptReference(tool.promptReference, modelToolName);
    registerPromptReference(tool.childPromptReference, modelToolName);
    completionTools.push(tool.requestSchema);
    subAppsMap.set(tool.id, {
      type: tool.type,
      id: tool.id,
      name: tool.name,
      avatar: tool.avatar,
      version: tool.version,
      toolConfig: tool.toolConfig,
      inputs: tool.inputs,
      agentGeneratedInputKeys: tool.agentGeneratedInputKeys,
      params: tool.params
    });
  });

  return {
    completionTools,
    subAppsMap,
    promptToolRefEntries: Array.from(promptToolRefEntryMap.values())
  };
};

export type ToolDispatchContext = Pick<
  DispatchAgentModuleProps,
  | 'chatConfig'
  | 'runningUserInfo'
  | 'runningAppInfo'
  | 'chatId'
  | 'responseChatItemId'
  | 'usageId'
  | 'uid'
  | 'externalProvider'
  | 'lang'
  | 'requestOrigin'
  | 'timezone'
  | 'retainDatasetCite'
  | 'params'
  | 'query'
  | 'stream'
> & {
  runtimeNodesMap?: DispatchAgentModuleProps['runtimeNodesMap'];
  modelData: import('@fastgpt/global/core/ai/model/schema').LLMModelDataType;
  nodeResponseParentId?: string;
  getSubAppInfo: GetSubAppInfoFnType;
  getSubApp: (id: string) => SubAppRuntimeType | undefined;
  completionTools: ChatCompletionTool[];
};

const filterAgentWorkflowRuntimeParams = (
  params: Record<string, any>,
  options: { omitHistory?: boolean } = {}
) => {
  const runtimeParams = { ...params };
  delete runtimeParams[NodeInputKeyEnum.forbidStream];
  if (options.omitHistory) {
    delete runtimeParams[NodeInputKeyEnum.history];
  }
  return runtimeParams;
};

/** 兼容 ChatAgent 聚合配置和旧 Workflow Agent 拆分输入，统一生成知识库参数。 */
export const getAgentDatasetParams = (
  params: DispatchAgentModuleProps['params']
): AppFormEditFormType['dataset'] | undefined => {
  const datasetParams = params[NodeInputKeyEnum.datasetParams];
  if (datasetParams) return datasetParams;

  const datasets = params[NodeInputKeyEnum.datasetSelectList];
  if (!Array.isArray(datasets) || datasets.length === 0) return;

  return {
    datasets,
    similarity: params[NodeInputKeyEnum.datasetSimilarity],
    limit: params[NodeInputKeyEnum.datasetMaxTokens],
    searchMode: params[NodeInputKeyEnum.datasetSearchMode] || DatasetSearchModeEnum.embedding,
    embeddingWeight: params[NodeInputKeyEnum.datasetSearchEmbeddingWeight],
    usingReRank: params[NodeInputKeyEnum.datasetSearchUsingReRank],
    rerankModelId: params[NodeInputKeyEnum.datasetSearchRerankModelId],
    rerankModel: params[NodeInputKeyEnum.datasetSearchRerankModel],
    rerankWeight: params[NodeInputKeyEnum.datasetSearchRerankWeight],
    rerankCandidateNum: params[NodeInputKeyEnum.datasetSearchRerankCandidateNum],
    datasetSearchUsingExtensionQuery: params[NodeInputKeyEnum.datasetSearchUsingExtensionQuery],
    datasetSearchExtensionModelId: params[NodeInputKeyEnum.datasetSearchExtensionModelId],
    datasetSearchExtensionModel: params[NodeInputKeyEnum.datasetSearchExtensionModel],
    datasetSearchExtensionBg: params[NodeInputKeyEnum.datasetSearchExtensionBg],
    collectionFilterMatch: params[NodeInputKeyEnum.collectionFilterMatch],
    [NodeInputKeyEnum.authTmbId]: params[NodeInputKeyEnum.authTmbId]
  };
};

/**
 * 创建 workflow 工具执行器。
 * 该执行器只处理用户选择的 workflow runtime tools。
 * plan/ask/sandbox/readFile/datasetSearch 等 system tools 由 agentLoop provider 注入和执行，避免业务层重复分发。
 */
export const getExecuteTool = ({
  getSubAppInfo,
  getSubApp,
  runningUserInfo,
  runningAppInfo,
  chatId,
  responseChatItemId,
  usageId,
  uid,
  runtimeNodesMap,
  externalProvider,
  lang,
  requestOrigin,
  timezone,
  retainDatasetCite,
  query
}: ToolDispatchContext) => {
  /**
   * 执行单次工具调用，并补齐节点响应的 id、运行时间和计费信息。
   */
  return async ({
    callId,
    toolId,
    args,
    lastInteractive
  }: {
    callId: string;
    toolId: string;
    args: string;
    lastInteractive?: DispatchSubAppResponse['interactive'];
  }) => {
    const startTime = Date.now();
    const workflowContext = getWorkflowContext();
    const toolStopGraceMs = Math.min(
      AGENT_TOOL_STOP_GRACE_MS,
      workflowContext.runtimeControl.stopGraceTimeoutMs ?? AGENT_TOOL_STOP_GRACE_MS
    );
    const childWorkflowGraceMs = getNestedStopGraceMs(toolStopGraceMs);

    const {
      response,
      assistantMessages,
      usages = [],
      interactive,
      stop = false,
      nodeResponse,
      nodeSummary,
      errorMessage,
      content
    } = await (async (): Promise<{
      response: string;
      assistantMessages?: DispatchSubAppResponse['assistantMessages'];
      usages?: ChatNodeUsageType[];
      interactive?: DispatchSubAppResponse['interactive'];
      stop?: boolean;
      errorMessage?: string;
      nodeResponse?: DispatchSubAppResponse['nodeResponse'];
      nodeSummary?: DispatchSubAppResponse['nodeSummary'];
      content?: ChatCompletionToolMessageContentPart[];
    }> => {
      try {
        // User Sub App
        const tool = getSubApp(toolId);
        if (!tool) {
          const response = `Can't find the tool ${toolId}`;
          return {
            response,
            errorMessage: response,
            usages: []
          };
        }

        // Get params
        const toolCallParams = parseJsonArgs(args);
        if (args && !toolCallParams) {
          const response = 'Params is not object';
          return {
            response,
            errorMessage: response
          };
        }
        const requestParams = mergeToolRuntimeParams({
          agentGeneratedKeys: tool.agentGeneratedInputKeys ?? [],
          fixedInputBindings: tool.params ?? {},
          aiParams: toolCallParams ?? {}
        });

        if (tool.type === 'tool') {
          // Agent 统一输出，工具在禁流的派生作用域内运行，不能绕过外层发送事件。
          const toolContext = workflowContext.getChildContext({
            workflowStreamResponse: undefined
          });
          const { response, usages, nodeResponse, nodeSummary, errorMessage, content } =
            await runWithContext(toolContext, () =>
              dispatchTool({
                tool: {
                  name: tool.name,
                  avatar: tool.avatar,
                  version: tool.version,
                  toolConfig: tool.toolConfig
                },
                params: requestParams,
                runningUserInfo,
                runningAppInfo,
                chatId,
                usageId,
                uid,
                runtimeNodesMap
              })
            );

          return {
            response,
            usages,
            nodeResponse,
            nodeSummary,
            errorMessage,
            content
          };
        } else if (tool.type === 'workflow') {
          const { userChatInput, ...params } = filterAgentWorkflowRuntimeParams(requestParams, {
            omitHistory: true
          });

          const childWorkflowContext = workflowContext.getChildContext({
            runtimeControl: { stopGraceTimeoutMs: childWorkflowGraceMs }
          });
          const {
            response,
            assistantMessages,
            usages,
            interactive,
            nodeResponse,
            nodeSummary,
            errorMessage
          } = await runWithContext(childWorkflowContext, () =>
            dispatchApp({
              app: {
                name: tool.name,
                avatar: tool.avatar,
                id: tool.id,
                version: tool.version
              },
              userChatInput: userChatInput,
              customAppVariables: params,
              lang,
              requestOrigin,
              timezone,
              externalProvider,
              chatId,
              responseChatItemId,
              uid,
              runningAppInfo,
              runningUserInfo,
              retainDatasetCite,
              nodeResponseParentId: callId,
              lastInteractive,
              query
            })
          );

          return {
            response,
            assistantMessages,
            usages,
            interactive,
            nodeResponse,
            nodeSummary,
            errorMessage
          };
        } else if (tool.type === 'toolWorkflow' || tool.type === 'commercialTool') {
          const { id, systemToolId } = await (async () => {
            if (tool.type === 'toolWorkflow') {
              return {
                id: tool.id,
                systemToolId: undefined
              };
            }

            const systemToolRepo = SystemToolRepo.getInstance();
            const systemToolId = `commercial-${tool.id}`;
            const trueId = (
              await systemToolRepo.getSystemToolDetail({
                pluginId: systemToolId,
                version: tool.version || undefined
              })
            ).associatedPluginId;

            if (!trueId) {
              throw new Error('No associated plugin found');
            }
            return {
              id: trueId,
              systemToolId
            };
          })();
          const customAppVariables = filterAgentWorkflowRuntimeParams(requestParams);
          const childWorkflowContext = workflowContext.getChildContext({
            runtimeControl: { stopGraceTimeoutMs: childWorkflowGraceMs }
          });
          const {
            response,
            assistantMessages,
            usages,
            interactive,
            nodeResponse,
            nodeSummary,
            errorMessage
          } = await runWithContext(childWorkflowContext, () =>
            dispatchPlugin({
              app: {
                name: tool.name,
                avatar: tool.avatar,
                id,
                version: tool.version,
                ...(systemToolId ? { systemToolId } : {})
              },
              userChatInput: '',
              customAppVariables,
              lang,
              requestOrigin,
              timezone,
              externalProvider,
              chatId,
              responseChatItemId,
              uid,
              runningAppInfo,
              runningUserInfo,
              retainDatasetCite,
              nodeResponseParentId: callId,
              lastInteractive,
              query
            })
          );

          return {
            response,
            assistantMessages,
            usages,
            interactive,
            nodeResponse,
            nodeSummary,
            errorMessage
          };
        } else {
          const response = 'Invalid tool type';
          return {
            response,
            errorMessage: response
          };
        }
      } catch (error) {
        const response = `Tool error: ${getErrText(error)}`;
        return {
          response,
          errorMessage: response
        };
      }
    })();

    const formatNodeResponse = (() => {
      if (!nodeResponse) return undefined;

      const subInfo = getSubAppInfo(toolId);
      const childResponseCount =
        nodeResponse.childResponseCount ??
        (nodeResponse.childrenResponses?.length
          ? nodeResponse.childrenResponses.length
          : undefined);
      return {
        ...nodeResponse,
        moduleType: nodeResponse.moduleType || FlowNodeTypeEnum.tool,
        moduleName: nodeResponse.moduleName || subInfo.name || toolId,
        moduleLogo: nodeResponse.moduleLogo || subInfo.avatar,
        nodeId: callId,
        id: callId,
        runningTime: +((Date.now() - startTime) / 1000).toFixed(2),
        totalPoints:
          nodeResponse?.totalPoints ?? usages?.reduce((sum, item) => sum + item.totalPoints, 0),
        ...(childResponseCount !== undefined ? { childResponseCount } : {})
      };
    })();

    return {
      response,
      assistantMessages,
      usages,
      interactive,
      stop,
      nodeSummary,
      ...(errorMessage ? { errorMessage } : {}),
      ...(content?.length ? { content } : {}),
      nodeResponse: formatNodeResponse
    };
  };
};
