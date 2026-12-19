import { WorkflowDiagnosticCodeEnum } from '@fastgpt/global/core/workflow/diagnostic/constants';
import type { WorkflowDocument } from '@fastgpt/global/core/workflow/type/document';
import { WorkflowCommandError, type WorkflowDiagnostic } from '../domain/diagnostic';
import { compileExecutionEdge, decompileStoreEdge, decompileStoreSourcePort } from './compiler';
import {
  type WorkflowExecutionEdge,
  type ExecutionSourcePortRef
} from '@fastgpt/global/core/workflow/type/edge';

import {
  isInteractiveNodeType,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  getWorkflowBranchInputKey,
  isToolWorkflowConnectionAllowed,
  normalizeWorkflowSourceHandle,
  normalizeWorkflowTargetHandle
} from '@fastgpt/global/common/workflow/connection';
import { IfElseResultEnum } from '@fastgpt/global/core/workflow/template/system/ifElse/constant';
import {
  areWorkflowNodesInSameScope,
  nodeInputIsReference
} from '@fastgpt/global/common/workflow/reference';
import { USER_SELECT_REFERENCE_HANDLE_KEY } from '@fastgpt/global/core/workflow/template/system/interactive/userSelect';
import { getIfElseBranchHandleKey } from '@fastgpt/global/common/workflow/condition';
import type { IfElseListItemType } from '@fastgpt/global/core/workflow/template/system/ifElse/type';
import { getDocumentNode } from '../nesting/service';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { moduleTemplatesFlat } from '@fastgpt/global/core/workflow/template/constants';
import { buildNodeTemplateContext } from '@fastgpt/global/common/workflow/editor/utils';
import {
  getNodeContainerCheckError,
  isTemplateVisible
} from '@fastgpt/global/core/workflow/template/context';
import {
  NODE_TYPES_WITHOUT_NEXT_PORT,
  NODE_TYPES_WITHOUT_TARGET_PORT,
  NODE_TYPES_WITHOUT_TOOL_TARGET
} from '../template/contract';

export const executionEdgesEqual = (left: WorkflowExecutionEdge, right: WorkflowExecutionEdge) =>
  JSON.stringify(left) === JSON.stringify(right);

/** 返回节点在 insert 场景下用于承接旧 target 的默认执行出口。 */
export const getDefaultExecutionSourcePort = (
  document: WorkflowDocument,
  nodeId: string
): ExecutionSourcePortRef => {
  const node = getDocumentNode(document, nodeId);
  const inputKey = getWorkflowBranchInputKey(node.flowNodeType);
  if (inputKey !== undefined) {
    if (node.flowNodeType === FlowNodeTypeEnum.ifElseNode) {
      return { kind: 'branch', nodeId, branchKey: IfElseResultEnum.ELSE };
    }
    const input = node.inputs.find((item) => item.key === inputKey);
    // 动态选项共用一个出口，不再按运行前未知的选项生成分支。
    if (node.flowNodeType === FlowNodeTypeEnum.userSelect && input && nodeInputIsReference(input)) {
      return { kind: 'branch', nodeId, branchKey: USER_SELECT_REFERENCE_HANDLE_KEY };
    }
    const options = input?.value;
    const branchKey =
      Array.isArray(options) && options[0] && typeof options[0].key === 'string'
        ? options[0].key
        : undefined;
    if (branchKey) return { kind: 'branch', nodeId, branchKey };
  }
  if (NODE_TYPES_WITHOUT_NEXT_PORT.has(node.flowNodeType)) {
    throw new WorkflowCommandError([
      { code: WorkflowDiagnosticCodeEnum.nodeHasNoDefaultSourcePort, severity: 'error', nodeId }
    ]);
  }
  return { kind: 'next', nodeId };
};

