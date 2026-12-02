import { NodeInputKeyEnum, NodeOutputKeyEnum } from '../../../../core/workflow/constants';
import { stripCanvasSizeInputs } from '../../migration';
import {
  FlowNodeTypeEnum,
  LoopRunModeEnum,
  isNestedChildSystemNodeType,
  isNestedParentNodeType
} from '../../../../core/workflow/node/constant';
import {
  StoreEdgeItemTypeSchema,
  type StoreEdgeItemType
} from '../../../../core/workflow/type/edge';
import {
  StoreNodeItemTypeSchema,
  type NodeTemplateContext
} from '../../../../core/workflow/type/node';
import { AppChatConfigTypeSchema } from '../../../../core/app/type';
import {
  isToolWorkflowConnectionAllowed,
  normalizeWorkflowSourceHandle,
  normalizeWorkflowTargetHandle
} from '../../connection';
import { buildNodeTemplateContext, isConnectionTargetAllowed } from '../utils';
import {
  getHandleId,
  getWorkflowReferenceSourceNodes,
  isWorkflowEdgeSourceHandleValid,
  isWorkflowReferenceEdgeValid
} from '../../reference';
import {
  applyWorkflowStartInputAutoFill,
  getWorkflowStartAutoFillValue,
  isWorkflowStartAutoFilledValue
} from '../startAutoFill';
import type {
  PlacementRequest,
  RuntimeEdgeId,
  WorkflowCommand,
  WorkflowEdgeEndpoint,
  WorkflowGraphQueries,
  WorkflowHandleConnectionQuery,
  WorkflowNodeData,
  WorkflowRuntimeOptions
} from '../../../../core/workflow/editor/types';
import {
  addFieldIdentity,
  cloneValue,
  freezeValue,
  getError,
  getFieldIdentity,
  valuesEqual
} from './kernel';
import {
  deleteStagedNodeView,
  getStagedNodeView,
  mergeNodeView,
  replaceStagedNodeViews,
  setStagedNodeView
} from './nodeViewModule';
import { isMountedToolEdge, updateReferenceGraphNode } from './referenceModule';
import type {
  CanonicalResult,
  EdgeRecord,
  GraphIndex,
  IndexedNode,
  MutationMeta,
  RuntimeDocument,
  SemanticCommand,
  TransactionContext
} from './types';
import {
  applyGraphIndexChanges,
  applyPersistedDerivedFields,
  applyWorkflowStartChanges,
  buildDocument,
  buildGraphIndex,
  buildNodeIndex,
  collectDescendantNodeIds,
  collectNodeFieldChanges,
  collectWorkflowStartIds,
  commitNodeRecordUpdate,
  getPlacementError,
  hasForbidDelete,
  isUniqueRootNodeType,
  placementError,
  recordEdgeChange,
  recordNodeChange,
  restoreRuntimeNodeOutputValidity,
  reuseEqualItems,
  ROOT_PARENT_KEY,
  splitNode,
  validateNodeDeletion,
  validateNodePlacement
} from './documentRules';

/**
 * Document module：拥有 Node Data、edges、chatConfig、Runtime Edge ID、node/graph 索引，
 * 以及语义命令的校验与 reduce。无状态规则在 ./documentRules，本文件只保留有状态工厂。
 * 节点视图不在这里：Document 只持有语义记录，视图存储归 Node View module。
 */

/** 图查询的空结果：共用一份冻结数组，「没有入边/子节点」也不产生新身份。 */
const EMPTY_EDGE_ENDPOINTS = freezeValue([]) as readonly WorkflowEdgeEndpoint[];
const EMPTY_NODE_IDS = freezeValue([]) as readonly string[];

type StagedIndexes = {
  nodeIndex: Map<string, number>;
  childrenByParent: Map<string, string[]>;
};

