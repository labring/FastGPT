import { type CanonicalWorkflowData, CanonicalWorkflowDataSchema } from '../schema';
import { type LegacyWorkflowDataInput, LegacyWorkflowDataSchema } from './schema';
import {
  migrateLegacyFlowNodeInputToCurrent,
  migrateLegacyHttpToolInputDefaultMode,
  migrateLegacyWorkflowToolInputDefaultMode
} from './input';
import { migrateLegacyWorkflowStructureData } from './structure';
import { isPlainRecord } from '../../../../common/system/utils';
import { migrateSystemConfigToChatConfig } from './systemConfig';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum,
  workflowSystemVariables
} from '../../node/constant';
import {
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  VARIABLE_NODE_ID,
  WorkflowIOValueTypeEnum
} from '../../constants';
import { StoreSecretValueTypeSchema } from '../../../../common/secret/type';
import { migrateSecretStoreToCurrent, migrateWorkflowSecretValues } from '../secret';
import { getElseIFLabel } from '../../../../common/workflow/condition';
import {
  areWorkflowNodesInSameScope,
  getHandleId,
  getWorkflowReferenceSourceNodes,
  isWorkflowReferenceEdgeValid,
  isWorkflowErrorBranchReachable,
  isWorkflowReferenceItem,
  isValidReferenceValueFormat,
  nodeInputIsReference,
  filterSelectableWorkflowNodeOutputs
} from '../../../../common/workflow/reference';

// 这些旧插件没有持久化 catchError，但当前运行时需要显式开启错误分支。
const legacyCatchErrorPluginIds = new Set([
  'systemTool-dalle3',
  'systemTool-aliModelStudio/flux',
  'systemTool-aliModelStudio/wanxTxt2ImgV2',
  'systemTool-blackForestLab/kontextEditing',
  'systemTool-blackForestLab/kontextGeneration',
  'systemTool-bocha',
  'systemTool-searchXNG'
]);