/** 返回节点当前配置实际声明的分支端口，供连接校验和显式删除端口的边清理共用。 */
export const getExecutionBranchKeys = (node: StoreNodeItemType): string[] => {
  const inputKey = getWorkflowBranchInputKey(node.flowNodeType);
  if (inputKey === undefined) return [];

  const input = node.inputs.find((item) => item.key === inputKey);
  if (node.flowNodeType === FlowNodeTypeEnum.userSelect && input && nodeInputIsReference(input))
    return [USER_SELECT_REFERENCE_HANDLE_KEY];
  const value = Array.isArray(input?.value) ? input.value : [];
  if (node.flowNodeType === FlowNodeTypeEnum.ifElseNode)
    return [
      ...value.map((item, index) => getIfElseBranchHandleKey(item as IfElseListItemType, index)),
      IfElseResultEnum.ELSE
    ];
  return value
    .map((item) => (item && typeof item === 'object' ? (item as { key?: unknown }).key : undefined))
    .filter((key): key is string => typeof key === 'string');
};

/**
 * 根据真实执行出口识别可受控的回流路径，不推测条件值或模型的选择结果。
 * 报错捕获开启后，成功出口与异常出口互斥：失败会跳过所有成功出口，成功会跳过异常出口。
 * 工具挂载不是同层执行分支；失效的历史出口也不能凭节点类型获得回环豁免。
 */
const isConditionalExecutionSource = ({
  node,
  source
}: {
  node: StoreNodeItemType;
  source: ExecutionSourcePortRef;
}) => {
  if (source.kind === 'selectedTools') return false;
  if (source.kind === 'branch') return getExecutionBranchKeys(node).includes(source.branchKey);
  if (source.kind === 'next' && NODE_TYPES_WITHOUT_NEXT_PORT.has(node.flowNodeType)) return false;
  if (
    source.kind === 'sourceOutput' &&
    !node.outputs.some(
      (output) =>
        output.key === source.outputKey &&
        output.type === FlowNodeOutputTypeEnum.source &&
        output.invalid !== true
    )
  )
    return false;
  return node.catchError === true || isInteractiveNodeType(node.flowNodeType);
};

type ConnectionCandidate = {
  source?: string | null;
  target?: string | null;
  sourceHandle?: string | null;
  targetHandle?: string | null;
};

type ConnectionGraphEdge = {
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
};

export type ExecutionConnectionResult =
  | { allowed: true }
  | { allowed: false; reason: WorkflowDiagnostic };

type ConnectionGraph = {
  edges: (ConnectionGraphEdge | WorkflowExecutionEdge)[];
  getNodeById: (nodeId: string) => StoreNodeItemType | undefined;
};

const isExecutionEdge = (
  item: ConnectionCandidate | WorkflowExecutionEdge
): item is WorkflowExecutionEdge => typeof item.source === 'object' && item.source !== null;

/** 按本次快照解析真实出口。只有不经过条件出口的边参与串行回环搜索。 */
const buildConnectionTopology = ({ edges, getNodeById }: ConnectionGraph) => {
  const executionTargets = new Map<string, string[]>();
  const graphEdges = edges.map((item): ConnectionGraphEdge => {
    const topology = isExecutionEdge(item)
      ? {
          source: item.source.nodeId,
          target: item.target.nodeId,
          targetHandle:
            item.target.kind === 'selectedTools' ? NodeOutputKeyEnum.selectedTools : undefined
        }
      : item;
    const node = getNodeById(topology.source);
    const conditional = (() => {
      if (!node) return false;
      if (isExecutionEdge(item)) return isConditionalExecutionSource({ node, source: item.source });
      if (!item.sourceHandle) return false;
      try {
        const source = decompileStoreSourcePort({
          edge: { source: item.source, sourceHandle: item.sourceHandle },
          document: { nodes: [node] }
        });
        return isConditionalExecutionSource({ node, source });
      } catch (error) {
        // 旧图中无关的未知 handle 不阻断编辑，但也不能作为条件分支绕过回环限制。
        if (error instanceof WorkflowCommandError) return false;
        throw error;
      }
    })();
    if (!conditional) {
      const targets = executionTargets.get(topology.source) ?? [];
      targets.push(topology.target);
      executionTargets.set(topology.source, targets);
    }
    return topology;
  });
  return { graphEdges, executionTargets };
};

