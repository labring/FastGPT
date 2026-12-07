import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { FlowNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import type {
  WorkflowChange,
  WorkflowGraphQueries,
  WorkflowNodeSnapshot,
  WorkflowRuntimePort
} from '@fastgpt/global/core/workflow/editor/types';
import { useWorkflow } from '@/web/core/workflow/editor/react/useWorkflow';
import { useWorkflowRuntime } from '@/web/core/workflow/editor/session/workflowSession';

/**
 * 读取最新文档快照的稳定入口：不订阅工作流数据 Context，也不订阅任何计数器，
 * 因此文档变化不会让调用方重渲染。供「打开时一次性计算」的场景（引用选择器）使用。
 */
export const useWorkflowSnapshotGetter = () => {
  const runtime = useWorkflowRuntime();

  return useCallback(
    () => (runtime && !runtime.isDisposed() ? runtime.getWorkflow() : undefined),
    [runtime]
  );
};

/**
 * Runtime 图查询对象：按已提交的图索引查容器子节点与连线，避免 app 侧重复维护节点和子节点索引。
 *
 * 非订阅读取：对象身份在 runtime 生命周期内不变，可直接当 memo 依赖；
 * 重算时机由调用方的语义快照或 `useWorkflow(selector)` 决定。
 */
export const useGraphQueries = (): WorkflowGraphQueries | undefined => {
  const runtime = useWorkflowRuntime();

  return useMemo(() => runtime?.getGraphQueries(), [runtime]);
};

/**
 * 稳定的「按 id 取文档节点」函数：getRefData / getEditorVariables 等纯函数只接受 getNodeById 入参，
 * 这里走 port 的 getNode 并收敛成恒定签名，避免每个调用点各写一遍兜底并让 memo 依赖失效。
 *
 * 非订阅读取，读到的永远是当前值；只读快照与纯函数入参只差 readonly 修饰，
 * 桥接统一在这里做一次，纯函数签名不动。
 */
/** 判断只读节点快照具备 FlowNodeItemType 所需的 nodeId 与 inputs/outputs 数组结构。 */
export const isFlowNodeSnapshot = (
  node: WorkflowNodeSnapshot | undefined
): node is WorkflowNodeSnapshot & FlowNodeItemType =>
  Boolean(
    node &&
    typeof node.nodeId === 'string' &&
    Array.isArray(node.inputs) &&
    Array.isArray(node.outputs)
  );

export const useDocumentGetNodeById = () => {
  const runtime = useWorkflowRuntime();

  return useCallback(
    (nodeId: string | null | undefined): FlowNodeItemType | undefined => {
      if (!nodeId || !runtime || runtime.isDisposed()) return undefined;
      const snapshot = runtime.getNode(nodeId);
      return isFlowNodeSnapshot(snapshot) ? snapshot : undefined;
    },
    [runtime]
  );
};

type UpstreamRevisionStore = {
  subscribe: (listener: () => void) => () => void;
  getRevision: () => number;
};

/**
 * 建一个「本节点来源闭包」的失效计数器。
 *
 * 为什么不用 `runtime.getWorkflow()` 的快照身份：它按 semanticVersion 换，单字段提交也 bump，
 * 于是任意一笔写入都会让所有语义派生列表重算 + 重渲染（N 节点 × M 字段 × O(V+E) 上游遍历）。
 * 这里改成吃 Runtime 已经算好的精确变更记录（`changedRecords`）：只有变更命中本节点、
 * 上游来源闭包或祖先容器链，以及 chatConfig / 结构变化时才 bump。
 *
 * 命中判定按派生列表真正读到的东西收：
 * - 本节点与祖先容器链（`ownNodes`）参与列表的是 canEdit 输入与容器 reference 输入，
 *   所以它们的**任何**变更都算命中；
 * - 其余上游节点只贡献 name / avatar / catchError / outputs，纯输入值写入（`updateField`
 *   与只改 inputs 的 `updateNode`）与列表无关，不算命中——这一条才是「打字不刷新下游」的关键；
 * - `affectedRecords` 整个不参与判定：它是「引用状态需要重算」的下游集合，节点记录本身没变，
 *   字段引用状态由 `useField` 那条通道自己投递。
 * - 结构或 chatConfig 变化保守地让所有节点失效：结构事务可能改变派生 output 语义，即使来源闭包 id 不变。
 *
 * 稳态成本：无关提交通知到达时只做 O(变更条数) 的集合查询；命中后更新闭包缓存，
 * 结构变化只在集合实际变化时触发重算。保守方向只会多算不会漏算。
 */
const createUpstreamRevisionStore = ({
  runtime,
  nodeId,
  includeChildren
}: {
  runtime: WorkflowRuntimePort | null;
  nodeId: string;
  includeChildren?: boolean;
}): UpstreamRevisionStore => {
  const listeners = new Set<() => void>();
  let revision = 0;
  /** 来源闭包（含本节点）；undefined 表示待重算。 */
  let sourceNodes: Set<string> | undefined;
  /** 本节点 + 祖先容器链：这些节点的输入值也参与派生，任何变更都算命中。 */
  let ownNodes: Set<string> | undefined;
  let unsubscribeRuntime: (() => void) | undefined;
  let unsubscribeIssues: (() => void) | undefined;

  const readNode = (id: string | null | undefined) =>
    id && runtime && !runtime.isDisposed() ? runtime.getNode(id) : undefined;

  const computeNodeSets = () => {
    const sources = new Set<string>([nodeId]);
    const own = new Set<string>([nodeId]);
    if (!runtime || runtime.isDisposed()) return { sources, own };
    const graph = runtime.getGraphQueries();
    graph.getSourceNodeIds({ nodeId, includeChildren }).forEach((id) => sources.add(id));
    // 祖先容器链单独收：容器的 reference 输入会往闭包里追加来源，但容器本身不一定在闭包内。
    const visited = new Set<string>([nodeId]);
    let parentId = readNode(nodeId)?.parentNodeId;
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      sources.add(parentId);
      own.add(parentId);
      parentId = readNode(parentId)?.parentNodeId;
    }
    return { sources, own };
  };

  const ensureNodeSets = () => {
    if (!sourceNodes || !ownNodes) {
      const sets = computeNodeSets();
      sourceNodes = sets.sources;
      ownNodes = sets.own;
    }
    return { sources: sourceNodes, own: ownNodes };
  };

  // 结构事件到达前先保留当前闭包，后续才能判断连线是否真的改变本节点的来源。
  ensureNodeSets();

  const onChange = (change: WorkflowChange) => {
    // 几何提交不进语义快照，派生列表与它无关。
    if (change.kind === 'geometry') return;
    const structureChanged = change.kind === 'replace' || change.affectedRecords.structure;
    let nextSets: { sources: Set<string>; own: Set<string> } | undefined;
    let hit = change.kind === 'replace' || change.changedRecords.chatConfig;
    if (structureChanged) {
      nextSets = computeNodeSets();
      hit = true;
    }
    if (!hit) {
      const { sources, own } = ensureNodeSets();
      const fieldIds = change.changedRecords.fieldIds;
      const changedIds = new Set([
        ...change.changedRecords.nodeIds,
        ...fieldIds.map((field) => field.nodeId)
      ]);
      hit = [...changedIds].some((id) => {
        if (own.has(id)) return true;
        if (!sources.has(id)) return false;
        // 上游节点：没有任何字段级记录说明是记录级变更（改名、换头像、改 catchError 等），
        // 有记录但全是 input 才是「与派生列表无关的纯输入值写入」。
        if (change.changedRecords.nodeMetadataIds.includes(id)) return true;
        const fields = fieldIds.filter((field) => field.nodeId === id);
        return fields.length === 0 || fields.some((field) => field.kind !== 'input');
      });
    }
    if (!hit) return;
    const updatedSets = nextSets ?? computeNodeSets();
    sourceNodes = updatedSets.sources;
    ownNodes = updatedSets.own;
    revision += 1;
    listeners.forEach((listener) => listener());
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      // runtime 订阅按 listener 数量引用计数：StrictMode 的双挂载不能让它 bump 两次。
      if (!unsubscribeRuntime && runtime && !runtime.isDisposed()) {
        unsubscribeRuntime = runtime.subscribe(onChange);
        unsubscribeIssues = runtime.subscribeIssues(({ nodeIds }) => {
          const { sources, own } = ensureNodeSets();
          if (!nodeIds.some((id) => sources.has(id) || own.has(id))) return;
          const updatedSets = computeNodeSets();
          sourceNodes = updatedSets.sources;
          ownNodes = updatedSets.own;
          revision += 1;
          listeners.forEach((subscriber) => subscriber());
        });
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          unsubscribeRuntime?.();
          unsubscribeRuntime = undefined;
          unsubscribeIssues?.();
          unsubscribeIssues = undefined;
        }
      };
    },
    getRevision: () => revision
  };
};