/** 将画布层曾承担的结构兼容集中到 migration。 */
const migrateLegacyCanvasStructure = (
  workflow: CanonicalWorkflowData,
  startFiles?: { startId: string; chatIds: Set<string>; upload: boolean }
): CanonicalWorkflowData => {
  const branchHandleMap = new Map<string, string>();
  const catchErrorNodeIds = new Set<string>();
  const nodes = workflow.nodes.map((node) => {
    // 旧 MCP ToolSet 把配置直接塞在第一个输入的 value 中；当前结构统一放到 toolConfig。
    const legacyToolSetValue = node.inputs[0]?.value;
    const shouldMigrateLegacyMcpToolSet =
      node.flowNodeType === FlowNodeTypeEnum.toolSet &&
      !node.toolConfig?.mcpToolSet &&
      !node.toolConfig?.httpToolSet &&
      !node.toolConfig?.systemToolSet &&
      !!node.pluginId &&
      !!legacyToolSetValue &&
      typeof legacyToolSetValue === 'object' &&
      !Array.isArray(legacyToolSetValue);
    const legacyMcpToolSet = shouldMigrateLegacyMcpToolSet
      ? (legacyToolSetValue as Record<string, unknown>)
      : undefined;
    // 只有已确认的旧 MCP 配置才迁移 headerSecret，避免扫描普通输入中的同名业务字段。
    const legacyHeaderSecret = StoreSecretValueTypeSchema.safeParse(
      migrateSecretStoreToCurrent(legacyMcpToolSet?.headerSecret)
    );
    const inputs = node.inputs.map((input) => {
      // 文件列表实际是 JSON 数组；旧的单行 input 控件会导致编辑和解析类型不匹配。
      if (
        (node.flowNodeType === FlowNodeTypeEnum.chatNode ||
          node.flowNodeType === FlowNodeTypeEnum.toolCall) &&
        input.key === NodeInputKeyEnum.fileUrlList &&
        input.renderTypeList.includes(FlowNodeInputTypeEnum.input)
      ) {
        return {
          ...input,
          renderTypeList: input.renderTypeList.map((type) =>
            type === FlowNodeInputTypeEnum.input ? FlowNodeInputTypeEnum.JSONEditor : type
          ),
          selectedType:
            input.selectedType === FlowNodeInputTypeEnum.input
              ? FlowNodeInputTypeEnum.JSONEditor
              : input.selectedType
        };
      }

      if (
        node.flowNodeType === FlowNodeTypeEnum.ifElseNode &&
        input.key === NodeInputKeyEnum.ifElseList
      ) {
        const list = Array.isArray(input.value) ? input.value : [];
        const branchIds = new Set<string>();
        return {
          ...input,
          value: list.map((item, index) => {
            // 旧分支可能没有 branchId，或多个分支复用了同一个 ID；这里生成稳定且唯一的 ID。
            const baseBranchId =
              item && typeof item === 'object' && typeof item.branchId === 'string'
                ? item.branchId
                : getElseIFLabel(index);
            const branchId = branchIds.has(baseBranchId)
              ? `${baseBranchId}-${index}`
              : baseBranchId;
            branchIds.add(branchId);
            // 分支 ID 改变后，旧 edge 的 sourceHandle 也必须在下面同步替换。
            branchHandleMap.set(
              getHandleId({ nodeId: node.nodeId, type: 'source', key: getElseIFLabel(index) }),
              getHandleId({ nodeId: node.nodeId, type: 'source', key: branchId })
            );
            return { ...item, branchId };
          })
        };
      }

      if (
        node.flowNodeType === FlowNodeTypeEnum.agent &&
        input.selectedType === undefined &&
        [
          NodeInputKeyEnum.skills,
          NodeInputKeyEnum.selectedTools,
          NodeInputKeyEnum.datasetSelectList
        ].includes(input.key as NodeInputKeyEnum)
      ) {
        // 旧 Agent 资源输入没有 selectedType 时默认使用第一个手动选择模式；引用值不能继续保留。
        return {
          ...input,
          selectedType: input.renderTypeList[0],
          value: nodeInputIsReference(input) ? [] : input.value
        };
      }

      if (
        node.flowNodeType === FlowNodeTypeEnum.datasetSearchNode &&
        input.key === NodeInputKeyEnum.userChatInput
      ) {
        // 旧 Dataset Search 复用了 userChatInput；当前使用数组输入，展示 label 由画布 hydration 从模板补齐。
        const isReferenceValue = isValidReferenceValueFormat(input.value);
        // 改名时保留通用迁移已确认的工具默认来源。已有搜索词、默认值或引用仍按原规则迁移。
        const useAgentDefault =
          input.selectedType === FlowNodeInputTypeEnum.agentGenerated &&
          input.defaultToAgentGenerated === true &&
          input.defaultValue === undefined &&
          (input.value === undefined || (Array.isArray(input.value) && input.value.length === 0));
        return {
          ...input,
          key: NodeInputKeyEnum.datasetSearchInput,
          value: isReferenceValue ? [input.value] : input.value,
          valueType: WorkflowIOValueTypeEnum.arrayString,
          selectedType: useAgentDefault
            ? FlowNodeInputTypeEnum.agentGenerated
            : isReferenceValue
              ? FlowNodeInputTypeEnum.reference
              : FlowNodeInputTypeEnum.input
        };
      }

      return input;
    });

    // 缺少 catchError 的旧代码、HTTP 和部分系统插件需要补出 catch 分支。
    const requiresCatchError =
      node.catchError === undefined &&
      (node.flowNodeType === FlowNodeTypeEnum.code ||
        node.flowNodeType === FlowNodeTypeEnum.httpRequest468 ||
        (node.pluginId !== undefined && legacyCatchErrorPluginIds.has(node.pluginId)));
    if (requiresCatchError) catchErrorNodeIds.add(node.nodeId);
    return {
      ...node,
      inputs: shouldMigrateLegacyMcpToolSet ? inputs.slice(1) : inputs,
      ...(legacyMcpToolSet
        ? {
            toolConfig: {
              ...node.toolConfig,
              mcpToolSet: {
                url: typeof legacyMcpToolSet.url === 'string' ? legacyMcpToolSet.url : '',
                ...(legacyHeaderSecret.success ? { headerSecret: legacyHeaderSecret.data } : {}),
                toolList: Array.isArray(legacyMcpToolSet.toolList) ? legacyMcpToolSet.toolList : []
              }
            }
          }
        : {}),
      ...(requiresCatchError
        ? { catchError: true }
        : node.catchError === undefined && node.pluginId
          ? { catchError: false }
          : {})
    };
  });
  // 分支 ID 迁移只影响 sourceHandle；先重写已有边，再基于当前节点补 catch 边。
  const edgeKeys = new Set(
    workflow.edges.map((edge) => {
      const sourceHandle = branchHandleMap.get(edge.sourceHandle) ?? edge.sourceHandle;
      return `${edge.source}|${sourceHandle}|${edge.target}|${edge.targetHandle}`;
    })
  );
  const edges = workflow.edges.map((edge) => ({
    ...edge,
    sourceHandle: branchHandleMap.get(edge.sourceHandle) ?? edge.sourceHandle
  }));
  nodes.forEach((node) => {
    if (!catchErrorNodeIds.has(node.nodeId)) return;
    workflow.edges
      .filter((edge) => edge.source === node.nodeId)
      .forEach((edge) => {
        // catch 边复用原目标，仅把 sourceHandle 切换到统一的 source_catch/right。
        const sourceHandle = getHandleId({
          nodeId: edge.source,
          type: 'source_catch',
          key: 'right'
        });
        const key = `${edge.source}|${sourceHandle}|${edge.target}|${edge.targetHandle}`;
        if (edgeKeys.has(key)) return;
        edgeKeys.add(key);
        edges.push({ ...edge, sourceHandle });
      });
  });

  // 分支端口和异常边已确定，普通输出和异常输出共用同一组有效入边。
  const buildReferenceGraph = () => {
    const byId = new Map(nodes.map((node) => [node.nodeId, node]));
    const parentByNodeId = new Map<string, string>();
    const incoming = new Map<string, typeof edges>();
    for (const node of nodes) {
      if (node.parentNodeId) parentByNodeId.set(node.nodeId, node.parentNodeId);
    }
    for (const edge of edges) {
      if (
        !isWorkflowReferenceEdgeValid({
          source: byId.get(edge.source),
          target: byId.get(edge.target),
          sourceHandle: edge.sourceHandle
        })
      )
        continue;
      const list = incoming.get(edge.target) ?? [];
      list.push(edge);
      incoming.set(edge.target, list);
    }
    const getIncomingEdges = (id: string) => incoming.get(id) ?? [];
    const getSources = (nodeId: string) =>
      byId.size !== nodes.length
        ? []
        : getWorkflowReferenceSourceNodes({
            nodeId,
            getNodeById: (id) => byId.get(id),
            getIncomingEdges
          });
    return { parentByNodeId, getIncomingEdges, getSources };
  };
  let referenceGraph: ReturnType<typeof buildReferenceGraph> | undefined;

  /** 4.14.11 以前按元组首项区分手填和引用。仅为已声明的字符串变量恢复无歧义的来源。 */
  const migrateVariableUpdates = (nodeId: string, updates: unknown[]) => {
    let sources: CanonicalWorkflowData['nodes'] | undefined;
    return updates.map((item: unknown) => {
      if (
        !item ||
        typeof item !== 'object' ||
        'renderType' in item ||
        !('valueType' in item) ||
        item.valueType !== WorkflowIOValueTypeEnum.string ||
        !('variable' in item) ||
        !isWorkflowReferenceItem(item.variable) ||
        item.variable[0] !== VARIABLE_NODE_ID ||
        !('value' in item) ||
        !Array.isArray(item.value) ||
        item.value.length !== 2
      ) {
        return item;
      }

      const [, key] = item.variable;
      // 编辑器和运行时由系统变量覆盖同名应用变量，不能依据被覆盖的声明推断赋值模式。
      if (workflowSystemVariables.some((variable) => variable.key === key)) return item;
      const variables = workflow.chatConfig.variables?.filter((variable) => variable.key === key);
      if (variables?.length !== 1 || variables[0].valueType !== item.valueType) return item;

      const [sourceId, outputId] = item.value;
      if (sourceId === '' && typeof outputId === 'string' && outputId !== '') {
        return { ...item, renderType: FlowNodeInputTypeEnum.input };
      }
      if (!isWorkflowReferenceItem(item.value)) return item;

      // 仅旧引用需要遍历图。沿用编辑器的可见范围，跳过失效端口和类型不明的输出。
      const graph = (referenceGraph ??= buildReferenceGraph());
      sources ??= graph.getSources(nodeId);
      const source = sources.find((source) => source.nodeId === sourceId);
      if (!source) return item;
      const outputs = source.outputs.filter((output) => output.id === outputId);
      if (outputs.length !== 1 || outputs[0].valueType !== item.valueType) return item;
      if (!filterSelectableWorkflowNodeOutputs({ outputs, catchError: source.catchError }).length)
        return item;
      if (
        outputs[0].type === FlowNodeOutputTypeEnum.error &&
        !isWorkflowErrorBranchReachable({
          sourceNodeId: source.nodeId,
          targetNodeId: nodeId,
          parentByNodeId: graph.parentByNodeId,
          getIncomingEdges: graph.getIncomingEdges
        })
      )
        return item;
      return { ...item, renderType: FlowNodeInputTypeEnum.reference };
    });
  };

  for (const node of nodes) {
    if (startFiles?.chatIds.has(node.nodeId)) {
      const graph = (referenceGraph ??= buildReferenceGraph());
      const start = graph
        .getSources(node.nodeId)
        .find((source) => source.nodeId === startFiles.startId);
      const input = node.inputs.find((input) => input.key === NodeInputKeyEnum.fileUrlList);
      if (start && input && areWorkflowNodesInSameScope(start, node)) {
        // 清空绑定会同时停用历史附件解析。JSON 文本保留绑定且运行时求值为 []。
        if (startFiles.upload) input.selectedType = FlowNodeInputTypeEnum.reference;
        else input.value = '[]';
      }
    }
    if (node.flowNodeType !== FlowNodeTypeEnum.variableUpdate) continue;
    for (const input of node.inputs) {
      if (input.key === NodeInputKeyEnum.updateList && Array.isArray(input.value)) {
        input.value = migrateVariableUpdates(node.nodeId, input.value);
      }
    }
  }
  return { ...workflow, nodes, edges };
};
/**
 * 将无需资源解析的历史结构收敛为当前 workflow 结构。
 * Agent 工具缺失 inputs 的补全由上层统一入口通过 resolver 处理。
 */