/** Create the Workflow Document module；入参是入站边界已经组装好的初始文档与视图。 */
export const createDocumentModule = (
  initial: CanonicalResult,
  {
    getConnectionError,
    createLoopRunBreakNode
  }: Pick<WorkflowRuntimeOptions, 'getConnectionError' | 'createLoopRunBreakNode'>
) => {
  // region documentState Document state and graph index maintenance

  let document = initial.document;
  let nextEdgeId = initial.nextEdgeId;
  let nodeIndex: Map<string, IndexedNode> = buildNodeIndex(document.nodes);
  let graphIndex: GraphIndex = {
    bySource: new Map(),
    byTarget: new Map(),
    parentByChild: new Map(),
    childrenByParent: new Map(),
    edgeById: new Map()
  };
  let workflowStartIds = new Set<string>();
  const stagedIndexes = new WeakMap<MutationMeta, StagedIndexes>();
  // 缓存只与当前文档关联，删除节点或替换文档时不会保留历史文档。
  const sourceNodeIdsCache = new Map<string, readonly string[]>();

  const getDocument = () => document;
  const setDocument = (next: RuntimeDocument) => {
    if (document !== next) sourceNodeIdsCache.clear();
    document = next;
  };
  const getNodeIndex = () => nodeIndex;
  const getGraphIndex = () => graphIndex;
  const getNodeById = (nodeId: string) => nodeIndex.get(nodeId)?.record;

  /** 重建私有邻接索引。 */
  const rebuildGraphIndex = () => {
    graphIndex = buildGraphIndex(document.nodes, document.edges);
  };

  /** 普通命令只提交局部图变化；replace 与 undo/redo 才走全量重建。 */
  const updateGraphIndexIncrementally = (meta: MutationMeta) =>
    applyGraphIndexChanges(graphIndex, meta);

  const rebuildNodeIndex = () => {
    nodeIndex = buildNodeIndex(document.nodes);
  };

  /** 普通字段/节点更新只替换对应 Map entry；删除才需要重排数组索引。 */
  const updateNodeIndexIncrementally = (meta: MutationMeta) => {
    const hasDeletion = [...meta.nodeChanges.values()].some(
      ({ before, after }) => before && !after
    );
    if (hasDeletion) {
      rebuildNodeIndex();
      return;
    }
    meta.nodeChanges.forEach(({ after, afterIndex }, nodeId) => {
      if (!after) return;
      const index = afterIndex ?? nodeIndex.get(nodeId)?.index;
      if (index !== undefined) nodeIndex.set(nodeId, { record: after, index });
    });
  };

  const updateWorkflowStartIndex = (meta: MutationMeta) =>
    applyWorkflowStartChanges(workflowStartIds, meta);

  const rebuildWorkflowStartIds = () => {
    workflowStartIds = collectWorkflowStartIds(document.nodes);
  };

  // endregion

  // region documentQueries Document graph and placement queries

  const getWorkingNode = (nodeId: string, meta?: MutationMeta) => {
    const change = meta?.nodeChanges.get(nodeId);
    if (change) return change.after;
    return nodeIndex.get(nodeId)?.record;
  };

  const getStagedIndexes = (working: RuntimeDocument, meta: MutationMeta): StagedIndexes => {
    const cached = stagedIndexes.get(meta);
    if (cached) return cached;

    const indexes: StagedIndexes = {
      nodeIndex: new Map(),
      childrenByParent: new Map()
    };
    working.nodes.forEach(({ data }, index) => {
      indexes.nodeIndex.set(data.nodeId, index);
      const parentKey = data.parentNodeId ?? ROOT_PARENT_KEY;
      const children = indexes.childrenByParent.get(parentKey) ?? [];
      children.push(data.nodeId);
      indexes.childrenByParent.set(parentKey, children);
    });
    stagedIndexes.set(meta, indexes);
    return indexes;
  };

  const invalidateStagedIndexes = (meta: MutationMeta) => {
    stagedIndexes.delete(meta);
  };

  const getWorkingNodeIndex = ({
    working,
    nodeId,
    meta
  }: {
    working: RuntimeDocument;
    nodeId: string;
    meta?: MutationMeta;
  }) => {
    if (meta) return getStagedIndexes(working, meta).nodeIndex.get(nodeId) ?? -1;
    return working.nodes.findIndex(({ data }) => data.nodeId === nodeId);
  };

  const getFlowNodeById = ({
    working,
    nodeId,
    meta
  }: {
    working: RuntimeDocument;
    nodeId: string;
    meta?: MutationMeta;
  }) => {
    const indexedNode = getWorkingNode(nodeId, meta);
    if (indexedNode) return { ...indexedNode.data, id: indexedNode.data.nodeId };
    const data = working.nodes.find(({ data }) => data.nodeId === nodeId)?.data;
    return data ? { ...data, id: data.nodeId } : undefined;
  };

  /** 保留历史越界边供编辑器修复，只允许同域且出口仍有效的边参与引用和诊断。 */
  const isSourceEdgeValid = ({ data }: EdgeRecord) =>
    isWorkflowReferenceEdgeValid({
      source: getNodeById(data.source)?.data,
      target: getNodeById(data.target)?.data,
      sourceHandle: data.sourceHandle
    });

  /** 普通引用与异常引用从同一组有效入边计算可达性。 */
  function* getIncomingReferenceEdges(nodeId: string) {
    for (const edge of graphIndex.byTarget.get(nodeId) ?? []) {
      if (isSourceEdgeValid(edge)) yield edge.data;
    }
  }

  const isMountedTool = (nodeId: string) =>
    graphIndex.byTarget
      .get(nodeId)
      ?.some((edge) => isMountedToolEdge(edge.data) && isSourceEdgeValid(edge)) ?? false;

  /** staged 命令期间复用事务内父子索引，避免每次删除/挂载都扫描全部节点。 */
  const getWorkingDescendantNodeIds = ({
    working,
    rootIds,
    meta
  }: {
    working: RuntimeDocument;
    rootIds: ReadonlySet<string>;
    meta?: MutationMeta;
  }) => {
    const childrenByParent = meta
      ? getStagedIndexes(working, meta).childrenByParent
      : new Map<string, string[]>();
    if (!meta) {
      working.nodes.forEach(({ data }) => {
        const parentKey = data.parentNodeId ?? ROOT_PARENT_KEY;
        const children = childrenByParent.get(parentKey) ?? [];
        children.push(data.nodeId);
        childrenByParent.set(parentKey, children);
      });
    }
    return collectDescendantNodeIds(childrenByParent, rootIds);
  };

  // 图索引整体替换变化的桶。按桶复用快照身份，删除节点或替换文档时旧桶可随索引回收。
  const incomingEdgesCache = new WeakMap<EdgeRecord[], readonly WorkflowEdgeEndpoint[]>();
  const childNodeIdsCache = new WeakMap<string[], readonly string[]>();
  const hasToolEdgeCache = new WeakMap<EdgeRecord[], boolean>();

  const collectReferenceSources = ({
    nodeId,
    includeChildren,
    stopAtSourceId
  }: {
    nodeId: string;
    includeChildren?: boolean;
    stopAtSourceId?: string;
  }) =>
    getWorkflowReferenceSourceNodes({
      nodeId,
      includeChildren,
      stopAtSourceId,
      getNodeById: (id) => getNodeById(id)?.data,
      getChildNodeIds: (id) => graphIndex.childrenByParent.get(id) ?? [],
      getIncomingEdges: getIncomingReferenceEdges
    });

  /** 返回选择器等调用方所需的完整来源列表，并保持同一文档内的快照身份。 */
  const getSourceNodeIds: WorkflowGraphQueries['getSourceNodeIds'] = ({
    nodeId,
    includeChildren
  }) => {
    const cacheKey = `${nodeId}\0${includeChildren ? 'children' : 'sources'}`;
    const cached = sourceNodeIdsCache.get(cacheKey);
    if (cached) return cached;

    if (!nodeIndex.has(nodeId)) return EMPTY_NODE_IDS;
    const nodeIds = freezeValue(
      collectReferenceSources({ nodeId, includeChildren }).map(({ nodeId }) => nodeId)
    ) as readonly string[];
    sourceNodeIdsCache.set(cacheKey, nodeIds);
    return nodeIds;
  };

  /** 普通来源命中即返回。可能经由工具边被排除的来源需要扫描完整路径。 */
  const hasSourceNode = ({ nodeId, sourceNodeId }: { nodeId: string; sourceNodeId: string }) => {
    const outgoing = graphIndex.bySource.get(sourceNodeId);
    if (outgoing) {
      let hasToolEdge = hasToolEdgeCache.get(outgoing);
      if (hasToolEdge === undefined) {
        hasToolEdge = outgoing.some(
          ({ data }) => data.targetHandle === NodeOutputKeyEnum.selectedTools
        );
        hasToolEdgeCache.set(outgoing, hasToolEdge);
      }
      if (hasToolEdge) return getSourceNodeIds({ nodeId }).includes(sourceNodeId);
    }
    return collectReferenceSources({ nodeId, stopAtSourceId: sourceNodeId }).some(
      (source) => source.nodeId === sourceNodeId
    );
  };

  /**
   * 图查询面：只读已提交的 GraphIndex，不建第二份索引，也不做深拷贝。
   * 对象在 module 生命周期内只创建一次，port 透传出去的身份因此恒定；
   * 释放后索引已清空，查询返回空结果而不抛错（与 getPlacementContext 一样避免卸载竞态打崩渲染）。
   */
  const graphQueries = freezeValue({
    isMountedTool,
    isHandleConnected: ({ nodeId, handleId, direction }: WorkflowHandleConnectionQuery) => {
      const isSource = direction === 'source';
      const bucket = isSource ? graphIndex.bySource.get(nodeId) : graphIndex.byTarget.get(nodeId);
      const sourceNode = isSource ? nodeIndex.get(nodeId)?.record.data : undefined;
      return (bucket ?? []).some(({ data }) => {
        if (isSource) {
          return (
            data.sourceHandle === handleId ||
            (sourceNode !== undefined &&
              normalizeWorkflowSourceHandle(data.sourceHandle, sourceNode) === handleId)
          );
        }
        return (
          data.targetHandle === handleId ||
          normalizeWorkflowTargetHandle(data.targetHandle, nodeId) === handleId
        );
      });
    },
    getIncomingEdges: (nodeId: string) => {
      const bucket = graphIndex.byTarget.get(nodeId);
      if (!bucket?.length) return EMPTY_EDGE_ENDPOINTS;
      const cached = incomingEdgesCache.get(bucket);
      if (cached) return cached;
      // 只投影连线判定需要的端点字段：内部边记录与 Runtime Edge ID 不外泄。
      const endpoints = freezeValue(
        bucket.map(({ data }) => ({
          source: data.source,
          sourceHandle: data.sourceHandle,
          target: data.target,
          targetHandle: data.targetHandle
        }))
      ) as readonly WorkflowEdgeEndpoint[];
      incomingEdgesCache.set(bucket, endpoints);
      return endpoints;
    },
    /** parentId 传空串命中根级桶，因此根级子节点也能查。 */
    getChildNodeIds: (parentId: string) => {
      const bucket = graphIndex.childrenByParent.get(parentId);
      if (!bucket?.length) return EMPTY_NODE_IDS;
      const cached = childNodeIdsCache.get(bucket);
      if (cached) return cached;
      // 复制一份再冻结，让公开快照与内部索引分离。
      const nodeIds = freezeValue([...bucket]) as readonly string[];
      childNodeIdsCache.set(bucket, nodeIds);
      return nodeIds;
    },
    getSourceNodeIds
  }) as WorkflowGraphQueries;

  const getGraphQueries = () => graphQueries;

  /**
   * 从 working document 派生 placement context：侧边栏、handle 快捷添加、模板落点、拖入容器与连线校验共用。
   *
   * 作用域父容器决定 hasToolNode / hasLoopRunNode / takenUniqueTypes 的统计范围（Notes：按直接子节点算），
   * 默认取来源节点的父容器，placement 校验里显式传目标容器；作用域为 null 表示文档根。
   * 既无来源节点又不是侧边栏时返回 null，调用方把 null 当「允许」。
   */
  const derivePlacementContext = ({
    sourceNodeId,
    handleId,
    isSidebar = false,
    parentNodeId,
    working = document,
    meta
  }: {
    sourceNodeId?: string;
    handleId?: string | null;
    isSidebar?: boolean;
    /** undefined 表示按来源节点推导，null 表示文档根。 */
    parentNodeId?: string | null;
    working?: RuntimeDocument;
    meta?: MutationMeta;
  }): NodeTemplateContext | null => {
    const getNodeData = (nodeId?: string | null) =>
      nodeId ? getWorkingNode(nodeId, meta)?.data : undefined;

    const source = getNodeData(sourceNodeId);
    if (!source && !isSidebar) return null;

    const scopeParentId =
      parentNodeId !== undefined ? parentNodeId : (source?.parentNodeId ?? null);
    // 已提交状态直接读图索引；事务内复用 staged children map，避免每次 placement 校验扫描全部节点。
    const scopeNodeIds = !meta?.nodeChanges.size
      ? (graphIndex.childrenByParent.get(scopeParentId || ROOT_PARENT_KEY) ?? [])
      : (getStagedIndexes(working, meta).childrenByParent.get(scopeParentId || ROOT_PARENT_KEY) ??
        []);
    const scopeNodes: WorkflowNodeData[] = scopeNodeIds
      .map((nodeId) => getWorkingNode(nodeId, meta)?.data)
      .filter((data): data is WorkflowNodeData => !!data);
    const isScopeUniqueType = (flowNodeType: FlowNodeTypeEnum) =>
      scopeParentId === null
        ? isUniqueRootNodeType(flowNodeType)
        : isNestedChildSystemNodeType(flowNodeType);

    return buildNodeTemplateContext({
      sourceNode: source,
      handleId,
      isSidebar,
      getNodeById: getNodeData,
      targetParentType: scopeParentId ? (getNodeData(scopeParentId)?.flowNodeType ?? null) : null,
      hasToolNode: scopeNodes.some(
        ({ flowNodeType }) => flowNodeType === FlowNodeTypeEnum.toolCall
      ),
      hasLoopRunNode: scopeNodes.some(
        ({ flowNodeType }) => flowNodeType === FlowNodeTypeEnum.loopRun
      ),
      takenUniqueTypes: scopeNodes
        .map(({ flowNodeType }) => flowNodeType)
        .filter(isScopeUniqueType),
      getIncomingEdges: (nodeId) =>
        meta
          ? working.edges.filter(({ data }) => data.target === nodeId).map(({ data }) => data)
          : graphQueries.getIncomingEdges(nodeId)
    });
  };

  /** 公开端口：只读已提交 Document。 */
  const getPlacementContext = (request: PlacementRequest): NodeTemplateContext | null =>
    derivePlacementContext({
      sourceNodeId: request.node?.nodeId,
      handleId: request.node?.handleId,
      isSidebar: request.isSidebar
    });

  // endregion

  // region documentTransactions Document transaction mutation helpers

  /** placement 校验用的容器 context：作用域是目标容器，没有来源节点，按侧边栏口径产出。 */
  const getContainerPlacementContext = ({
    containerId,
    working,
    meta
  }: {
    containerId: string | undefined;
    working: RuntimeDocument;
    meta: MutationMeta;
  }) =>
    containerId
      ? derivePlacementContext({ isSidebar: true, parentNodeId: containerId, working, meta })
      : null;

  const getEdgeConnectionError = ({
    working,
    edge,
    ignoreEdgeId,
    meta
  }: {
    working: RuntimeDocument;
    edge: StoreEdgeItemType;
    ignoreEdgeId?: RuntimeEdgeId;
    meta?: MutationMeta;
  }) => {
    if (getConnectionError) {
      return getConnectionError({
        connection: edge,
        edges: working.edges.filter(({ id }) => id !== ignoreEdgeId).map(({ data }) => data),
        getNodeById: (nodeId) => getWorkingNode(nodeId, meta)?.data
      });
    }

    // 独立使用的 global Runtime 保留原兼容规则；app 统一注入 Core，避免反向依赖成环。
    const reject = () => getError('invalid_edge', 'Edge connection is not allowed');
    const source = getFlowNodeById({ working, nodeId: edge.source, meta });
    const target = getFlowNodeById({ working, nodeId: edge.target, meta });
    if (
      !source ||
      !target ||
      edge.source === edge.target ||
      !isWorkflowEdgeSourceHandleValid(source, edge.sourceHandle)
    ) {
      return reject();
    }
    if (
      working.edges.some(
        ({ id, data }) =>
          id !== ignoreEdgeId &&
          data.target === edge.target &&
          data.targetHandle === NodeOutputKeyEnum.selectedTools
      )
    ) {
      return reject();
    }
    const sourceHandle = normalizeWorkflowSourceHandle(edge.sourceHandle, source);
    if (
      working.edges.some(
        ({ id, data }) =>
          id !== ignoreEdgeId &&
          data.source === edge.source &&
          data.target === edge.target &&
          normalizeWorkflowSourceHandle(data.sourceHandle, source) === sourceHandle
      )
    ) {
      return reject();
    }
    if (
      !isToolWorkflowConnectionAllowed({
        source: edge.source,
        target: edge.target,
        isToolConnection: edge.targetHandle === NodeOutputKeyEnum.selectedTools,
        edges: working.edges.filter(({ id }) => id !== ignoreEdgeId).map(({ data }) => data),
        getNodeById: (nodeId) => getFlowNodeById({ working, nodeId, meta })
      })
    ) {
      return reject();
    }
    return isConnectionTargetAllowed({
      context: derivePlacementContext({
        sourceNodeId: edge.source,
        handleId: edge.sourceHandle,
        working,
        meta
      }),
      targetNode: target,
      sourceParentNodeId: source.parentNodeId
    })
      ? undefined
      : reject();
  };

  /** 将连线变化和流程开始输出编辑产生的引用补丁并入同一事务。 */
  const applyWorkflowStartAutoFill = (
    { working, meta, referenceGraph }: TransactionContext,
    commands: readonly WorkflowCommand[]
  ) => {
    if (meta.kind === 'replace') return;
    const outputEditNodeIds = new Set(
      commands.flatMap((command) =>
        command.type === 'replaceNode' ||
        (command.type === 'updateNode' && command.patch.outputs !== undefined)
          ? [command.nodeId]
          : []
      )
    );
    const addedEdges = meta.addedEdges.size > 0;
    const removedEdges = meta.removedEdges.size > 0;
    if (!addedEdges && !removedEdges && outputEditNodeIds.size === 0) return;

    const getWorkingTargets = (nodeId: string) => {
      const targets = (graphIndex.bySource.get(nodeId) ?? [])
        .filter((edge) => !meta.removedEdges.has(edge.id))
        .map((edge) => edge.data.target);
      meta.addedEdges.forEach((edge) => {
        if (edge.data.source === nodeId) targets.push(edge.data.target);
      });
      return targets;
    };
    const getCommittedTargets = (nodeId: string) =>
      (graphIndex.bySource.get(nodeId) ?? []).map((edge) => edge.data.target);
    const getReachableNodeIds = (startNodeId: string, getTargets: (nodeId: string) => string[]) => {
      const reachable = new Set<string>();
      const pending = [...getTargets(startNodeId)];
      let index = 0;
      while (index < pending.length) {
        const nodeId = pending[index++];
        if (!nodeId || reachable.has(nodeId)) continue;
        reachable.add(nodeId);
        pending.push(...getTargets(nodeId));
      }
      return reachable;
    };
    const updateInputs = (
      target: (typeof working.nodes)[number],
      inputs: typeof target.data.inputs
    ) => {
      if (valuesEqual(target.data.inputs, inputs)) return;

      const nextData = { ...target.data, inputs };
      const targetIndex = getWorkingNodeIndex({ working, nodeId: target.data.nodeId, meta });
      if (targetIndex < 0) return;
      working.nodes = working.nodes.slice();
      const nextRecord = { ...target, data: nextData };
      working.nodes[targetIndex] = nextRecord;
      updateReferenceGraphNode({
        graph: referenceGraph,
        before: target.data,
        after: nextData
      });
      recordNodeChange({
        meta,
        nodeId: target.data.nodeId,
        before: target,
        after: nextRecord,
        afterIndex: targetIndex
      });
      collectNodeFieldChanges({
        changedFieldIds: meta.changedFieldIds,
        before: target.data,
        after: nextData
      });
    };
    const startIds = new Set(workflowStartIds);
    meta.nodeChanges.forEach(({ before, after }, nodeId) => {
      if (before?.data.flowNodeType === FlowNodeTypeEnum.workflowStart) startIds.delete(nodeId);
      if (after?.data.flowNodeType === FlowNodeTypeEnum.workflowStart) startIds.add(nodeId);
    });

    startIds.forEach((startNodeId) => {
      // 其他节点的输出编辑与纯断线都不应重填用户保留的空引用。
      const shouldRefill = addedEdges || outputEditNodeIds.has(startNodeId);
      if (!shouldRefill && !removedEdges) return;

      const startNode = getWorkingNode(startNodeId, meta);
      if (!startNode) return;
      const previousStart = meta.nodeChanges.get(startNodeId)?.before;
      const previousOutputs =
        previousStart?.data.flowNodeType === FlowNodeTypeEnum.workflowStart
          ? previousStart.data.outputs
          : startNode.data.outputs;
      const currentReachable = getReachableNodeIds(startNodeId, getWorkingTargets);

      // 只有节点失去所有流程开始路径时才回滚，删除冗余分支不能清掉仍有效的引用。
      if (removedEdges) {
        const previousReachable = getReachableNodeIds(startNodeId, getCommittedTargets);
        previousReachable.forEach((nodeId) => {
          if (currentReachable.has(nodeId)) return;
          const target = getWorkingNode(nodeId, meta);
          if (!target) return;
          const hadUserFilesOutput = previousOutputs.some(
            (output) => output.id === NodeOutputKeyEnum.userFiles
          );
          const inputs = target.data.inputs.map((input) =>
            isWorkflowStartAutoFilledValue({
              inputKey: input.key,
              value: input.value,
              workflowStartNodeId: startNodeId,
              hasUserFilesOutput: hadUserFilesOutput
            })
              ? { ...input, value: undefined }
              : input
          );
          updateInputs(target, inputs);
        });
      }

      if (!shouldRefill) return;
      const hasUserFilesOutput = startNode.data.outputs.some(
        (output) => output.id === NodeOutputKeyEnum.userFiles
      );
      const hadUserFilesOutput = previousOutputs.some(
        (output) => output.id === NodeOutputKeyEnum.userFiles
      );
      const outputsChanged = !valuesEqual(previousOutputs, startNode.data.outputs);

      currentReachable.forEach((nodeId) => {
        const target = getWorkingNode(nodeId, meta);
        if (!target) return;

        let inputs = target.data.inputs;
        if (outputsChanged) {
          inputs = inputs.map((input) =>
            isWorkflowStartAutoFilledValue({
              inputKey: input.key,
              value: input.value,
              workflowStartNodeId: startNodeId,
              hasUserFilesOutput: hadUserFilesOutput
            })
              ? {
                  ...input,
                  value: getWorkflowStartAutoFillValue({
                    inputKey: input.key,
                    workflowStartNodeId: startNodeId,
                    hasUserFilesOutput
                  })
                }
              : input
          );
        }

        updateInputs(
          target,
          applyWorkflowStartInputAutoFill({
            inputs,
            workflowStartNodeId: startNodeId,
            workflowStartOutputs: startNode.data.outputs
          })
        );
      });
    });
  };

  /** 结构边变化会影响目标及其下游的可达性，按两版边集合取保守闭包。 */
  const addAffectedStructure = (meta: MutationMeta) => {
    if (!meta.structureChanged) return;
    const seedNodeIds = new Set<string>();
    meta.nodeChanges.forEach(({ before, after }, nodeId) => {
      if (!before || !after || before.data.parentNodeId !== after.data.parentNodeId) {
        if (after) seedNodeIds.add(nodeId);
        return;
      }
      if (
        !valuesEqual(before.data.outputs, after.data.outputs) ||
        before.data.flowNodeType !== after.data.flowNodeType
      ) {
        seedNodeIds.add(nodeId);
      }
    });
    meta.addedEdges.forEach((edge) => {
      seedNodeIds.add(edge.data.source);
      seedNodeIds.add(edge.data.target);
    });
    meta.removedEdges.forEach((edge) => {
      seedNodeIds.add(edge.data.source);
      seedNodeIds.add(edge.data.target);
    });

    const queue = [...seedNodeIds];
    const visited = new Set<string>();
    let queueIndex = 0;
    while (queueIndex < queue.length) {
      const nodeId = queue[queueIndex++];
      if (!nodeId || visited.has(nodeId)) continue;
      visited.add(nodeId);
      meta.affectedNodeIds.add(nodeId);
      nodeIndex
        .get(nodeId)
        ?.record.data.inputs.forEach((input) =>
          addFieldIdentity(
            meta.affectedFieldIds,
            getFieldIdentity({ nodeId, field: input, kind: 'input' })
          )
        );
      queue.push(...(graphIndex.bySource.get(nodeId) ?? []).map((edge) => edge.data.target));
    }
  };

  const allocateEdgeId = () => `edge-${nextEdgeId++}`;
  const getNextEdgeId = () => nextEdgeId;
  const setNextEdgeId = (value: number) => {
    nextEdgeId = value;
  };

  /** 在隔离 working document 上应用一个语义命令；异常只会丢弃本次 transaction。 */
  const reduceCommand = (
    { working, views, meta, referenceGraph }: TransactionContext,
    command: SemanticCommand
  ): void => {
    switch (command.type) {
      case 'addNode': {
        const parsedNode = restoreRuntimeNodeOutputValidity({
          node: StoreNodeItemTypeSchema.parse(command.node),
          rawNode: command.node
        });
        if (getWorkingNode(parsedNode.nodeId, meta)) {
          throw getError('duplicate_node', `Node already exists: ${parsedNode.nodeId}`);
        }
        const { record, view } = splitNode(parsedNode, hasForbidDelete(command.node));
        validateNodePlacement({
          working,
          node: record,
          context: getContainerPlacementContext({
            containerId: record.data.parentNodeId,
            working,
            meta
          })
        });
        // 事务已复制节点数组；批量添加直接追加到该副本，失败时随事务丢弃。
        working.nodes.push(record);
        invalidateStagedIndexes(meta);
        setStagedNodeView({ meta, views, nodeId: record.data.nodeId, view });
        updateReferenceGraphNode({ graph: referenceGraph, after: record.data });
        recordNodeChange({
          meta,
          nodeId: parsedNode.nodeId,
          after: record,
          afterIndex: working.nodes.length - 1
        });
        collectNodeFieldChanges({ changedFieldIds: meta.changedFieldIds, after: record.data });
        meta.structureChanged = true;
        return;
      }
      case 'replaceNode': {
        const parsedNode = StoreNodeItemTypeSchema.parse(command.node);
        const index = getWorkingNodeIndex({ working, nodeId: command.nodeId, meta });
        if (index < 0) throw getError('not_found', `Node not found: ${command.nodeId}`);
        if (parsedNode.nodeId !== command.nodeId) {
          throw getError('invalid_command', 'replaceNode cannot change nodeId');
        }
        if (parsedNode.parentNodeId !== working.nodes[index].data.parentNodeId) {
          throw getError('invalid_placement', 'Use attachToContainer to change node placement');
        }
        working.nodes = working.nodes.slice();
        const current = working.nodes[index];
        const runtimeNode = restoreRuntimeNodeOutputValidity({
          node: parsedNode,
          rawNode: command.node,
          fallbackNode: current.data
        });
        const { record: nextNode, view } = splitNode(
          runtimeNode,
          current.forbidDelete === true || hasForbidDelete(command.node)
        );
        validateNodePlacement({
          working,
          node: nextNode,
          excludeNodeId: command.nodeId,
          context: getContainerPlacementContext({
            containerId: nextNode.data.parentNodeId,
            working,
            meta
          })
        });
        working.nodes[index] = nextNode;
        setStagedNodeView({ meta, views, nodeId: command.nodeId, view });
        commitNodeRecordUpdate({
          meta,
          referenceGraph,
          nodeId: command.nodeId,
          index,
          before: current,
          after: nextNode
        });
        return;
      }
      case 'updateNode': {
        const index = getWorkingNodeIndex({ working, nodeId: command.nodeId, meta });
        if (index < 0) throw getError('not_found', `Node not found: ${command.nodeId}`);
        const current = working.nodes[index];
        const currentView = getStagedNodeView(views, command.nodeId);
        working.nodes = working.nodes.slice();
        // patch 里的 position/isFolded 会被当前视图覆盖：几何只能走 commitGeometry。
        const rawNode = {
          ...cloneValue(current.data),
          ...cloneValue(command.patch),
          ...(currentView.position ? { position: currentView.position } : {}),
          ...(currentView.isFolded !== undefined ? { isFolded: currentView.isFolded } : {})
        };
        const nextData = restoreRuntimeNodeOutputValidity({
          node: StoreNodeItemTypeSchema.parse(rawNode),
          rawNode,
          fallbackNode: current.data
        });
        if (nextData.nodeId !== command.nodeId)
          throw getError('invalid_command', 'updateNode cannot change nodeId');
        if (nextData.parentNodeId !== current.data.parentNodeId) {
          throw getError('invalid_placement', 'Use attachToContainer to change node placement');
        }
        const stableData = {
          ...nextData,
          inputs: reuseEqualItems(current.data.inputs, stripCanvasSizeInputs(nextData)),
          outputs: reuseEqualItems(current.data.outputs, nextData.outputs)
        };
        const { position, isFolded, inputs: _inputs, outputs: _outputs, ...data } = stableData;
        working.nodes[index] = {
          data: { ...data, inputs: stableData.inputs, outputs: stableData.outputs },
          ...(current.forbidDelete ? { forbidDelete: true } : {})
        };
        const nextRecord = working.nodes[index];
        const updateReject = getPlacementError({
          working,
          node: nextRecord,
          parentId: nextData.parentNodeId,
          context: getContainerPlacementContext({
            containerId: nextData.parentNodeId,
            working,
            meta
          })
        });
        if (updateReject) {
          throw placementError(updateReject);
        }
        setStagedNodeView({
          meta,
          views,
          nodeId: command.nodeId,
          view: mergeNodeView({ current: currentView, position, isFolded })
        });
        commitNodeRecordUpdate({
          meta,
          referenceGraph,
          nodeId: command.nodeId,
          index,
          before: current,
          after: nextRecord
        });
        return;
      }
      case 'updateField': {
        const index = getWorkingNodeIndex({ working, nodeId: command.nodeId, meta });
        if (index < 0) throw getError('not_found', `Node not found: ${command.nodeId}`);
        const current = working.nodes[index];
        const inputIndex =
          command.kind !== 'output'
            ? current.data.inputs.findIndex((item) => item.key === command.fieldKey)
            : -1;
        const outputIndex =
          command.kind !== 'input'
            ? current.data.outputs.findIndex((item) => item.id === command.fieldKey)
            : -1;
        if (inputIndex < 0 && outputIndex < 0)
          throw getError('not_found', `Field not found: ${command.nodeId}.${command.fieldKey}`);
        const data = { ...current.data };
        if (inputIndex >= 0) {
          data.inputs = current.data.inputs.map((item, itemIndex) =>
            itemIndex === inputIndex ? { ...item, value: cloneValue(command.value) } : item
          );
        } else {
          data.outputs = current.data.outputs.map((item, itemIndex) =>
            itemIndex === outputIndex ? { ...item, value: cloneValue(command.value) } : item
          );
        }
        working.nodes = working.nodes.slice();
        working.nodes[index] = { ...current, data };
        commitNodeRecordUpdate({
          meta,
          referenceGraph,
          nodeId: command.nodeId,
          index,
          before: current,
          after: working.nodes[index]
        });
        return;
      }
      case 'removeNodes': {
        const rootIds = new Set(command.nodeIds);
        const missing = command.nodeIds.find((nodeId) => !getWorkingNode(nodeId, meta));
        if (missing) throw getError('not_found', `Node not found: ${missing}`);
        const descendantIds = getWorkingDescendantNodeIds({ working, rootIds, meta });
        const deletedIds = new Set([...rootIds, ...descendantIds]);
        validateNodeDeletion({ nodes: working.nodes, deletedIds });

        working.nodes.forEach((node, index) => {
          if (!deletedIds.has(node.data.nodeId)) return;
          updateReferenceGraphNode({ graph: referenceGraph, before: node.data });
          recordNodeChange({
            meta,
            nodeId: node.data.nodeId,
            before: node,
            afterIndex: index
          });
          collectNodeFieldChanges({
            changedFieldIds: meta.changedFieldIds,
            before: node.data
          });
        });
        deletedIds.forEach((nodeId) => deleteStagedNodeView({ meta, views, nodeId }));
        working.nodes = working.nodes.filter((node) => !deletedIds.has(node.data.nodeId));
        invalidateStagedIndexes(meta);
        const removedEdges = working.edges.filter(
          (edge) => deletedIds.has(edge.data.source) || deletedIds.has(edge.data.target)
        );
        removedEdges.forEach((edge) => {
          recordEdgeChange({ meta, edge, kind: 'remove' });
        });
        working.edges = working.edges.filter(
          (edge) => !deletedIds.has(edge.data.source) && !deletedIds.has(edge.data.target)
        );
        meta.structureChanged = true;
        return;
      }
      case 'connectEdge': {
        const edge = StoreEdgeItemTypeSchema.parse(command.edge);
        if (command.replaceTargetEdges && edge.sourceHandle !== NodeOutputKeyEnum.selectedTools) {
          throw getError(
            'invalid_command',
            'Only selectedTools connections can replace target edges'
          );
        }
        if (!getWorkingNode(edge.source, meta) || !getWorkingNode(edge.target, meta)) {
          throw getError('invalid_edge', 'Cannot connect an edge to a missing node');
        }
        if (command.replaceTargetEdges) {
          const replacedEdges = working.edges.filter(
            (item) =>
              item.data.target === edge.target &&
              item.data.targetHandle !== NodeOutputKeyEnum.selectedTools
          );
          replacedEdges.forEach((item) => recordEdgeChange({ meta, edge: item, kind: 'remove' }));
          if (replacedEdges.length > 0) {
            const replacedIds = new Set(replacedEdges.map((item) => item.id));
            working.edges = working.edges.filter((item) => !replacedIds.has(item.id));
          }
        }
        const connectionError = getEdgeConnectionError({ working, edge, meta });
        if (connectionError) throw connectionError;
        const edgeRecord = { id: allocateEdgeId(), data: cloneValue(edge) };
        working.edges = [...working.edges, edgeRecord];
        recordEdgeChange({ meta, edge: edgeRecord, kind: 'add' });
        meta.structureChanged = true;
        return;
      }
      case 'disconnectEdge': {
        let index = command.edgeId
          ? working.edges.findIndex((item) => item.id === command.edgeId)
          : command.index;
        if (index === undefined && command.edge) {
          const edge = StoreEdgeItemTypeSchema.parse(command.edge);
          index = working.edges.findIndex((item) => valuesEqual(item.data, edge));
        }
        if (index === undefined || index < 0 || index >= working.edges.length) {
          throw getError('not_found', 'Edge not found');
        }
        const edge = working.edges[index];
        working.edges = working.edges.slice();
        working.edges.splice(index, 1);
        recordEdgeChange({ meta, edge, kind: 'remove' });
        meta.structureChanged = true;
        return;
      }
      case 'attachToContainer': {
        const nodeIndex = getWorkingNodeIndex({ working, nodeId: command.nodeId, meta });
        if (nodeIndex < 0) throw getError('not_found', `Node not found: ${command.nodeId}`);
        const container = getWorkingNode(command.containerId, meta);
        if (!container) throw getError('not_found', `Node not found: ${command.containerId}`);

        const node = working.nodes[nodeIndex];
        if (node.data.parentNodeId !== undefined) {
          throw getError('invalid_placement', 'Only a top-level node can be attached');
        }
        if (!isNestedParentNodeType(container.data.flowNodeType)) {
          throw getError('invalid_placement', 'Attach target must be a container');
        }
        if (
          command.nodeId === command.containerId ||
          getWorkingDescendantNodeIds({
            working,
            rootIds: new Set([command.nodeId]),
            meta
          }).has(command.containerId)
        ) {
          throw getError(
            'invalid_placement',
            'A node cannot be attached to itself or its descendant'
          );
        }
        const attachReject = getPlacementError({
          working,
          node,
          parentId: command.containerId,
          context: getContainerPlacementContext({ containerId: command.containerId, working, meta })
        });
        if (attachReject) {
          throw placementError(attachReject);
        }

        const previouslyAllowedEdges = new Map(
          working.edges
            .filter(({ data }) => data.source === command.nodeId || data.target === command.nodeId)
            .map((edge) => [
              edge.id,
              !getEdgeConnectionError({ working, edge: edge.data, ignoreEdgeId: edge.id, meta })
            ])
        );
        working.nodes = working.nodes.slice();
        const nextData = { ...node.data, parentNodeId: command.containerId };
        working.nodes[nodeIndex] = { ...node, data: nextData };
        invalidateStagedIndexes(meta);
        recordNodeChange({
          meta,
          nodeId: command.nodeId,
          before: node,
          after: working.nodes[nodeIndex],
          afterIndex: nodeIndex
        });
        meta.structureChanged = true;

        const removedEdges = working.edges.filter(({ id, data }) => {
          if (!previouslyAllowedEdges.get(id)) return false;
          return !!getEdgeConnectionError({ working, edge: data, ignoreEdgeId: id, meta });
        });
        if (removedEdges.length > 0) {
          removedEdges.forEach((edge) => {
            recordEdgeChange({ meta, edge, kind: 'remove' });
          });
          working.edges = working.edges.filter(
            ({ id }) => !removedEdges.some((edge) => edge.id === id)
          );
        }
        return;
      }
      case 'updateChatConfig': {
        working.chatConfig = AppChatConfigTypeSchema.parse(cloneValue(command.chatConfig));
        return;
      }
      case 'replaceDocument': {
        const rebuilt = buildDocument(command.document, nextEdgeId);
        working.nodes = rebuilt.document.nodes;
        invalidateStagedIndexes(meta);
        working.edges = rebuilt.document.edges;
        working.chatConfig = rebuilt.document.chatConfig;
        // 整文档替换自带一份快照；不能沿用替换前的，否则会把无关文档的历史元数据带进来。
        working.referenceSnapshots = rebuilt.document.referenceSnapshots;
        replaceStagedNodeViews({ meta, views, next: rebuilt.views });
        nextEdgeId = rebuilt.nextEdgeId;
        meta.kind = 'replace';
        meta.structureChanged = true;
        return;
      }
    }
  };

  /**
   * Persisted Derived Field 维护：容器子节点清单与容器数组输入的值类型由 Document 重算，
   * 作为普通字段参与变化记录与历史，渲染副作用不再写回文档。
   * 只在结构、chatConfig 或数组输入自身变化时执行，其余事务直接跳过，避免每次字段编辑全表扫描。
   */
  const applyDerivedFields = (ctx: TransactionContext) => {
    const { working, meta, referenceGraph } = ctx;
    if (createLoopRunBreakNode && meta.kind !== 'replace') {
      [...meta.nodeChanges.entries()].forEach(([nodeId, change]) => {
        const before = change.before;
        const after = change.after;
        if (
          !before ||
          !after ||
          before.data.flowNodeType !== FlowNodeTypeEnum.loopRun ||
          after.data.flowNodeType !== FlowNodeTypeEnum.loopRun
        ) {
          return;
        }
        const beforeMode = before.data.inputs.find(
          (input) => input.key === NodeInputKeyEnum.loopRunMode
        )?.value;
        const afterMode = after.data.inputs.find(
          (input) => input.key === NodeInputKeyEnum.loopRunMode
        )?.value;
        if (
          beforeMode === LoopRunModeEnum.conditional ||
          afterMode !== LoopRunModeEnum.conditional ||
          working.nodes.some(
            (node) =>
              node.data.parentNodeId === nodeId &&
              node.data.flowNodeType === FlowNodeTypeEnum.loopRunBreak
          )
        ) {
          return;
        }

        const startNode = working.nodes.find(
          (node) =>
            node.data.parentNodeId === nodeId &&
            node.data.flowNodeType === FlowNodeTypeEnum.loopRunStart
        );
        const startPosition = startNode
          ? ctx.views.get(startNode.data.nodeId)?.position
          : undefined;
        const position = startPosition
          ? { x: startPosition.x + 500, y: startPosition.y + 150 }
          : { x: 500, y: 400 };
        reduceCommand(ctx, {
          type: 'addNode',
          node: createLoopRunBreakNode({ parentNodeId: nodeId, position })
        });
      });
    }

    const outputChanged = [...meta.changedFieldIds.values()].some(
      (field) => field.kind === 'output'
    );
    const loopDerivedNodeIds = new Set([
      FlowNodeTypeEnum.loop,
      FlowNodeTypeEnum.parallelRun,
      FlowNodeTypeEnum.nestedStart,
      FlowNodeTypeEnum.nestedEnd,
      FlowNodeTypeEnum.loopRun,
      FlowNodeTypeEnum.loopRunStart
    ]);
    const loopDerivedNodeChanged = [...meta.changedNodeIds].some((nodeId) =>
      loopDerivedNodeIds.has(getWorkingNode(nodeId, meta)?.data.flowNodeType as FlowNodeTypeEnum)
    );
    if (
      meta.structureChanged ||
      meta.chatConfigChanged ||
      outputChanged ||
      loopDerivedNodeChanged
    ) {
      const derived = applyPersistedDerivedFields({
        nodes: working.nodes,
        chatConfig: working.chatConfig
      });
      working.nodes = derived.nodes;
      derived.changes.forEach(({ index, before, after }) => {
        updateReferenceGraphNode({ graph: referenceGraph, before: before.data, after: after.data });
        recordNodeChange({ meta, nodeId: after.data.nodeId, before, after, afterIndex: index });
        collectNodeFieldChanges({
          changedFieldIds: meta.changedFieldIds,
          before: before.data,
          after: after.data
        });
      });
      const removedOutputHandles = new Set(
        derived.changes.flatMap(({ after, removedOutputKeys }) =>
          removedOutputKeys.map((key) =>
            getHandleId({ nodeId: after.data.nodeId, type: 'source', key })
          )
        )
      );
      if (removedOutputHandles.size > 0) {
        const removedEdges = working.edges.filter(
          (edge) =>
            edge.data.sourceHandle !== undefined && removedOutputHandles.has(edge.data.sourceHandle)
        );
        removedEdges.forEach((edge) => recordEdgeChange({ meta, edge, kind: 'remove' }));
        if (removedEdges.length > 0) {
          const removedEdgeIds = new Set(removedEdges.map((edge) => edge.id));
          working.edges = working.edges.filter((edge) => !removedEdgeIds.has(edge.id));
          invalidateStagedIndexes(meta);
        }
      }
    }
  };

  // endregion

  // region documentLifecycle Document module cleanup and public assembly

  const clear = () => {
    nodeIndex.clear();
    graphIndex.bySource.clear();
    graphIndex.byTarget.clear();
    graphIndex.parentByChild.clear();
    graphIndex.childrenByParent.clear();
    graphIndex.edgeById.clear();
    sourceNodeIdsCache.clear();
    workflowStartIds.clear();
    document = { nodes: [], edges: [], chatConfig: {}, referenceSnapshots: [] };
  };

  rebuildGraphIndex();
  rebuildWorkflowStartIds();

  return {
    getDocument,
    setDocument,
    getNodeIndex,
    getGraphIndex,
    getGraphQueries,
    getNodeById,
    getWorkingNodeIndex,
    isMountedTool,
    isSourceEdgeValid,
    getIncomingReferenceEdges,
    getSourceNodeIds,
    hasSourceNode,
    rebuildNodeIndex,
    rebuildGraphIndex,
    updateNodeIndexIncrementally,
    updateGraphIndexIncrementally,
    updateWorkflowStartIndex,
    rebuildWorkflowStartIds,
    getNextEdgeId,
    setNextEdgeId,
    getPlacementContext,
    reduceCommand,
    applyWorkflowStartAutoFill,
    applyDerivedFields,
    addAffectedStructure,
    clear
  };

  // endregion
};
