import { getErrText, UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { isSecretValueConfigured } from '@fastgpt/global/common/secret/utils';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import { hasContextCheckpoint } from '@fastgpt/global/core/chat/utils';
import { getInteractiveContinuationMode } from '@fastgpt/global/core/workflow/template/system/interactive/constants';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import type { DispatchFlowResponse } from '../type';
import { NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type { SystemVariablesType } from '../../types/runtime';
import type { RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import { responseWrite } from '../../../../common/response';
import type { NodeHttpResponse } from '../../../../types/http';
import {
  DispatchNodeResponseKeyEnum,
  SseResponseEventEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import { type SearchDataResponseItemType } from '@fastgpt/global/core/dataset/type';
import {
  getMCPToolRuntimeNode,
  parsetMcpToolConfig
} from '@fastgpt/global/core/app/tool/mcpTool/utils';
import {
  getHTTPToolRuntimeSchemas,
  getHTTPToolRuntimeNode,
  parseHttpToolConfig,
  pathData2ToolList
} from '@fastgpt/global/core/app/tool/httpTool/utils';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { getMCPChildren, MCPClient } from '../../../app/mcp';
import { getSystemToolRunTimeNodeFromSystemToolset } from '../../utils';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import type { HttpToolConfigType } from '@fastgpt/global/core/app/tool/httpTool/type';
import type { McpToolConfigType } from '@fastgpt/global/core/app/tool/mcpTool/type';
import {
  HttpToolSetNodeConfigSchema,
  McpToolSetNodeConfigSchema,
  type McpToolSetRuntimeConfigType
} from '@fastgpt/global/core/workflow/type/node';
import type { WorkflowResponseType } from '@fastgpt/global/core/workflow/runtime/sse';
import { getLogger, LogCategories } from '../../../../common/logger';

import { getHTTPToolList } from '../../../app/http';
import { fetchOpenAPISchemaByUrl } from '../../../app/httpTool/schema';
import { extractStaticUrlOrigin, resolveHttpToolTargetOrigin } from '../../../app/httpTool/url';
import { getWorkflowResourceContext } from '../context';
import { filterWorkflowToolList } from '../context/resource';
import { loadWorkflowAppResource } from '../../resource/service';
import { getSecretValue } from '../../../../common/secret/utils';
import {
  getSavedToolInputSelectedType,
  initToolInputsTypeByDefaultMode,
  normalizeFlowNodeInputType
} from '@fastgpt/global/core/app/formEdit/utils';
import { jsonSchema2NodeInput, str2OpenApiSchema } from '@fastgpt/global/core/app/jsonschema';
import {
  getInlineToolSetChildNodeId,
  getToolSetChildDescription
} from '@fastgpt/global/core/app/tool/utils';

/**
 * 构造 workflow SSE 写入函数。
 *
 * 支持按 detail 配置过滤事件、按 showNodeStatus 隐藏节点运行状态，并在恢复续传场景下
 * 同步记录原始 SSE chunk。传入字符串 data 时会按原始文本直接写出。
 */
export const getWorkflowResponseWrite = ({
  res,
  detail,
  streamResponse,
  showNodeStatus = true,
  streamResumeMirror,
  onWrite
}: {
  res?: NodeHttpResponse;
  detail: boolean;
  streamResponse: boolean;
  id?: string;
  showNodeStatus?: boolean;
  streamResumeMirror?: {
    enqueueRaw?: (chunk: string) => Promise<void> | void;
  };
  /** 可选结构化写出回调（供 Worker 将格式化后的 SSE 帧写入 WorkflowStreamWriter）。 */
  onWrite?: (item: { event?: string; data: string }) => void;
}) => {
  const writeStreamChunk = ({
    event,
    data
  }: {
    event?: string;
    data: string;
  }): boolean | undefined => {
    if (!streamResponse) return true;

    onWrite?.({ event, data });

    if (streamResumeMirror?.enqueueRaw) {
      const raw = `${event ? `event: ${event}\n` : ''}data: ${data}\n\n`;
      void streamResumeMirror.enqueueRaw(raw);
    }

    if (!res || res.closed || res.writableEnded || res.destroyed) return true;

    return responseWrite({
      res,
      event,
      data
    });
  };

  const fn = ({ id, event, data }: Parameters<WorkflowResponseType>[0]): boolean | void => {
    if (typeof data === 'string') {
      return writeStreamChunk({ event, data });
    }

    if (!streamResponse) return;
    if (!event) return;

    // detail=false 时只保留最终答案类事件，隐藏节点、工具和中间状态细节。
    const notDetailEvent: Record<string, 1> = {
      [SseResponseEventEnum.chatTitle]: 1,
      [SseResponseEventEnum.answer]: 1,
      [SseResponseEventEnum.fastAnswer]: 1
    };
    if (!detail && !notDetailEvent[event]) return;

    // 调试或对外 API 可以关闭节点状态流，避免暴露工具参数和运行过程。
    const statusEvent: Record<string, 1> = {
      [SseResponseEventEnum.flowNodeStatus]: 1,
      [SseResponseEventEnum.toolCall]: 1,
      [SseResponseEventEnum.toolParams]: 1,
      [SseResponseEventEnum.toolResponse]: 1,
      [SseResponseEventEnum.subAgentEvent]: 1
    };
    if (!showNodeStatus && statusEvent[event]) return;

    return writeStreamChunk({
      event: detail || event === SseResponseEventEnum.chatTitle ? event : undefined,
      data: JSON.stringify({
        ...data,
        ...(id && detail && { responseValueId: id })
      })
    });
  };
  return fn;
};

/**
 * 为子 workflow 生成带默认 response id 的写入函数。
 *
 * 子流程事件如果没有显式 id，就继承父调用方传入的 id，保证前端能把流式事件归属到
 * 正确的 responseValue 上。
 */
export const getWorkflowChildResponseWrite = ({
  id,
  fn
}: {
  id: string;
  fn?: WorkflowResponseType;
}): WorkflowResponseType | undefined => {
  if (!fn) return;
  return (e: Parameters<WorkflowResponseType>[0]) => {
    return fn({
      ...e,
      id: e.id || id
    });
  };
};

/**
 * 过滤 runtime workflow 中端点节点不存在的孤儿边。
 *
 * 工作流编辑、模板迁移或节点删除后可能留下 source/target 已不存在的 edge。dispatch 前
 * 过滤这些边可以避免后续按节点连线查找时访问到无效节点，同时记录日志方便定位脏数据。
 */
export const filterOrphanEdges = ({
  edges,
  nodes,
  workflowId
}: {
  edges: RuntimeEdgeItemType[];
  nodes: RuntimeNodeItemType[];
  workflowId: string;
}) => {
  const filterStartTime = Date.now();
  const validNodeIds = new Set(nodes.map((node) => node.nodeId));
  const originalEdgeCount = edges.length;
  const orphanEdges: RuntimeEdgeItemType[] = [];

  const filteredEdges = edges.filter((edge) => {
    const sourceExists = validNodeIds.has(edge.source);
    const targetExists = validNodeIds.has(edge.target);

    // 保留孤儿边数量用于日志排查，不在日志中展开完整 edge，避免输出过大。
    if (!sourceExists || !targetExists) {
      orphanEdges.push(edge);
    }

    return sourceExists && targetExists;
  });

  const filteredCount = originalEdgeCount - filteredEdges.length;
  if (filteredCount > 0) {
    getLogger(LogCategories.MODULE.WORKFLOW).info(
      `Filtered ${filteredCount} orphan edge(s) from workflow`,
      {
        workflowId,
        originalCount: originalEdgeCount,
        finalCount: filteredEdges.length
      }
    );

    if (orphanEdges.length > 0) {
      getLogger(LogCategories.MODULE.WORKFLOW).warn(`Orphan edges details: ${orphanEdges.length}`);
    }
  }

  const filterDuration = Date.now() - filterStartTime;
  if (filterDuration > 100) {
    getLogger(LogCategories.MODULE.WORKFLOW).warn('Orphan edge filtering took significant time');
  }

  return filteredEdges;
};

/**
 * 根据 selectedTools 连线找出某个工具选择节点实际选中的工具节点 id。
 */
export const filterToolNodeIdByEdges = ({
  nodeId,
  edges
}: {
  nodeId: string;
  edges: RuntimeEdgeItemType[];
}) => {
  return edges
    .filter(
      (edge) => edge.source === nodeId && edge.targetHandle === NodeOutputKeyEnum.selectedTools
    )
    .map((edge) => edge.target);
};

/**
 * 按节点配置裁剪对话历史。
 *
 * history 传数组时直接作为引用历史使用；传数字时表示保留最近 N 轮用户/AI 对话，同时
 * 总是保留系统消息。若存在上下文压缩 checkpoint，则从最新 checkpoint 开始保留，
 * 因为 checkpoint 已代表更早历史的压缩结果。
 */
export const getHistories = (
  history?: ChatItemMiniType[] | number,
  histories: ChatItemMiniType[] = []
) => {
  const getLatestContextCheckpointIndex = (histories: ChatItemMiniType[]) => {
    for (let index = histories.length - 1; index >= 0; index--) {
      if (hasContextCheckpoint(histories[index])) return index;
    }

    return -1;
  };

  if (!history) return [];
  // 数组配置表示上游已经指定了完整引用历史，不再按轮次裁剪。
  if (Array.isArray(history)) return history;

  // 数字配置按最近 N 轮裁剪，system 消息单独保留在最前面。
  const systemHistoryIndex = histories.findIndex((item) => item.obj !== ChatRoleEnum.System);
  const systemHistories = histories.slice(0, systemHistoryIndex);
  const chatHistories = histories.slice(systemHistoryIndex);

  // checkpoint 是早期聊天记录的压缩替代，不能被普通 recent-N 窗口截断。
  const checkpointIndex = getLatestContextCheckpointIndex(chatHistories);
  if (checkpointIndex >= 0) {
    return [...systemHistories, ...chatHistories.slice(checkpointIndex)];
  }

  const filterHistories = chatHistories.slice(-(history * 2));

  return [...systemHistories, ...filterHistories];
};

const hasPendingInteractiveCard = (item?: ChatItemMiniType): boolean => {
  if (!item || item.obj !== ChatRoleEnum.AI) return false;
  return item.value.some((value) => !value.displayOnly && value.interactive?.status === 'pending');
};

const hasQueryInteractiveCard = (item?: ChatItemMiniType): boolean => {
  if (!item || item.obj !== ChatRoleEnum.AI) return false;
  return item.value.some(
    (value) =>
      !value.displayOnly &&
      value.interactive &&
      getInteractiveContinuationMode(value.interactive.type) === 'query' &&
      (value.interactive.status === 'pending' || value.interactive.status === 'submitted')
  );
};

const getInteractiveChainStartIndex = (histories: ChatItemMiniType[] = []) => {
  const lastIndex = histories.length - 1;
  if (lastIndex < 0) return -1;
  if (!hasPendingInteractiveCard(histories[lastIndex])) return -1;

  let startIndex = lastIndex;
  for (let index = lastIndex - 1; index >= 0; index--) {
    if (histories[index].obj !== ChatRoleEnum.Human) continue;
    startIndex = index;
    // 紧邻 query 模式交互（agentAsk / workflowBuilderPreview）之后的 Human 是该交互的回答，继续回溯到本次任务的原始输入。
    const previous = histories[index - 1];
    if (!previous || !hasQueryInteractiveCard(previous)) break;
  }

  return startIndex;
};

/**
 * 移除 histories 末尾未完成的交互链，返回进入本次交互前的历史记录。
 *
 * 交互节点在恢复完成并继续流向下游节点或下一轮循环迭代时，需清理本次运行暂停期间
 * 写入的临时交互记录，避免下游节点把自身输入误当作上一交互节点的回答。
 */
export const removeUnfinishedInteractiveHistories = (
  histories: ChatItemMiniType[] = []
): ChatItemMiniType[] => {
  const startIndex = getInteractiveChainStartIndex(histories);
  return startIndex >= 0 ? histories.slice(0, startIndex) : histories;
};

/**
 * Agent loop 的交互恢复上下文不能被 history=0 一并裁掉。
 *
 * 普通请求遵守 history 配置。未完成交互以原始 Human 为窗口边界，保留当时的历史及
 * 连续交互链，避免交互回答消耗 recent-N 窗口；已有 checkpoint 时从该压缩点恢复。
 */
export const getAgentLoopHistories = (
  history?: ChatItemMiniType[] | number,
  histories: ChatItemMiniType[] = []
) => {
  const filteredHistories = getHistories(history, histories);
  const startIndex = Array.isArray(history) ? -1 : getInteractiveChainStartIndex(histories);
  if (startIndex < 0) return filteredHistories;

  const originalHistories = getHistories(history, histories.slice(0, startIndex));
  const checkpointIndex = histories.findLastIndex(hasContextCheckpoint);
  if (checkpointIndex >= startIndex) {
    return [
      ...originalHistories.filter((item) => item.obj === ChatRoleEnum.System),
      ...histories.slice(checkpointIndex)
    ];
  }
  return [...originalHistories, ...histories.slice(startIndex)];
};

/**
 * 校验引用知识库结果是否可作为 quoteQA 继续传递。
 *
 * undefined 表示没有有效引用；空数组是合法值，表示本次明确没有召回结果。
 */
export const checkQuoteQAValue = (quoteQA?: SearchDataResponseItemType[]) => {
  if (!quoteQA) return undefined;
  if (quoteQA.length === 0) {
    return [];
  }
  if (quoteQA.some((item) => typeof item !== 'object' || !item.q)) {
    return undefined;
  }
  return quoteQA;
};

/**
 * 从完整 workflow variables 中筛出可跨节点传递的系统变量。
 *
 * 这里只保留 dispatch 约定的系统字段，避免把节点私有变量或临时执行态扩散到下游。
 */
export const filterSystemVariables = (variables: Record<string, any>): SystemVariablesType => {
  return {
    userId: variables.userId,
    appId: variables.appId,
    chatId: variables.chatId,
    responseChatItemId: variables.responseChatItemId,
    histories: variables.histories,
    cTime: variables.cTime
  };
};

/** HTTP 错误摘要已下沉到 common/api/httpError，供 HTTP 节点与工具调用共用。 */
export { formatHttpError } from '../../../../common/api/httpError';

/**
 * Expand a ToolSet into runtime-only child nodes without persisting default-mode changes.
 * HTTP children retain their per-input mode; other ToolSet types keep the legacy forced mode.
 */
const initToolSetChildNode = (node: RuntimeNodeItemType): RuntimeNodeItemType => {
  const isHttpToolChild = Boolean(node.toolConfig?.httpTool);

  return {
    ...node,
    inputs: initToolInputsTypeByDefaultMode(
      node.inputs.map((input) => ({
        ...input,
        ...(isHttpToolChild ? {} : { defaultToAgentGenerated: true })
      })),
      {
        forceDefaultMode: !isHttpToolChild,
        allowUserChatInputAgentGenerated: true
      }
    )
  };
};

/** 本地摘要仅覆盖同名远端工具的描述，不能限制远端当前工具列表。 */
const mergeToolSetChildDescriptions = <T extends { name: string; description?: string }>({
  toolList,
  summaries
}: {
  toolList: T[];
  summaries: { name: string; description?: string }[];
}) => {
  const descriptionMap = new Map(
    summaries.map(({ name, description }) => [name, description] as const)
  );
  return toolList.map((tool) => ({
    ...tool,
    description: getToolSetChildDescription(descriptionMap.get(tool.name), tool.description)
  }));
};

/** 按执行时鉴权发现内联 MCP 工具；摘要只覆盖描述，完整定义仅用于本轮临时子节点。 */
export const getInlineMcpToolSetRuntimeNodes = async ({
  toolSetNode,
  resolveReference
}: {
  toolSetNode: RuntimeNodeItemType;
  resolveReference?: Parameters<typeof getSecretValue>[0]['resolveReference'];
}): Promise<RuntimeNodeItemType[]> => {
  const mcpToolSet = McpToolSetNodeConfigSchema.parse(toolSetNode.toolConfig?.mcpToolSet);
  const remoteToolList = await new MCPClient({
    url: mcpToolSet.url,
    headers: getSecretValue({
      storeSecret: mcpToolSet.headerSecret ?? undefined,
      ...(resolveReference ? { resolveReference } : {})
    })
  }).getTools();
  const toolList = mergeToolSetChildDescriptions({
    toolList: remoteToolList,
    summaries: mcpToolSet.toolList
  });

  return toolList.map((tool) => {
    const node = initToolSetChildNode(
      getMCPToolRuntimeNode({
        nodeId: getInlineToolSetChildNodeId({ toolSetNodeId: toolSetNode.nodeId, tool }),
        toolsetName: toolSetNode.name,
        avatar: toolSetNode.avatar,
        tool,
        url: mcpToolSet.url,
        headerSecret: mcpToolSet.headerSecret ?? undefined
      })
    );
    node.inputs = node.inputs.map((input) => normalizeFlowNodeInputType(input, { isTool: true }));
    return node;
  });
};

/**
 * 重写 runtime workflow 中的工具相关节点配置。
 *
 * 该函数会原地修改 nodes 和 edges：
 * - 将当前工具输入与最新 MCP/HTTP resource schema 合并，并保留最终 selectedType。
 * - 将 ToolSet 节点展开为具体 Tool 节点，并把原来指向 ToolSet 的边改接到子工具节点。
 * - 为 MCP/HTTP Tool 节点补充原始 jsonSchema 和描述，供模型 tool call 生成参数时使用。
 * - 保留内联 MCP 聚合连接，供 ToolCall 使用已就绪的上游鉴权延迟展开。
 */
export const rewriteRuntimeWorkFlow = async ({
  teamId,
  tmbId,
  nodes,
  edges,
  lang: _lang
}: {
  teamId: string;
  tmbId: string;
  nodes: RuntimeNodeItemType[];
  edges: RuntimeEdgeItemType[];
  lang?: localeType;
}) => {
  const mergeToolNodeInputs = ({
    node,
    jsonSchema,
    schemaType
  }: {
    node: RuntimeNodeItemType;
    jsonSchema?: Parameters<typeof jsonSchema2NodeInput>[0]['jsonSchema'];
    schemaType: 'mcp' | 'http';
  }) => {
    const schemaInputs = jsonSchema2NodeInput({ jsonSchema, schemaType });
    if (!schemaInputs.length) return;

    const savedInputMap = new Map(node.inputs.map((input) => [input.key, input]));
    node.inputs = initToolInputsTypeByDefaultMode(
      schemaInputs.map((input) => {
        const savedInput = savedInputMap.get(input.key);
        if (!savedInput) return input;

        const selectedType = getSavedToolInputSelectedType({
          savedInput,
          defaultInput: input,
          allowUserChatInputAgentGenerated: true
        });
        const renderTypeList = selectedType
          ? Array.from(
              new Set([selectedType, ...savedInput.renderTypeList, ...input.renderTypeList])
            )
          : (savedInput.renderTypeList ?? input.renderTypeList);

        return {
          ...input,
          ...(Object.prototype.hasOwnProperty.call(savedInput, 'value')
            ? { value: savedInput.value }
            : {}),
          ...(Object.prototype.hasOwnProperty.call(savedInput, 'valueDesc')
            ? { valueDesc: savedInput.valueDesc }
            : {}),
          renderTypeList,
          selectedType,
          defaultToAgentGenerated:
            input.defaultToAgentGenerated ?? savedInput.defaultToAgentGenerated,
          toolDescription: savedInput.toolDescription ?? input.toolDescription
        };
      }),
      { allowUserChatInputAgentGenerated: true }
    );
  };

  const getAuthorizedToolSet = async (toolSetId: string) => {
    try {
      return await loadWorkflowAppResource({ appId: toolSetId, tmbId, type: 'tool' });
    } catch {
      return undefined;
    }
  };

  /** 历史外部 ToolSet 可能缺少嵌套 ID，运行时回退到父节点 pluginId。 */
  const getToolSetReferenceId = (toolSet: unknown, pluginId: string) =>
    typeof toolSet === 'object' &&
    toolSet !== null &&
    'toolId' in toolSet &&
    typeof toolSet.toolId === 'string' &&
    toolSet.toolId
      ? toolSet.toolId
      : pluginId;

  type RuntimeMcpTool = McpToolConfigType & {
    url?: string;
    headerSecret?: McpToolSetRuntimeConfigType['headerSecret'];
    id?: string;
    avatar?: string;
  };

  /* ToolSet 展开 */
  // TODO: 待性能优化
  const parseToolset = async () => {
    const toolSetNodes = nodes.filter((node) => node.flowNodeType === FlowNodeTypeEnum.toolSet);
    if (toolSetNodes.length > 0) {
      const nodeIdsToRemove = new Set<string>();

      for (const toolSetNode of toolSetNodes) {
        if (!toolSetNode.pluginId && toolSetNode.toolConfig?.mcpToolSet) {
          // 暂停快照可能只有未展开的子工具边；先还原聚合连接，待 ToolCall 执行前再展开。
          const nodeIds = new Set(nodes.map((node) => node.nodeId));
          const inlineMcpChildIds = new Set(
            (toolSetNode.toolConfig.mcpToolSet.toolList ?? []).map((tool) =>
              getInlineToolSetChildNodeId({ toolSetNodeId: toolSetNode.nodeId, tool })
            )
          );
          for (const edge of [...edges]) {
            const legacyChildId = edge.target.startsWith(toolSetNode.nodeId)
              ? edge.target.slice(toolSetNode.nodeId.length)
              : '';
            const isLegacyChildId = /^\d+$/.test(legacyChildId) && !nodeIds.has(edge.target);
            const isUnresolvedInlineChildId =
              inlineMcpChildIds.has(edge.target) && !nodeIds.has(edge.target);
            if (
              edge.targetHandle === NodeOutputKeyEnum.selectedTools &&
              (isLegacyChildId || isUnresolvedInlineChildId) &&
              !edges.some(
                (item) => item.source === edge.source && item.target === toolSetNode.nodeId
              )
            ) {
              edges.push({ ...edge, target: toolSetNode.nodeId });
            }
          }
          continue;
        }
        nodeIdsToRemove.add(toolSetNode.nodeId);

        const systemToolId = toolSetNode.toolConfig?.systemToolSet?.toolId;
        const mcpToolsetVal = toolSetNode.toolConfig?.mcpToolSet;
        const httpToolsetVal = toolSetNode.toolConfig?.httpToolSet;

        const incomingEdges = edges.filter((edge) => edge.target === toolSetNode.nodeId);
        // ToolSet 只是编辑态聚合节点，运行态需要把入口边复制到每个实际工具节点。
        const pushEdges = (nodeId: string) => {
          for (const inEdge of incomingEdges) {
            if (
              edges.some(
                (edge) =>
                  edge.source === inEdge.source &&
                  edge.sourceHandle === inEdge.sourceHandle &&
                  edge.target === nodeId &&
                  edge.targetHandle === NodeOutputKeyEnum.selectedTools
              )
            ) {
              continue;
            }
            edges.push({
              source: inEdge.source,
              target: nodeId,
              sourceHandle: inEdge.sourceHandle,
              targetHandle: 'selectedTools',
              status: inEdge.status
            });
          }
        };

        // systemTool
        if (systemToolId) {
          const children = await getSystemToolRunTimeNodeFromSystemToolset({
            toolSetNode,
            teamId,
            tmbId
          });
          children.forEach((node) => {
            const runtimeNode = initToolSetChildNode(node);
            nodes.push(runtimeNode);
            pushEdges(runtimeNode.nodeId);
          });
        } else if (mcpToolsetVal && toolSetNode.pluginId) {
          const toolSetId = getToolSetReferenceId(mcpToolsetVal, toolSetNode.pluginId);
          const app = await getAuthorizedToolSet(toolSetId);
          if (!app) continue;
          const toolList = filterWorkflowToolList({
            context: getWorkflowResourceContext(),
            appId: String(app._id),
            tools: (await getMCPChildren(app)) as RuntimeMcpTool[]
          });

          const savedDescriptionMap = new Map(
            (mcpToolsetVal.toolList ?? []).map((tool) => [tool.name, tool.description])
          );
          toolList.forEach((tool, index) => {
            const runtimeTool = {
              ...tool,
              description: getToolSetChildDescription(
                savedDescriptionMap.get(tool.name),
                tool.description
              )
            };
            const newToolNode = initToolSetChildNode(
              getMCPToolRuntimeNode({
                nodeId: `${toolSetNode.nodeId}${index}`,
                toolSetId,
                toolsetName: toolSetNode.name,
                avatar: toolSetNode.avatar,
                tool: runtimeTool
              })
            );
            nodes.push(newToolNode);
            pushEdges(newToolNode.nodeId);
          });
        } else if (httpToolsetVal) {
          if (!toolSetNode.pluginId) {
            const httpToolSet = HttpToolSetNodeConfigSchema.parse(httpToolsetVal);
            if (!httpToolSet.apiSchemaUrl) {
              throw new UserConfigError('HTTP tool set schema URL is missing');
            }
            const nodeIds = new Set(nodes.map((node) => node.nodeId));

            const bundledSchema = await fetchOpenAPISchemaByUrl(httpToolSet.apiSchemaUrl);
            const apiSchemaStr = JSON.stringify(bundledSchema);
            if (!apiSchemaStr) throw new Error('Failed to serialize HTTP tool schema');

            const apiSchema = await str2OpenApiSchema(apiSchemaStr).catch((error) => {
              throw new UserConfigError('Schema is not a valid OpenAPI API definition', undefined, {
                cause: error
              });
            });
            const parsedToolList = await pathData2ToolList(apiSchema.pathData);
            if (parsedToolList.length !== apiSchema.pathData.length) {
              throw new UserConfigError('Failed to parse HTTP tool schema');
            }
            const toolList = mergeToolSetChildDescriptions({
              toolList: parsedToolList,
              summaries: httpToolSet.toolList
            });
            const effectiveBaseUrl = httpToolSet.baseUrl?.trim() || apiSchema.serverPath;
            const baseOrigin = extractStaticUrlOrigin(effectiveBaseUrl);
            const hasCommonSecret = Boolean(
              httpToolSet.headerSecret &&
                Object.values(httpToolSet.headerSecret).some(isSecretValueConfigured)
            );
            const pinnedOrigin = httpToolSet.baseUrl?.trim()
              ? extractStaticUrlOrigin(httpToolSet.baseUrl)
              : extractStaticUrlOrigin(httpToolSet.secretOrigin);

            if (hasCommonSecret && (!pinnedOrigin || !baseOrigin || baseOrigin !== pinnedOrigin)) {
              throw new UserConfigError(
                'HTTP tool target origin mismatch for common credentials',
                i18nT('app:secret_binding_error_reconfigure_required')
              );
            }

            toolList.forEach((tool, index) => {
              if (hasCommonSecret) {
                const targetOrigin = resolveHttpToolTargetOrigin({
                  baseUrl: effectiveBaseUrl,
                  toolPath: tool.path
                });
                if (!pinnedOrigin || !targetOrigin || targetOrigin !== pinnedOrigin) {
                  throw new UserConfigError(
                    'HTTP tool target origin mismatch for common credentials',
                    i18nT('app:secret_binding_error_reconfigure_required')
                  );
                }
              }
              const runtimeNode = getHTTPToolRuntimeNode({
                tool,
                nodeId: getInlineToolSetChildNodeId({ toolSetNodeId: toolSetNode.nodeId, tool }),
                avatar: toolSetNode.avatar,
                toolSetId: 'inline',
                toolsetName: toolSetNode.name
              });
              const { headerSecret: _headerSecret, ...toolWithoutHeaderSecret } = tool;
              runtimeNode.toolConfig = {
                ...runtimeNode.toolConfig,
                httpTool: {
                  ...toolWithoutHeaderSecret,
                  baseUrl: effectiveBaseUrl,
                  apiSchemaStr,
                  customHeaders: httpToolSet.customHeaders,
                  headerSecret: httpToolSet.headerSecret ?? undefined
                }
              };

              const newToolNode = initToolSetChildNode(runtimeNode);
              nodes.push(newToolNode);
              const legacyChildId = `${toolSetNode.nodeId}${index}`;
              if (!nodeIds.has(legacyChildId)) {
                edges.forEach((edge) => {
                  if (
                    edge.target === legacyChildId &&
                    edge.targetHandle === NodeOutputKeyEnum.selectedTools
                  ) {
                    edge.target = newToolNode.nodeId;
                  }
                });
              }
              pushEdges(newToolNode.nodeId);
            });
          } else {
            const toolSetId = getToolSetReferenceId(httpToolsetVal, toolSetNode.pluginId);
            const app = await getAuthorizedToolSet(toolSetId);
            if (!app) continue;

            const toolList = filterWorkflowToolList({
              context: getWorkflowResourceContext(),
              appId: String(app._id),
              tools: await getHTTPToolList(app)
            });

            const savedDescriptionMap = new Map(
              (httpToolsetVal.toolList ?? []).map((tool) => [tool.name, tool.description])
            );
            toolList.forEach((tool: HttpToolConfigType, index: number) => {
              const runtimeTool = {
                ...tool,
                description: getToolSetChildDescription(
                  savedDescriptionMap.get(tool.name),
                  tool.description
                )
              };
              const newToolNode = initToolSetChildNode(
                getHTTPToolRuntimeNode({
                  tool: runtimeTool,
                  nodeId: `${toolSetNode.nodeId}${index}`,
                  avatar: toolSetNode.avatar,
                  toolSetId,
                  toolsetName: toolSetNode.name
                })
              );
              nodes.push(newToolNode);
              pushEdges(newToolNode.nodeId);
            });
          }
        }
      }

      // 倒序删除 ToolSet 节点和指向它的边，避免 splice 影响后续索引。
      for (let i = nodes.length - 1; i >= 0; i--) {
        if (nodeIdsToRemove.has(nodes[i].nodeId)) {
          nodes.splice(i, 1);
        }
      }

      for (let i = edges.length - 1; i >= 0; i--) {
        if (nodeIdsToRemove.has(edges[i].target)) {
          edges.splice(i, 1);
        }
      }
    }
  };

  /* MCP tool 获取原始 schema 加入到 jsonschema 字段里 */
  const parseMcpTool = async () => {
    const mcpToolNodes = nodes.filter(
      (node) => node.flowNodeType === FlowNodeTypeEnum.tool && node.toolConfig?.mcpTool
    );
    const parseMcpToolConfigs = mcpToolNodes
      .map((node) => {
        const mcpTool = node.toolConfig?.mcpTool;
        return mcpTool && 'toolId' in mcpTool ? parsetMcpToolConfig(mcpTool) : undefined;
      })
      .filter(Boolean) as { toolsetId: string; toolName: string }[];
    // 批量获取 toolset，避免每个工具节点都单独查询一次数据库。
    const toolsets = (
      await Promise.all(
        Array.from(new Set(parseMcpToolConfigs.map((config) => config.toolsetId))).map(
          getAuthorizedToolSet
        )
      )
    ).filter((toolset): toolset is NonNullable<typeof toolset> => !!toolset);
    const toolListMap = new Map<string, RuntimeMcpTool[]>();
    await Promise.all(
      toolsets.map(async (toolset) => {
        // 单工具补齐只读取定义，执行入口会按具体 toolName 完成资源鉴权。
        const toolList = (await getMCPChildren(toolset)) as RuntimeMcpTool[];
        toolListMap.set(String(toolset._id), toolList);
      })
    );
    mcpToolNodes.forEach((node) => {
      const mcpTool = node.toolConfig?.mcpTool;
      if (!mcpTool) return;
      if (!('toolId' in mcpTool)) return;
      const parseResult = parsetMcpToolConfig(mcpTool);
      if (!parseResult) return;
      const toolList = toolListMap.get(parseResult.toolsetId);
      if (!toolList) return;
      const toolRaw = toolList.find((tool) => tool.name === parseResult.toolName);
      if (!toolRaw) return;
      node.jsonSchema = toolRaw.inputSchema;
      // 空字符串代表用户主动清空，历史缺失值才使用工具定义描述。
      if (node.intro !== '' && !node.intro) {
        node.intro = toolRaw.description;
      }
      mergeToolNodeInputs({ node, jsonSchema: toolRaw.inputSchema, schemaType: 'mcp' });
    });
  };

  /* Http tool 获取原始 schema 加入到 jsonschema 字段里 */
  const parseHttpTool = async () => {
    const httpToolNodes = nodes.filter(
      (node) => node.flowNodeType === FlowNodeTypeEnum.tool && node.toolConfig?.httpTool
    );
    const parseHttpToolConfigs = httpToolNodes
      .map((node) => {
        const httpTool = node.toolConfig?.httpTool;
        return httpTool ? parseHttpToolConfig(httpTool) : undefined;
      })
      .filter(Boolean) as { toolsetId: string; toolName: string }[];
    // 批量获取 toolset，避免每个工具节点都单独查询一次数据库。
    const toolsets = (
      await Promise.all(
        Array.from(new Set(parseHttpToolConfigs.map((config) => config.toolsetId))).map(
          getAuthorizedToolSet
        )
      )
    ).filter((toolset): toolset is NonNullable<typeof toolset> => !!toolset);
    const toolListMap = new Map<string, HttpToolConfigType[]>();
    await Promise.all(
      toolsets.map(async (toolset) => {
        toolListMap.set(String(toolset._id), await getHTTPToolList(toolset));
      })
    );
    httpToolNodes.forEach((node) => {
      const httpTool = node.toolConfig?.httpTool;
      if (!httpTool) return;
      const parseResult = parseHttpToolConfig(httpTool);
      if (!parseResult) return;
      const toolList = toolListMap.get(parseResult.toolsetId);
      if (!toolList) return;
      const toolRaw = toolList.find((tool) => tool.name === parseResult.toolName);
      if (!toolRaw) return;
      const { inputSchema, requestSchema } = getHTTPToolRuntimeSchemas(toolRaw);
      node.jsonSchema = requestSchema;
      // 空字符串代表用户主动清空，历史缺失值才使用工具定义描述。
      if (node.intro !== '' && !node.intro) {
        node.intro = toolRaw.description;
      }
      mergeToolNodeInputs({
        node,
        jsonSchema: inputSchema,
        schemaType: 'http'
      });
    });
  };

  await Promise.all([parseToolset(), parseMcpTool(), parseHttpTool()]);

  const toolNodeIds = new Set(
    edges
      .filter((edge) => edge.targetHandle === NodeOutputKeyEnum.selectedTools)
      .map((edge) => edge.target)
  );

  // runtime 内部只消费 selectedType；所有存量协议兼容都在执行入口一次完成。
  nodes.forEach((node) => {
    const isTool = toolNodeIds.has(node.nodeId) || node.flowNodeType === FlowNodeTypeEnum.tool;
    node.inputs = node.inputs.map((input) => normalizeFlowNodeInputType(input, { isTool }));
  });
};

/**
 * 生成节点执行失败时的标准返回结构。
 *
 * error 保留错误分支可引用的输出，rawError 独立保留原始异常供分类和日志判断。
 * 展示文本可独立覆盖，例如 HTTP 节点会补充响应体摘要；不覆盖原始异常。
 * nodeResponse/toolResponse 只接收可展示数据，避免异常堆栈和 cause 进入持久化或模型上下文。
 */
export const getNodeErrResponse = <TError extends Record<string, any> = Record<string, never>>({
  error,
  errorText: displayErrorText,
  customErr,
  responseData,
  runTimes,
  system_memories
}: {
  error: unknown;
  errorText?: string;
  customErr?: TError;
  [DispatchNodeResponseKeyEnum.nodeResponse]?: Record<string, any>;
  [DispatchNodeResponseKeyEnum.runTimes]?: number;
  [DispatchNodeResponseKeyEnum.memories]?: Record<string, any>;
}) => {
  const errorText = displayErrorText ?? getErrText(error);

  return {
    [DispatchNodeResponseKeyEnum.runTimes]: runTimes,
    [DispatchNodeResponseKeyEnum.memories]: system_memories,
    rawError: error,
    error: {
      [NodeOutputKeyEnum.errorText]: errorText,
      ...(typeof customErr === 'object' ? customErr : {})
    } as {
      [NodeOutputKeyEnum.errorText]: string;
    } & TError,
    [DispatchNodeResponseKeyEnum.nodeResponse]: {
      errorText,
      ...(typeof responseData === 'object' ? responseData : {})
    },
    [DispatchNodeResponseKeyEnum.toolResponse]: {
      error: errorText,
      ...(typeof customErr === 'object' ? customErr : {})
    }
  };
};

/**
 * 将计费点数归一化为有限数字。
 *
 * 子流程汇总可能遇到 undefined、null 或异常 NaN，这里统一按 0 处理，避免计费累加结果
 * 被非有限值污染。
 */
export const safePoints = (val: number | undefined | null): number =>
  Number.isFinite(val) ? (val as number) : 0;

/**
 * 汇总一次子 workflow 的 usage，并追加到父节点 usage 列表。
 *
 * moduleName 会带上迭代序号，便于 loop/parallelRun 这类重复执行节点在账单详情中区分
 * 每次子流程执行产生的点数。
 */
export const pushSubWorkflowUsage = ({
  usagePush,
  response,
  name,
  iteration
}: {
  usagePush: (usages: ChatNodeUsageType[]) => void;
  response: DispatchFlowResponse;
  name: string;
  iteration: number;
}): number => {
  const itemUsagePoint = response.flowUsages.reduce(
    (acc, usage) => acc + safePoints(usage.totalPoints),
    0
  );
  usagePush([{ totalPoints: itemUsagePoint, moduleName: `${name}-${iteration}` }]);
  return itemUsagePoint;
};

/**
 * 收集子 workflow 返回的自定义反馈，并追加到调用方维护的反馈数组。
 */
export const collectResponseFeedbacks = (
  response: DispatchFlowResponse,
  target: string[]
): string[] => {
  const feedbacks = response[DispatchNodeResponseKeyEnum.customFeedbacks];
  if (feedbacks && feedbacks.length > 0) {
    target.push(...feedbacks);
  }
  return target;
};

/**
 * 将子流程中的 nestedStart 标记为入口，并注入当前迭代 item 与 1-based index。
 *
 * loop 与 parallelRun 都会复用该逻辑，确保嵌套子流程拿到一致的输入变量约定。
 */
export const injectNestedStartInputs = ({
  nodes,
  childrenNodeIdList,
  item,
  index
}: {
  nodes: RuntimeNodeItemType[];
  childrenNodeIdList: string[];
  item: any;
  index: number;
}): void => {
  nodes.forEach((node) => {
    if (!childrenNodeIdList.includes(node.nodeId)) return;
    if (node.flowNodeType === FlowNodeTypeEnum.nestedStart) {
      node.isEntry = true;
      node.inputs.forEach((input) => {
        if (input.key === NodeInputKeyEnum.nestedStartInput) {
          input.value = item;
        } else if (input.key === NodeInputKeyEnum.nestedStartIndex) {
          input.value = index + 1; // 1-based
        }
      });
    }
  });
};