export const migrateLegacyWorkflowStructureToCurrent = (
  input: LegacyWorkflowDataInput,
  sourceVersion?: string
): CanonicalWorkflowData => {
  // 先把输入收敛到只允许历史字段的边界，避免后续迁移函数处理任意脏数据。
  const normalized = migrateLegacyWorkflowStructureData({
    nodes: input.nodes,
    edges: input.edges,
    chatConfig: input.chatConfig
  });
  const legacy = LegacyWorkflowDataSchema.parse(migrateWorkflowSecretValues(normalized));
  // 废弃的系统配置节点需要先合并到 chatConfig，再从画布中移除。
  const workflow = migrateSystemConfigToChatConfig(legacy);
  // 工具节点由 selectedTools 边识别，后续输入迁移需要据此决定默认来源。
  const toolNodeIds = new Set(
    workflow.edges
      .filter((edge) => edge.targetHandle === NodeOutputKeyEnum.selectedTools)
      .map((edge) => edge.target)
  );

  /** 4.14.6 连线会在手填模式写入开始节点引用，运行时仍解析元组。4.15.0 已按模式取值。 */
  const getLegacyStartFileBindings = () => {
    if (sourceVersion !== '4.14.6') return;

    // 通用清洗会补空输出、id 和 static 类型。只采信导入包明确声明的输出。
    const records = input.nodes.filter(isPlainRecord);
    const starts = records.filter((node) => node.flowNodeType === FlowNodeTypeEnum.workflowStart);
    if (starts.length !== 1) return;
    const { nodeId: startId, outputs } = starts[0];
    if (
      typeof startId !== 'string' ||
      startId === VARIABLE_NODE_ID ||
      !Array.isArray(outputs) ||
      !outputs.every(isPlainRecord)
    )
      return;
    const files = outputs.filter(
      (output) =>
        output.id === NodeOutputKeyEnum.userFiles || output.key === NodeOutputKeyEnum.userFiles
    );
    const config = workflow.chatConfig.fileSelectConfig;
    const upload = config?.canSelectFile === true || config?.canSelectImg === true;
    if (upload) {
      const [file] = files;
      if (
        files.length !== 1 ||
        file.id !== NodeOutputKeyEnum.userFiles ||
        file.key !== NodeOutputKeyEnum.userFiles ||
        file.type !== FlowNodeOutputTypeEnum.static ||
        file.valueType !== WorkflowIOValueTypeEnum.arrayString ||
        file.invalid
      )
        return;
    } else if (files.length) return;

    // 在输入下标被移除前识别旧控件。显式选择、工具参数和手填内容沿用既有转换。
    const chatIds = new Set<string>();
    for (const node of records) {
      if (
        node.flowNodeType !== FlowNodeTypeEnum.chatNode ||
        typeof node.nodeId !== 'string' ||
        toolNodeIds.has(node.nodeId) ||
        !Array.isArray(node.inputs)
      )
        continue;
      const inputs = node.inputs
        .filter(isPlainRecord)
        .filter((input) => input.key === NodeInputKeyEnum.fileUrlList);
      if (inputs.length !== 1) continue;
      const [file] = inputs;
      const { renderTypeList, value } = file;
      if (
        file.valueType !== WorkflowIOValueTypeEnum.arrayString ||
        file.required ||
        file.canEdit ||
        file.defaultValue !== undefined ||
        file.isToolParam ||
        file.defaultToAgentGenerated ||
        file.toolDescription ||
        file.customJsonSchema
      )
        continue;
      if (
        file.selectedType === undefined &&
        file.selectedTypeIndex === 1 &&
        Array.isArray(renderTypeList) &&
        renderTypeList.length === 2 &&
        renderTypeList[0] === FlowNodeInputTypeEnum.reference &&
        renderTypeList[1] === FlowNodeInputTypeEnum.input &&
        Array.isArray(value) &&
        value.length === 1 &&
        isWorkflowReferenceItem(value[0]) &&
        value[0][0] === startId &&
        value[0][1] === NodeOutputKeyEnum.userFiles
      ) {
        chatIds.add(node.nodeId);
      }
    }
    for (const edge of workflow.edges) {
      if (edge.sourceHandle === NodeOutputKeyEnum.selectedTools) chatIds.delete(edge.target);
    }
    return { startId, chatIds, upload };
  };
  const startFiles = getLegacyStartFileBindings();

  const migrated = {
    ...workflow,
    nodes: workflow.nodes.map((node) => {
      const isTool = toolNodeIds.has(node.nodeId);
      // 只有真实工具输入才使用旧 toolDescription 推断 isToolParam，避免普通节点误判。
      const allowLegacyToolDescriptionFallback =
        isTool &&
        (node.flowNodeType === FlowNodeTypeEnum.pluginModule ||
          !!node.toolConfig?.systemTool ||
          !!node.pluginId?.startsWith('systemTool-') ||
          !!node.pluginId?.startsWith('commercial-'));
      const hasSingleChildHistory =
        !isTool &&
        node.flowNodeType === FlowNodeTypeEnum.appModule &&
        node.inputs.filter(({ key }) => key === NodeInputKeyEnum.history).length === 1;
      const inputs = node.inputs.map((input) => {
        const sourceInput = (() => {
          // toolParams 的全部输入均由 Agent 工具调用生成。
          if (node.flowNodeType === FlowNodeTypeEnum.toolParams) {
            return {
              ...input,
              defaultToAgentGenerated: true,
              selectedType: FlowNodeInputTypeEnum.agentGenerated
            };
          }

          // 旧子应用未保存控件时，数字默认值会掩盖已有的系统历史引用。保留显式选择和工具参数。
          if (
            hasSingleChildHistory &&
            input.key === NodeInputKeyEnum.history &&
            input.valueType === WorkflowIOValueTypeEnum.chatHistory &&
            input.selectedType === undefined &&
            input.selectedTypeIndex === undefined &&
            input.isToolParam !== true &&
            input.defaultToAgentGenerated !== true &&
            input.renderTypeList?.[0] === FlowNodeInputTypeEnum.numberInput &&
            input.renderTypeList.includes(FlowNodeInputTypeEnum.reference) &&
            isWorkflowReferenceItem(input.value) &&
            input.value[0] === VARIABLE_NODE_ID &&
            input.value[1] === 'histories' &&
            !workflow.chatConfig.variables?.some((variable) => variable.key === 'histories')
          ) {
            return { ...input, selectedType: FlowNodeInputTypeEnum.reference };
          }

          // HTTP 468 的旧默认模式规则与普通工作流输入不同，先单独恢复再做通用归一。
          return node.flowNodeType === FlowNodeTypeEnum.httpRequest468
            ? migrateLegacyHttpToolInputDefaultMode(input)
            : input;
        })();

        return migrateLegacyFlowNodeInputToCurrent(sourceInput, {
          isTool: isTool || node.flowNodeType === FlowNodeTypeEnum.toolParams,
          allowLegacyToolDescriptionFallback
        });
      });

      const migratedInputs =
        node.flowNodeType === FlowNodeTypeEnum.agent
          ? inputs.map((input) => {
              const isManualSelectionInput = [
                NodeInputKeyEnum.skills,
                NodeInputKeyEnum.selectedTools,
                NodeInputKeyEnum.datasetSelectList
              ].includes(input.key as NodeInputKeyEnum);
              const sourceInput = node.inputs.find(({ key }) => key === input.key);
              if (!isManualSelectionInput || sourceInput?.selectedType !== undefined) {
                return input;
              }
              // 旧 Agent 资源输入没有保存选择模式；引用型历史值已无法解析，回退为空手动选择。
              return {
                ...input,
                selectedType: input.renderTypeList[0],
                value: nodeInputIsReference(input) ? [] : input.value
              };
            })
          : inputs;

      if (node.flowNodeType !== FlowNodeTypeEnum.pluginInput) {
        return { ...node, inputs: migratedInputs };
      }

      // pluginInput 是工具定义的边界：当前只允许手动/引用模式，不把 agentGenerated 持久化回节点。
      const normalizedInputs = migratedInputs
        .map(migrateLegacyWorkflowToolInputDefaultMode)
        .map((input) => {
          const renderTypeList = (input.renderTypeList ?? []).filter(
            (type) => type !== FlowNodeInputTypeEnum.agentGenerated
          );
          return {
            ...input,
            renderTypeList,
            selectedType:
              input.selectedType === FlowNodeInputTypeEnum.agentGenerated
                ? renderTypeList[0]
                : input.selectedType
          };
        });

      return { ...node, inputs: normalizedInputs };
    })
  };

  // 所有历史规则完成后再做 canonical 校验，保证调用方只拿到当前结构。
  return CanonicalWorkflowDataSchema.parse(
    migrateLegacyCanvasStructure(migrated as CanonicalWorkflowData, startFiles)
  );
};