/**
 * 节点作用域的语义派生读取入口，`workflow` 只在本节点或上游来源闭包变化时才换身份。
 *
 * 适用面：`getEditorVariables` / `getReferenceList` 这类只读本节点 + 上游 name/outputs +
 * chatConfig 的常驻派生列表。读全量节点（例如按 flowNodeType 找流程开始节点）的场景不要用它，
 * 那些消费点的相关集合是整份文档，窄化没有意义。
 *
 * `includeChildren` 为容器节点把子工作流输出纳入来源闭包时传 true。
 */
export const useNodeWorkflowDocument = ({
  nodeId,
  includeChildren
}: {
  nodeId: string;
  includeChildren?: boolean;
}) => {
  const runtime = useWorkflowRuntime();
  const store = useMemo(
    () => createUpstreamRevisionStore({ runtime, nodeId, includeChildren }),
    [runtime, nodeId, includeChildren]
  );
  const revision = useSyncExternalStore(store.subscribe, store.getRevision, store.getRevision);

  const getWorkflow = useWorkflowSnapshotGetter();
  const getNodeById = useDocumentGetNodeById();
  const graph = useGraphQueries();
  // revision 是唯一的失效信号：无关字段提交不 bump，memo 直接命中缓存，
  // 派生列表既不重算也不带动子树重渲染。
  // eslint-disable-next-line react-hooks/exhaustive-deps -- revision 是刻意的 memo 失效信号，闭包内不直接读取
  const workflow = useMemo(() => getWorkflow(), [revision, getWorkflow]);

  return { workflow, getNodeById, graph };
};

/**
 * 当前节点是否被 Agent 当作工具引用：按结构快照里指向该节点的 selectedTools 入边判定。
 *
 * 判定走 Runtime 图查询（`isMountedTool` 读 byTarget 索引，O(入度)），selector 只返回 boolean，
 * 所以别处连线/断线不会让每个调用它的节点组件重渲染；字段编辑与几何提交本来就不通知结构通道。
 */
export const useIsToolNode = (nodeId: string) =>
  useWorkflow((_structure, graph) => graph.isMountedTool(nodeId));