type ConnectionCheckOptions = ConnectionGraph & { checkDuplicate?: boolean };

/** 单次拖线返回可展示的拒绝原因，未知历史端口的处理与整图校验一致。 */
export const checkExecutionConnection = ({
  connection,
  ...options
}: ConnectionCheckOptions & {
  connection: ConnectionCandidate | WorkflowExecutionEdge;
}): ExecutionConnectionResult => {
  try {
    const check = createExecutionEdgeValidator(options);
    check(connection);
    return { allowed: true };
  } catch (error) {
    if (error instanceof WorkflowCommandError)
      return { allowed: false, reason: error.diagnostics[0] };
    throw error;
  }
};

/** 复用范围仅限当前检查。拖线按请求独立创建，整图检查的所有已有边共享同一份拓扑。 */
export const createExecutionEdgeValidator = ({
  edges,
  getNodeById,
  checkDuplicate = true
}: ConnectionCheckOptions) => {
  let topology: ReturnType<typeof buildConnectionTopology> | undefined;
  return (connection: ConnectionCandidate | WorkflowExecutionEdge) => {
    const sourceId = isExecutionEdge(connection) ? connection.source.nodeId : connection.source;
    const targetId = isExecutionEdge(connection) ? connection.target.nodeId : connection.target;
    const sourceNode = sourceId ? getNodeById(sourceId) : undefined;
    const targetNode = targetId ? getNodeById(targetId) : undefined;
    if (!sourceNode || !targetNode) {
      throw new WorkflowCommandError([
        {
          code: WorkflowDiagnosticCodeEnum.nodeNotFound,
          severity: 'error',
          nodeId: (!sourceNode ? sourceId : targetId) ?? undefined
        }
      ]);
    }
    const document = { nodes: [sourceNode, targetNode] };
    const edge = (() => {
      if (isExecutionEdge(connection)) return connection;
      const candidate = connection;
      if (!candidate.sourceHandle || !candidate.targetHandle) {
        throw new WorkflowCommandError([
          { code: WorkflowDiagnosticCodeEnum.edgeHandleUnsupported, severity: 'error' }
        ]);
      }
      return decompileStoreEdge(
        {
          source: sourceNode.nodeId,
          target: targetNode.nodeId,
          sourceHandle: candidate.sourceHandle,
          targetHandle: candidate.targetHandle
        },
        document
      );
    })();
    topology ??= buildConnectionTopology({ edges, getNodeById });
    const compiled = assertExecutionEdgeRules({ document, edge, topology, getNodeById });

    // 历史普通端口按投影后的方向判重，同时保留真实命名出口和工具端口的区别。
    const duplicated =
      checkDuplicate &&
      edges.some((item) => {
        if (isExecutionEdge(item)) return executionEdgesEqual(item, edge);
        if (item.source !== compiled.source || item.target !== compiled.target) return false;

        return (
          normalizeWorkflowSourceHandle(item.sourceHandle ?? '', sourceNode) ===
            compiled.sourceHandle &&
          normalizeWorkflowTargetHandle(item.targetHandle ?? '', item.target) ===
            compiled.targetHandle
        );
      });
    if (duplicated) {
      throw new WorkflowCommandError([
        { code: WorkflowDiagnosticCodeEnum.edgeDuplicated, severity: 'error', params: { edge } }
      ]);
    }
  };
};

