import { NodeOutputKeyEnum } from '../../core/workflow/constants';
import {
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum,
  workflowBranchInputKeys
} from '../../core/workflow/node/constant';
import type { StoreEdgeItemType } from '../../core/workflow/type/edge';
import type { StoreNodeItemType } from '../../core/workflow/type/node';
import { i18nT } from '../i18n/utils';
import { UserConfigError } from '../error/utils';
import { getHandleId } from './reference';

/** 只有声明该分支配置的节点类型才会用输入值生成连接端口。 */
export const getWorkflowBranchInputKey = (nodeType: FlowNodeTypeEnum) =>
  workflowBranchInputKeys.get(nodeType);

/** 模板按 key 合并端口，运行时还按 ID 解析输出引用。合并前后都必须能唯一定位。 */
export const getDuplicateWorkflowPortKeys = (ports: readonly { key: string; id?: string }[]) => {
  const duplicates: string[] = [];
  const keys = new Set<string>();
  const ids = new Set<string>();
  for (const { key, id } of ports) {
    if (keys.has(key) || (id !== undefined && ids.has(id))) duplicates.push(key);
    keys.add(key);
    if (id !== undefined) ids.add(id);
  }
  return duplicates;
};

const legacySourceDirections = ['left', 'top', 'bottom'];
const legacyTargetDirections = ['right', 'top', 'bottom'];

/** 历史普通出口统一到右侧；分支和显式输出保留原名以匹配真实端口。 */
export const normalizeWorkflowSourceHandle = (
  handle: string,
  node: Pick<StoreNodeItemType, 'nodeId' | 'flowNodeType'> & {
    outputs: readonly Pick<StoreNodeItemType['outputs'][number], 'key' | 'type'>[];
  }
) => {
  const prefix = getHandleId({ nodeId: node.nodeId, type: 'source', key: '' });
  if (!handle.startsWith(prefix)) return handle;

  const key = handle.slice(prefix.length);
  if (
    !legacySourceDirections.includes(key) ||
    getWorkflowBranchInputKey(node.flowNodeType) !== undefined ||
    node.outputs.some(
      (output) => output.type === FlowNodeOutputTypeEnum.source && output.key === key
    )
  ) {
    return handle;
  }
  return getHandleId({ nodeId: node.nodeId, type: 'source', key: 'right' });
};

/** 历史普通入口统一到左侧，工具入口保持原值。 */
export const normalizeWorkflowTargetHandle = (handle: string, nodeId: string) => {
  const prefix = getHandleId({ nodeId, type: 'target', key: '' });
  return handle.startsWith(prefix) && legacyTargetDirections.includes(handle.slice(prefix.length))
    ? getHandleId({ nodeId, type: 'target', key: 'left' })
    : handle;
};

/** 清理已有版本中的悬挂边，供编辑和复制历史数据时使用。 */
export const filterWorkflowEdgesWithExistingNodes = ({
  nodes,
  edges
}: {
  nodes: readonly Pick<StoreNodeItemType, 'nodeId'>[];
  edges: readonly StoreEdgeItemType[];
}) => {
  const nodeIds = new Set(nodes.map(({ nodeId }) => nodeId));
  return edges.filter(({ source, target }) => nodeIds.has(source) && nodeIds.has(target));
};

/** 保证编辑器可建图，孤立节点和缺失父节点保留给业务诊断。 */
export const assertWorkflowDocumentStructure = ({
  nodes,
  edges
}: {
  nodes: readonly Pick<StoreNodeItemType, 'nodeId' | 'parentNodeId'>[];
  edges: readonly Pick<StoreEdgeItemType, 'source' | 'target'>[];
}): void => {
  // 内部诊断保留具体位置，面向用户只返回可翻译的结构提示。
  const invalidStructure = (reason: string) =>
    new UserConfigError(reason, i18nT('common:api_error.workflow_invalid_structure'));
  const parentByNodeId = new Map<string, string | undefined>();
  for (const { nodeId, parentNodeId } of nodes) {
    if (!nodeId.trim()) throw invalidStructure('Empty workflow node id');
    if (parentByNodeId.has(nodeId)) throw invalidStructure(`Duplicate workflow node id: ${nodeId}`);
    parentByNodeId.set(nodeId, parentNodeId);
  }

  // 父链独立于执行边，允许草稿保存尚未连通的流程。
  const checked = new Set<string>();
  for (const [nodeId, parentId] of parentByNodeId) {
    if (!parentId || checked.has(nodeId)) continue;

    const chain = new Set<string>();
    let currentId: string | undefined = nodeId;
    while (currentId && !checked.has(currentId)) {
      if (chain.has(currentId)) throw invalidStructure(`Circular workflow parent: ${currentId}`);
      chain.add(currentId);
      currentId = parentByNodeId.get(currentId);
    }
    chain.forEach((id) => checked.add(id));
  }

  for (const { source, target } of edges) {
    if (!parentByNodeId.has(source) || !parentByNodeId.has(target)) {
      throw invalidStructure(`Workflow edge references a missing node: ${source} -> ${target}`);
    }
  }
};