/** 对语义端口执行连线规则，拒绝时报告具体原因。 */
const assertExecutionEdgeRules = ({
  document,
  edge,
  topology: { graphEdges, executionTargets },
  getNodeById
}: {
  document: Pick<WorkflowDocument, 'nodes'>;
  edge: WorkflowExecutionEdge;
  topology: ReturnType<typeof buildConnectionTopology>;
  getNodeById: ConnectionGraph['getNodeById'];
}) => {
  const [sourceNode, targetNode] = document.nodes;
  // 用户选择返回自身会重新挂起等待下一次回答，仍需通过下方真实分支端口校验。
  const returnsToMenu =
    sourceNode.flowNodeType === FlowNodeTypeEnum.userSelect && edge.source.kind === 'branch';
  if (sourceNode.nodeId === targetNode.nodeId && !returnsToMenu) {
    throw new WorkflowCommandError([
      {
        code: WorkflowDiagnosticCodeEnum.edgeSelfConnection,
        severity: 'error',
        nodeId: sourceNode.nodeId
      }
    ]);
  }
  if (!areWorkflowNodesInSameScope(sourceNode, targetNode)) {
    throw new WorkflowCommandError([
      { code: WorkflowDiagnosticCodeEnum.edgeCrossScope, severity: 'error', params: { edge } }
    ]);
  }
  const sourceIsTool = edge.source.kind === 'selectedTools';
  const targetIsTool = edge.target.kind === 'selectedTools';
  if (sourceIsTool !== targetIsTool) {
    throw new WorkflowCommandError([
      { code: WorkflowDiagnosticCodeEnum.toolEdgeInvalid, severity: 'error', params: { edge } }
    ]);
  }
  if (sourceIsTool) {
    if (
      sourceNode.flowNodeType !== FlowNodeTypeEnum.toolCall ||
      NODE_TYPES_WITHOUT_TOOL_TARGET.has(targetNode.flowNodeType)
    ) {
      throw new WorkflowCommandError([
        {
          code: WorkflowDiagnosticCodeEnum.toolEdgeNodeInvalid,
          severity: 'error',
          params: { edge }
        }
      ]);
    }
  } else if (edge.target.kind !== 'target') {
    throw new WorkflowCommandError([
      {
        code: WorkflowDiagnosticCodeEnum.edgeTargetKindInvalid,
        severity: 'error',
        params: { edge }
      }
    ]);
  }
  if (
    edge.target.kind === 'target' &&
    NODE_TYPES_WITHOUT_TARGET_PORT.has(targetNode.flowNodeType)
  ) {
    throw new WorkflowCommandError([
      {
        code: WorkflowDiagnosticCodeEnum.targetPortUnsupported,
        severity: 'error',
        nodeId: targetNode.nodeId
      }
    ]);
  }
  if (edge.source.kind === 'catch' && sourceNode.catchError !== true) {
    throw new WorkflowCommandError([
      {
        code: WorkflowDiagnosticCodeEnum.catchNotEnabled,
        severity: 'error',
        nodeId: sourceNode.nodeId
      }
    ]);
  }
  if (edge.source.kind === 'next' && NODE_TYPES_WITHOUT_NEXT_PORT.has(sourceNode.flowNodeType)) {
    throw new WorkflowCommandError([
      {
        code: WorkflowDiagnosticCodeEnum.nextPortUnsupported,
        severity: 'error',
        nodeId: sourceNode.nodeId
      }
    ]);
  }
  if (
    edge.source.kind === 'branch' &&
    !getExecutionBranchKeys(sourceNode).includes(edge.source.branchKey)
  ) {
    throw new WorkflowCommandError([
      {
        code: WorkflowDiagnosticCodeEnum.branchKeyNotFound,
        severity: 'error',
        nodeId: sourceNode.nodeId,
        params: { branchKey: edge.source.branchKey }
      }
    ]);
  }
  const compiled = compileExecutionEdge(edge, document);

  const incoming = graphEdges.filter((item) => item.target === targetNode.nodeId);
  if (
    sourceIsTool &&
    incoming.some((item) => item.targetHandle !== NodeOutputKeyEnum.selectedTools)
  ) {
    throw new WorkflowCommandError([
      {
        code: WorkflowDiagnosticCodeEnum.toolTargetHasNormalEdges,
        severity: 'error',
        nodeId: targetNode.nodeId
      }
    ]);
  }
  const otherOwner =
    sourceIsTool &&
    incoming.find(
      (item) =>
        item.targetHandle === NodeOutputKeyEnum.selectedTools && item.source !== sourceNode.nodeId
    );
  if (otherOwner) {
    throw new WorkflowCommandError([
      {
        code: WorkflowDiagnosticCodeEnum.toolTargetAlreadyAttached,
        severity: 'error',
        nodeId: targetNode.nodeId,
        params: { ownerNodeId: otherOwner.source }
      }
    ]);
  }
  if (
    !sourceIsTool &&
    incoming.some((item) => item.targetHandle === NodeOutputKeyEnum.selectedTools)
  ) {
    throw new WorkflowCommandError([
      {
        code: WorkflowDiagnosticCodeEnum.normalTargetHasToolEdges,
        severity: 'error',
        nodeId: targetNode.nodeId
      }
    ]);
  }
  if (
    !isToolWorkflowConnectionAllowed({
      source: sourceNode.nodeId,
      target: targetNode.nodeId,
      isToolConnection: sourceIsTool,
      edges: graphEdges,
      getNodeById
    })
  ) {
    throw new WorkflowCommandError([
      { code: WorkflowDiagnosticCodeEnum.edgeCrossScope, severity: 'error', params: { edge } }
    ]);
  }

  // 只禁止不经过条件出口的串行回环：条件分支、捕获错误后的成功/异常出口都受运行结果控制。
  // 从图中排除这些出口后，若 target 仍能走回 source，就存在绕过条件的串行环。
  // 候选边本身也是条件出口时允许回流；自连和跨工具边界仍由前面的规则独立限制。
  const visited = new Set<string>();
  const pending = isConditionalExecutionSource({ node: sourceNode, source: edge.source })
    ? []
    : [targetNode.nodeId];
  while (pending.length) {
    const nodeId = pending.pop()!;
    if (visited.has(nodeId)) continue;
    visited.add(nodeId);
    if (nodeId === sourceNode.nodeId) {
      throw new WorkflowCommandError([
        { code: WorkflowDiagnosticCodeEnum.edgeCreatesCycle, severity: 'error', params: { edge } }
      ]);
    }
    pending.push(...(executionTargets.get(nodeId) ?? []));
  }

  const targetTemplate = moduleTemplatesFlat.find(
    (item) => item.flowNodeType === targetNode.flowNodeType
  );
  const context = buildNodeTemplateContext({
    sourceNode,
    edges: graphEdges,
    handleId: sourceIsTool ? NodeOutputKeyEnum.selectedTools : compiled.sourceHandle,
    getNodeById: (nodeId) => (nodeId ? getNodeById(nodeId) : undefined)
  });
  if (targetTemplate && context) {
    const containerError = getNodeContainerCheckError({ node: targetTemplate, context });
    if (containerError || !isTemplateVisible(targetTemplate, context)) {
      throw new WorkflowCommandError([
        {
          code: containerError
            ? WorkflowDiagnosticCodeEnum.nodeNotAllowedInContainer
            : WorkflowDiagnosticCodeEnum.templateUnavailable,
          severity: 'error',
          nodeId: targetNode.nodeId,
          params: { reason: containerError ?? 'connection-context' }
        }
      ]);
    }
  }
  return compiled;
};

/** 单独检查已有边时读取当前文档，避免复用编辑前的拓扑。 */
export const assertExecutionEdge = (document: WorkflowDocument, edge: WorkflowExecutionEdge) => {
  const check = createExecutionEdgeValidator({
    edges: document.executionEdges,
    getNodeById: (nodeId) => document.nodes.find((node) => node.nodeId === nodeId),
    checkDuplicate: false
  });
  check(edge);
};

/** 命令写入前复用相同判定，只把拒绝结果转换为领域异常。 */
export const assertExecutionConnection = ({
  document,
  edge
}: {
  document: WorkflowDocument;
  edge: WorkflowExecutionEdge;
}) => {
  const result = checkExecutionConnection({
    connection: edge,
    edges: document.executionEdges,
    getNodeById: (nodeId) => document.nodes.find((node) => node.nodeId === nodeId)
  });
  if (!result.allowed) throw new WorkflowCommandError([result.reason]);
};