/** 草稿仅剔除失去端点的连线。节点身份和容器层级存在歧义时保留上次草稿。 */
export const getWorkflowDraftEdges = (draft: {
  nodes: readonly Pick<StoreNodeItemType, 'nodeId' | 'parentNodeId'>[];
  edges: readonly StoreEdgeItemType[];
}) => {
  const edges = filterWorkflowEdgesWithExistingNodes(draft);
  assertWorkflowDocumentStructure({ nodes: draft.nodes, edges });
  return edges;
};

type ConnectionEdge = {
  source?: string;
  target: string;
  targetHandle?: string | null;
};

/**
 * 检查加入候选连线后的工具流程边界，不修改已有图。
 * 普通边连通的节点属于同一流程，selectedTools 边进入独立的工具流程。
 * 工具流程可向未归属节点延伸，外部节点不能反向接入工具内部；不同工具流程不能互通。
 * 同时禁止混入主流程入口或回连任一调用祖先。
 */
export const isToolWorkflowConnectionAllowed = ({
  source,
  target,
  isToolConnection,
  edges,
  getNodeById
}: {
  source: string;
  target: string;
  isToolConnection: boolean;
  edges: ConnectionEdge[];
  getNodeById: (nodeId: string) => { flowNodeType: FlowNodeTypeEnum } | undefined;
}) => {
  const candidate: ConnectionEdge = {
    source,
    target,
    targetHandle: isToolConnection ? NodeOutputKeyEnum.selectedTools : undefined
  };
  const neighbors = new Map<string, string[]>();
  const normalTargets = new Map<string, string[]>();
  const toolTargets = new Map<string, string[]>();
  const toolRoots = new Set<string>();
  for (const edge of [...edges, candidate]) {
    if (edge.targetHandle === NodeOutputKeyEnum.selectedTools) {
      toolRoots.add(edge.target);
      if (edge.source) {
        toolTargets.set(edge.source, [...(toolTargets.get(edge.source) ?? []), edge.target]);
      }
    } else if (edge.source) {
      normalTargets.set(edge.source, [...(normalTargets.get(edge.source) ?? []), edge.target]);
      neighbors.set(edge.source, [...(neighbors.get(edge.source) ?? []), edge.target]);
      neighbors.set(edge.target, [...(neighbors.get(edge.target) ?? []), edge.source]);
    }
  }

  // 工具内部节点必须能从工具入口沿普通边正向到达，不能靠一条外部入边取得归属。
  if (!isToolConnection) {
    const toolNodeIds = new Set<string>();
    const pending = [...toolRoots];
    while (pending.length) {
      const nodeId = pending.pop()!;
      if (toolNodeIds.has(nodeId)) continue;
      toolNodeIds.add(nodeId);
      pending.push(...(normalTargets.get(nodeId) ?? []));
    }
    if (!toolNodeIds.has(source) && toolNodeIds.has(target)) return false;
  }

  // 用普通边的连通分量判断整段流程，避免通过尚未归属的中间节点绕过边界。
  const component = new Set<string>();
  const pending = [target];
  while (pending.length) {
    const nodeId = pending.pop()!;
    if (component.has(nodeId)) continue;
    component.add(nodeId);
    pending.push(...(neighbors.get(nodeId) ?? []));
  }
  const roots = [...component].filter((nodeId) => toolRoots.has(nodeId));
  if (roots.length === 0) return true;
  if (roots.length > 1) return false;
  if (
    [...component].some((nodeId) => {
      const type = getNodeById(nodeId)?.flowNodeType;
      return type === FlowNodeTypeEnum.workflowStart || type === FlowNodeTypeEnum.pluginInput;
    })
  ) {
    return false;
  }

  // 工具调用边只向子流程遍历；若能返回当前流程，就把调用者与其子流程接到了一层。
  const visited = new Set(component);
  pending.push(...[...component].flatMap((nodeId) => toolTargets.get(nodeId) ?? []));
  while (pending.length) {
    const nodeId = pending.pop()!;
    if (component.has(nodeId)) return false;
    if (visited.has(nodeId)) continue;
    visited.add(nodeId);
    pending.push(...(neighbors.get(nodeId) ?? []), ...(toolTargets.get(nodeId) ?? []));
  }
  return true;
};
