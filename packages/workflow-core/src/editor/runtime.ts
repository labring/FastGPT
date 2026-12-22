import { migrateStoreWorkflow } from '@fastgpt/global/common/workflow/editor/protocol';
import type { z } from 'zod';
import type { CanonicalWorkflowDataSchema } from '@fastgpt/global/core/workflow/migration/schema';
import type {
  WorkflowChange,
  WorkflowAffectedRecords,
  WorkflowChangedRecords,
  WorkflowCommand,
  WorkflowCommandError,
  WorkflowDispatchResult,
  WorkflowIssueScope,
  WorkflowIssueUpdate,
  WorkflowRuntimePort,
  WorkflowRuntimeOptions,
  WorkflowSavepoint
} from '@fastgpt/global/core/workflow/editor/types';
import { VARIABLE_NODE_ID } from '@fastgpt/global/core/workflow/constants';
import {
  addFieldIdentity,
  cloneValue,
  freezeValue,
  getError,
  isObject,
  valuesEqual
} from '@fastgpt/global/common/workflow/editor/runtime/kernel';
import { createDocumentModule } from '@fastgpt/global/common/workflow/editor/runtime/documentModule';
import {
  applyWorkflowNodeOutputValidity,
  prepareEditorDocument,
  commitNodeRecordUpdate,
  documentContentsEqual,
  documentToCanonical,
  resolveStructureChanged,
  restoreRuntimeNodeOutputValidity
} from '@fastgpt/global/common/workflow/editor/runtime/documentRules';
import { buildWorkflowLLMModelMap } from '@fastgpt/global/common/workflow/editor/utils';
import { createNodeViewModule } from '@fastgpt/global/common/workflow/editor/runtime/nodeViewModule';
import { createReferenceModule } from '@fastgpt/global/common/workflow/editor/runtime/referenceModule';
import { createIssueModule } from './issueModule';
import { createSnapshotModule } from '@fastgpt/global/common/workflow/editor/runtime/snapshotModule';
import { createSubscriptionModule } from '@fastgpt/global/common/workflow/editor/runtime/subscriptionModule';
import {
  createHistoryModule,
  createGeometryHistoryEntry,
  createHistoryEntry,
  collectViewChanges
} from '@fastgpt/global/common/workflow/editor/runtime/historyModule';
import type {
  GeometryCommand,
  MutationMeta,
  NodeRecord,
  RuntimeDocument,
  TransactionContext
} from '@fastgpt/global/common/workflow/editor/runtime/types';

/**
 * Runtime Core：只负责事务编排、revision/transaction 身份、原子提交、单次派生、
 * WorkflowChange 组装、订阅发布、释放，以及手写 public Port 装配。
 * 领域规则全部在 Document / NodeView / Reference / Issue / History module 内。
 */

// region runtimeSetup Runtime command guards and module setup

/** 没有 issue 变化时复用的空通知载荷。 */
const EMPTY_ISSUE_UPDATE = freezeValue({ nodeIds: [] }) as WorkflowIssueUpdate;

const createMutationMeta = (kind: MutationMeta['kind'] = 'semantic'): MutationMeta => ({
  kind,
  changedNodeIds: new Set(),
  changedNodeMetadataIds: new Set(),
  changedFieldIds: new Map(),
  changedEdgeIds: new Set(),
  affectedNodeIds: new Set(),
  affectedFieldIds: new Map(),
  structureChanged: false,
  candidateSourcesChanged: new Set(),
  chatConfigChanged: false,
  chatConfigVariablesChanged: false,
  nodeChanges: new Map(),
  nodeViewChanges: new Map(),
  addedEdges: new Map(),
  removedEdges: new Map()
});

const isWorkflowCommandErrorCode = (value: unknown): value is WorkflowCommandError['code'] =>
  value === 'disposed' ||
  value === 'invalid_command' ||
  value === 'not_found' ||
  value === 'duplicate_node' ||
  value === 'invalid_edge' ||
  value === 'invalid_placement';

const isWorkflowCommandError = (value: unknown): value is WorkflowCommandError =>
  isObject(value) && isWorkflowCommandErrorCode(value.code) && typeof value.message === 'string';

const workflowCommandTypes = new Set<string>([
  'addNode',
  'replaceNode',
  'updateNode',
  'updateField',
  'removeNodes',
  'connectEdge',
  'disconnectEdge',
  'attachToContainer',
  'updateChatConfig',
  'commitGeometry',
  'replaceDocument'
]);

/** 运行时守卫闭合 command 边界，避免 JS 调用方让未知命令静默成功。 */
const isWorkflowCommand = (value: unknown): value is WorkflowCommand =>
  isObject(value) && typeof value.type === 'string' && workflowCommandTypes.has(value.type);

// endregion

/** 从已经迁移的工作流创建编辑器。 */
export const createWorkflowEditor = (
  strictCanonicalData: z.input<typeof CanonicalWorkflowDataSchema>,
  options: WorkflowRuntimeOptions = {}
): WorkflowRuntimePort => {
  const getRuntimeEnvironment = () => {
    try {
      return options.getEnvironment?.();
    } catch {
      // 环境目录是外围派生数据；目录读取失败时保留模板 invalid 默认值。
      return undefined;
    }
  };
  const getRuntimeLLMModelMap = () =>
    (() => {
      try {
        return buildWorkflowLLMModelMap(getRuntimeEnvironment()?.models);
      } catch {
        // 环境目录只影响 Runtime invalid 派生；异常时沿用默认输出状态。
        return undefined;
      }
    })();
  let validityModelSnapshot: ReturnType<typeof buildWorkflowLLMModelMap>;
  let validatedOutputRecords = new WeakSet<NodeRecord>();
  /** 模型目录变化时重算所有输出。执行失败会保留原记录，显式刷新仍报告错误。 */
  const applyRuntimeOutputValidity = (nodes: NodeRecord[], refresh = false) => {
    try {
      const llmModelMap = getRuntimeLLMModelMap();
      const modelMapChanged =
        llmModelMap !== undefined && !valuesEqual(validityModelSnapshot, llmModelMap);
      // 目录配置可能原地更新，缓存比较使用独立于环境对象的快照。
      if (modelMapChanged) validityModelSnapshot = cloneValue(llmModelMap);
      if (modelMapChanged || refresh) validatedOutputRecords = new WeakSet();
      return applyWorkflowNodeOutputValidity({
        nodes,
        llmModelMap,
        validatedRecords: validatedOutputRecords
      });
    } catch (error) {
      if (refresh) throw error;
      return { nodes, changes: [] };
    }
  };

  // 入站边界只组装一次：语义记录归 Document，位置与折叠归 Node View。
  const initial = prepareEditorDocument(strictCanonicalData);
  initial.document.nodes = applyRuntimeOutputValidity(initial.document.nodes).nodes;
  // 固定依赖顺序：Document -> NodeView -> Reference -> Issue -> History。
  const document = createDocumentModule(initial, {
    getConnectionError: options.getConnectionError,
    createLoopRunBreakNode: options.createLoopRunBreakNode
  });
  const nodeView = createNodeViewModule({ document, views: initial.views });
  const reference = createReferenceModule(document);
  const issue = createIssueModule({
    document,
    getEnvironment: getRuntimeEnvironment
  });
  const history = createHistoryModule();

  let disposed = false;
  /** 通知版本：单调递增，供快照缓存与订阅使用，不参与保存状态判定。 */
  let workflowVersion = 0;
  let semanticVersion = 0;
  let transactionId = 0;
  /** 当前已提交内容的 Content Revision；undo/redo 会恢复成 history 记录里的值。 */
  let contentRevision = 0;
  /** Content Revision 分配器；只增不减，保证一个内容状态只对应一个版本号（ADR 0002）。 */
  let contentRevisionCounter = 0;
  /** 已确认保存的内容版本；与当前内容版本不同即为脏。 */
  let savedRevision = 0;

  const ensureActive = () => {
    if (disposed) throw new Error('Workflow editor has been disposed');
  };
  const snapshots = createSnapshotModule({
    document,
    reference,
    issue,
    ensureActive,
    getSemanticVersion: () => semanticVersion,
    getNodeView: (nodeId) => nodeView.getNodeViewSnapshot(nodeId),
    dispatch: (command) => dispatch(command)
  });
  const subscriptions = createSubscriptionModule();

  /** 事务失败恢复所有已提交模块；索引从恢复后的 Document 重建，避免保留 staged 桶。 */
  const captureTransactionState = () => ({
    document: document.getDocument(),
    nextEdgeId: document.getNextEdgeId(),
    views: new Map(nodeView.getViews()),
    referenceGraph: reference.getGraph(),
    issue: issue.getState(),
    workflowVersion,
    semanticVersion,
    contentRevision,
    contentRevisionCounter,
    snapshot: snapshots.getState()
  });

  const restoreTransactionState = (state: ReturnType<typeof captureTransactionState>) => {
    document.setDocument(state.document);
    document.setNextEdgeId(state.nextEdgeId);
    document.rebuildNodeIndex();
    document.rebuildGraphIndex();
    document.rebuildWorkflowStartIds();
    nodeView.restoreViews(state.views);
    reference.restoreGraph(state.referenceGraph);
    issue.restoreState(state.issue);
    workflowVersion = state.workflowVersion;
    semanticVersion = state.semanticVersion;
    contentRevision = state.contentRevision;
    contentRevisionCounter = state.contentRevisionCounter;
    snapshots.restoreState(state.snapshot);
  };

  /** 环境目录变化只更新 Runtime 输出与相关只读缓存，不生成内容历史或 dirty。 */
  const refreshRuntimeOutputValidity = (): string[] => {
    const current = document.getDocument();
    const validity = applyRuntimeOutputValidity(current.nodes, true);
    if (validity.changes.length === 0) return [];

    document.setDocument({ ...current, nodes: validity.nodes });
    document.rebuildNodeIndex();
    reference.clearFieldStatusCache();
    snapshots.clearReferenceOptions();
    snapshots.clearFieldSnapshots();
    snapshots.clearWorkflowIssues();
    workflowVersion++;
    semanticVersion++;
    pruneSnapshotCaches();
    return validity.changes.map(({ after }) => after.data.nodeId);
  };

  // endregion

  // region runtimeSnapshots Runtime snapshots and publication

  /** 将内部 mutation meta 转为冻结的精确变更事件。 */
  const makeChange = (meta: MutationMeta, origin: 'command' | 'undo' | 'redo'): WorkflowChange => {
    const base = {
      origin,
      version: workflowVersion,
      transactionId: ++transactionId
    };
    const changedRecords: WorkflowChangedRecords = {
      nodeIds: [...meta.changedNodeIds],
      nodeMetadataIds: [...meta.changedNodeMetadataIds],
      nodeViewIds: [...meta.nodeViewChanges.keys()],
      fieldIds: [...meta.changedFieldIds.values()],
      edgeIds: [...meta.changedEdgeIds],
      chatConfig: meta.chatConfigChanged,
      chatConfigVariablesChanged: meta.chatConfigVariablesChanged
    };
    const affectedRecords: WorkflowAffectedRecords = {
      nodeIds: [...meta.affectedNodeIds],
      fieldIds: [...meta.affectedFieldIds.values()],
      structure: meta.structureChanged,
      referenceOptions: meta.candidateSourcesChanged.size > 0
    };
    return freezeValue({
      ...base,
      kind: meta.kind,
      changedRecords,
      affectedRecords
    }) as WorkflowChange;
  };

  /** 使引用选项失效后发布事务；订阅模块隔离各 listener 的异常。 */
  const publish = (change: WorkflowChange) => {
    if (change.kind !== 'geometry') snapshots.clearReferenceOptions();
    subscriptions.publish(change);
  };

  const pruneSnapshotCaches = () => {
    snapshots.prune();
    nodeView.pruneSnapshotCache();
  };

  // endregion

  // region runtimeCommands Runtime command and history pipeline

  /** 扁平命令路由：geometry 交给 NodeView，其余交给 Document。 */
  const applyCommand = (ctx: TransactionContext, command: WorkflowCommand) => {
    if (command.type === 'commitGeometry') nodeView.reduceGeometryCommand(ctx, command);
    else document.reduceCommand(ctx, command);
  };

  /** 纯 geometry 事务只改 Node View、history 和事件，完全不触碰 Document 与语义派生状态。 */
  const dispatchGeometry = (commands: readonly GeometryCommand[]): WorkflowDispatchResult => {
    const meta = createMutationMeta('geometry');
    const staged = nodeView.stageGeometryBatch(commands, meta);
    if (!staged.ok) return { ok: false, error: staged.error };
    if (!staged.views) return { ok: true };

    const beforeContentRevision = contentRevision;
    nodeView.commitViews(staged.views);
    workflowVersion++;
    contentRevision = ++contentRevisionCounter;

    const change = makeChange(meta, 'command');
    history.push(
      createGeometryHistoryEntry({
        viewChanges: collectViewChanges(meta),
        beforeContentRevision,
        afterContentRevision: contentRevision,
        change
      })
    );
    publish(change);
    return { ok: true, change };
  };

  /** 执行单命令或原子命令数组；失败时 working 副本直接丢弃。 */
  const dispatch = (
    commands: WorkflowCommand | readonly WorkflowCommand[]
  ): WorkflowDispatchResult => {
    if (disposed)
      return { ok: false, error: getError('disposed', 'Workflow editor has been disposed') };
    const list = Array.isArray(commands) ? [...commands] : [commands];
    if (list.length === 0) return { ok: true };
    if (list.some((command) => !isWorkflowCommand(command))) {
      return { ok: false, error: getError('invalid_command', 'Unknown workflow command') };
    }
    if (list.some((command) => command.type === 'replaceDocument') && list.length !== 1) {
      return {
        ok: false,
        error: getError(
          'invalid_command',
          'replaceDocument must be the only command in a transaction'
        )
      };
    }
    if (list.every((command) => command.type === 'commitGeometry')) {
      return dispatchGeometry(list as readonly GeometryCommand[]);
    }
    const transactionState = captureTransactionState();
    const before = transactionState.document;
    const beforeNextEdgeId = transactionState.nextEdgeId;
    const beforeReferenceGraph = transactionState.referenceGraph;
    const workingReferenceGraph = reference.forkGraph();
    const working: RuntimeDocument = {
      nodes: before.nodes.slice(),
      edges: before.edges.slice(),
      chatConfig: before.chatConfig,
      // 快照默认原样继承；本轮真有来源消失时由 reference.captureSnapshots 整体替换。
      referenceSnapshots: before.referenceSnapshots
    };
    const views = new Map(nodeView.getViews());
    const meta = createMutationMeta();
    const ctx: TransactionContext = { working, views, meta, referenceGraph: workingReferenceGraph };
    try {
      list.forEach((command) => applyCommand(ctx, command));
      document.applyWorkflowStartAutoFill(ctx, list);

      // 比较事务前后的净变化，避免同批后续命令覆盖前序配置和变量的变更标记。
      if (before.chatConfig !== working.chatConfig) {
        meta.chatConfigChanged = !valuesEqual(before.chatConfig, working.chatConfig);
        meta.chatConfigVariablesChanged =
          meta.chatConfigChanged &&
          !valuesEqual(before.chatConfig.variables, working.chatConfig.variables);
      }
    } catch (error) {
      document.setNextEdgeId(beforeNextEdgeId);
      const commandError = isWorkflowCommandError(error)
        ? error
        : getError('invalid_command', error instanceof Error ? error.message : String(error));
      return { ok: false, error: commandError };
    }

    const hasPotentialChanges =
      meta.kind === 'replace' ||
      meta.changedNodeIds.size > 0 ||
      meta.nodeViewChanges.size > 0 ||
      meta.changedEdgeIds.size > 0 ||
      meta.chatConfigChanged;
    if (!hasPotentialChanges) {
      document.setNextEdgeId(beforeNextEdgeId);
      return { ok: true };
    }

    meta.structureChanged = meta.kind === 'replace' || resolveStructureChanged(meta);
    let beforeContentRevision = contentRevision;
    let issueNodeIds: Set<string> | undefined;
    let runtimeValidityNodeIds: string[] = [];
    try {
      document.applyDerivedFields(ctx);
      // Loop 派生也可能新增/移除 handle 与边；结构失效标志必须反映完整事务结果。
      meta.structureChanged = meta.kind === 'replace' || resolveStructureChanged(meta);

      // 持久化内容相同则无需派生 Runtime 输出，也不分配 revision 或写入历史。
      if (
        documentContentsEqual({
          before,
          after: working,
          beforeViews: transactionState.views,
          afterViews: views
        })
      ) {
        document.setNextEdgeId(beforeNextEdgeId);
        return { ok: true };
      }

      const validity = applyRuntimeOutputValidity(working.nodes);
      working.nodes = validity.nodes;
      runtimeValidityNodeIds = validity.changes.map(({ after }) => after.data.nodeId);
      runtimeValidityNodeIds.forEach((nodeId) => meta.candidateSourcesChanged.add(nodeId));
      if (meta.kind !== 'replace') {
        validity.changes.forEach(({ index, before, after }) =>
          commitNodeRecordUpdate({
            meta,
            referenceGraph: workingReferenceGraph,
            nodeId: after.data.nodeId,
            index,
            before,
            after
          })
        );
      }

      beforeContentRevision = contentRevision;
      if (meta.kind !== 'replace') {
        issueNodeIds = issue.collectTransactionNodeIds(meta);
      }
      document.setDocument(working);
      nodeView.commitViews(views);
      workflowVersion++;
      contentRevision = ++contentRevisionCounter;
      if (meta.kind !== 'geometry') semanticVersion++;
      if (meta.kind === 'replace') {
        document.rebuildNodeIndex();
        document.rebuildGraphIndex();
        document.rebuildWorkflowStartIds();
        reference.rebuildGraph();
        reference.pruneFieldStatusCache();
        snapshots.clearFieldSnapshots();
      } else {
        document.updateNodeIndexIncrementally(meta);
        document.updateGraphIndexIncrementally(meta);
        document.updateWorkflowStartIndex(meta);
        const cacheOnlyFieldIds = reference.commitTransaction({
          meta,
          stagedGraph: workingReferenceGraph,
          beforeGraph: beforeReferenceGraph
        });
        // working 已经通过 setDocument 成为当前文档，这里补齐它的快照字段。
        // 必须早于下面的 Issue 重算，历史展示字段才能进 Issue View 与字段状态。
        working.referenceSnapshots = reference.captureSnapshots({
          previous: before,
          beforeGraph: beforeReferenceGraph,
          afterGraph: workingReferenceGraph,
          meta
        });
        document.addAffectedStructure(meta);
        if (issueNodeIds && runtimeValidityNodeIds.length > 0) {
          runtimeValidityNodeIds.forEach((nodeId) => issueNodeIds!.add(nodeId));
          reference.getConsumerNodeIds(runtimeValidityNodeIds).forEach((nodeId) => {
            issueNodeIds!.add(nodeId);
          });
        }
        const outputInvalidationFields = reference.getOutputInvalidationFields(
          meta.candidateSourcesChanged
        );
        outputInvalidationFields.forEach((field) => {
          meta.affectedNodeIds.add(field.nodeId);
          addFieldIdentity(meta.affectedFieldIds, field);
        });
        const structureInvalidationFields = reference.getStructureInvalidationFields(meta);
        structureInvalidationFields.forEach((field) => {
          meta.affectedNodeIds.add(field.nodeId);
          addFieldIdentity(meta.affectedFieldIds, field);
        });
        snapshots.invalidateFieldCaches([
          ...meta.changedFieldIds.values(),
          ...cacheOnlyFieldIds.values(),
          ...structureInvalidationFields,
          ...outputInvalidationFields
        ]);
        if (meta.candidateSourcesChanged.size > 0) snapshots.clearReferenceOptions();
      }
    } catch (error) {
      restoreTransactionState(transactionState);
      const commandError = isWorkflowCommandError(error)
        ? error
        : getError('invalid_command', error instanceof Error ? error.message : String(error));
      return { ok: false, error: commandError };
    }

    // Issue/environment 派生属于外围读模型；失败时保留上一份 Issue state，语义提交继续完成。
    try {
      if (meta.kind === 'replace') issue.rebuildIssues();
      else issue.rebuildForTransaction({ meta, candidateNodeIds: issueNodeIds! });
    } catch {
      issue.restoreState(transactionState.issue);
    }
    snapshots.clearWorkflowIssues();
    const change = makeChange(meta, 'command');
    history.push(
      createHistoryEntry({
        before,
        after: document.getDocument(),
        viewChanges: collectViewChanges(meta),
        beforeContentRevision,
        afterContentRevision: contentRevision,
        change
      }),
      list.length === 1 && list[0].type === 'replaceDocument' && list[0].rollbackable === true
    );
    pruneSnapshotCaches();
    publish(change);
    return { ok: true, change };
  };

  /**
   * 以 undo/redo 来源重放 history，不新增 history entry。
   *
   * count > 1 服务于版本列表跳转：连续回放多条记录，中间态一律不发布，订阅者只看到一条合并事件，
   * 因此回放过程不会被画布当成新编辑写回（写回会推入新记录并清空 redo 分支）。
   * 可用记录不足 count 时按实际条数回放并成功返回。
   */
  const replayHistory = (
    direction: 'undo' | 'redo',
    { count = 1, rollbackRevision }: { count?: number; rollbackRevision?: number } = {}
  ): WorkflowDispatchResult => {
    if (disposed)
      return { ok: false, error: getError('disposed', 'Workflow editor has been disposed') };
    const steps = Number.isFinite(count) ? Math.max(1, Math.trunc(count)) : 1;
    const transactionState = captureTransactionState();
    const entries = history.getEntries(direction, steps);
    if (entries.length === 0)
      return { ok: false, error: getError('invalid_command', `Nothing to ${direction}`) };
    if (
      rollbackRevision !== undefined &&
      (entries[0].change.kind !== 'replace' || entries[0].afterContentRevision !== rollbackRevision)
    ) {
      return {
        ok: false,
        error: getError('invalid_command', 'The document replacement can no longer be rolled back')
      };
    }

    // 先在 staged views/document 上完成整批重建，成功后才移动 history 栈。
    const previousIssues = transactionState.issue.issuesByNode;
    const stagedViews = new Map(transactionState.views);
    let stagedDocument = transactionState.document;
    let hasSemanticReplay = false;
    let issuesRebuilt = false;
    let candidateSourcesReplayed = false;
    const meta = createMutationMeta('geometry');

    /** 把一条 history 记录携带的变更集合并入整批 meta；replay 只借 meta 组装事件，视图值已由记录恢复。 */
    const mergeReplayedChange = (originalChange: WorkflowChange) => {
      originalChange.changedRecords.nodeIds.forEach((nodeId) => meta.changedNodeIds.add(nodeId));
      originalChange.changedRecords.nodeMetadataIds.forEach((nodeId) =>
        meta.changedNodeMetadataIds.add(nodeId)
      );
      originalChange.changedRecords.nodeViewIds.forEach((nodeId) =>
        meta.nodeViewChanges.set(nodeId, {})
      );
      originalChange.changedRecords.fieldIds.forEach((field) =>
        addFieldIdentity(meta.changedFieldIds, field)
      );
      originalChange.changedRecords.edgeIds.forEach((edgeId) => meta.changedEdgeIds.add(edgeId));
      meta.chatConfigChanged = meta.chatConfigChanged || originalChange.changedRecords.chatConfig;
      meta.chatConfigVariablesChanged =
        meta.chatConfigVariablesChanged || originalChange.changedRecords.chatConfigVariablesChanged;
      originalChange.affectedRecords.nodeIds.forEach((nodeId) => meta.affectedNodeIds.add(nodeId));
      originalChange.affectedRecords.fieldIds.forEach((field) =>
        addFieldIdentity(meta.affectedFieldIds, field)
      );
      meta.structureChanged = meta.structureChanged || originalChange.affectedRecords.structure;
      if (originalChange.affectedRecords.referenceOptions) {
        candidateSourcesReplayed = true;
        originalChange.affectedRecords.nodeIds.forEach((nodeId) =>
          meta.candidateSourcesChanged.add(nodeId)
        );
      }
    };

    entries.forEach((entry) => {
      nodeView.applyHistoryViews({
        changes: entry.viewChanges,
        direction,
        targetViews: stagedViews
      });
      if (entry.kind === 'checkpoint') {
        stagedDocument = direction === 'undo' ? entry.before : entry.after;
        hasSemanticReplay = true;
      }
      // 事件粒度取最宽的一条：混入语义记录后不能再按 geometry 通知，否则数据订阅者收不到刷新。
      if (entry.change.kind === 'replace') meta.kind = 'replace';
      else if (meta.kind !== 'replace' && entry.change.kind === 'semantic') meta.kind = 'semantic';
      mergeReplayedChange(entry.change);
    });

    try {
      if (hasSemanticReplay) {
        const validity = applyRuntimeOutputValidity(stagedDocument.nodes);
        if (validity.changes.length > 0) {
          stagedDocument = { ...stagedDocument, nodes: validity.nodes };
        }
        document.setDocument(stagedDocument);
        document.rebuildNodeIndex();
        document.rebuildGraphIndex();
        document.rebuildWorkflowStartIds();
        reference.rebuildGraph();
        reference.clearFieldStatusCache();
      }
    } catch (error) {
      restoreTransactionState(transactionState);
      const commandError = isWorkflowCommandError(error)
        ? error
        : getError('invalid_command', error instanceof Error ? error.message : String(error));
      return { ok: false, error: commandError };
    }

    if (hasSemanticReplay) {
      try {
        issue.rebuildIssues();
        issuesRebuilt = true;
      } catch {
        issue.restoreState(transactionState.issue);
      }
    }

    nodeView.restoreViews(stagedViews);
    workflowVersion++;
    const finalEntry = entries[entries.length - 1];
    contentRevision =
      direction === 'undo' ? finalEntry.beforeContentRevision : finalEntry.afterContentRevision;
    if (hasSemanticReplay) {
      semanticVersion++;
      snapshots.clearFieldSnapshots();
      snapshots.clearWorkflowIssues();
    }
    if (meta.kind === 'replace') {
      meta.structureChanged = true;
    } else if (issuesRebuilt) {
      issue.addChangedIssueRecords({
        meta,
        previous: previousIssues,
        candidateNodeIds: new Set([...meta.affectedNodeIds, ...meta.changedNodeIds])
      });
    }
    history.commitEntries({
      direction,
      count: entries.length,
      discard: rollbackRevision !== undefined
    });
    if (rollbackRevision !== undefined) history.completeReplacement(rollbackRevision, true);
    if (candidateSourcesReplayed && meta.candidateSourcesChanged.size === 0) {
      meta.candidateSourcesChanged.add(VARIABLE_NODE_ID);
    }
    const change = makeChange(meta, direction);
    pruneSnapshotCaches();
    publish(change);
    return { ok: true, change };
  };

  /** 先查目标 revision 是否仍可达，再原子回放到该版本。 */
  const replayHistoryToRevision = (revision: number): WorkflowDispatchResult => {
    if (disposed)
      return { ok: false, error: getError('disposed', 'Workflow editor has been disposed') };
    if (revision === contentRevision) return { ok: true };

    // 每次提交分配递增的 revision，历史分支上的 revision 也按方向有序。
    const direction = revision < contentRevision ? 'undo' : 'redo';
    const steps = history.getStepsToRevision(direction, revision);
    if (steps === 0)
      return {
        ok: false,
        error: getError('not_found', 'Workflow revision is no longer in history')
      };
    return replayHistory(direction, { count: steps });
  };

  /** 只丢弃最后提交的失败替换，保留期间已保存或基于替换继续编辑的文档。 */
  const rollbackDocumentReplacement = (revision: number): WorkflowDispatchResult => {
    if (disposed)
      return { ok: false, error: getError('disposed', 'Workflow editor has been disposed') };
    if (revision !== contentRevisionCounter || revision === savedRevision) {
      return {
        ok: false,
        error: getError('invalid_command', 'The document replacement has newer edits or is saved')
      };
    }
    if (revision === contentRevision) return replayHistory('undo', { rollbackRevision: revision });
    if (!history.discardRedoReplacement(revision)) {
      return {
        ok: false,
        error: getError('invalid_command', 'The document replacement is no longer in history')
      };
    }

    history.completeReplacement(revision, true);
    // 用户已自行撤销，文档保持当前版本，只通知历史订阅者刷新 redo。
    workflowVersion += 1;
    const change = makeChange(createMutationMeta('geometry'), 'undo');
    publish(change);
    return { ok: true, change };
  };

  // endregion

  try {
    issue.rebuildIssues();
  } catch {
    // 环境派生失败时保留空 Issue View，工作流本体仍可编辑。
    issue.clear();
  }

  // region runtimePort Runtime public port assembly

  const port: WorkflowRuntimePort = {
    getWorkflow: snapshots.getWorkflowSnapshot,
    getStructureSnapshot: snapshots.getStructureSnapshot,
    getCanvasEdges: snapshots.getCanvasEdges,
    getWorkflowIssues: snapshots.getWorkflowIssues,
    /** 返回不含 runtime-only state 的 canonical 深拷贝；runtime disposed 后拒绝读取。 */
    getWorkflowData: () => {
      ensureActive();
      const current = document.getDocument();
      return documentToCanonical({
        // 出站前压缩：内存里允许留冗余快照，导出的只保留来源仍缺失且仍有 consumer 的项。
        document: { ...current, referenceSnapshots: reference.compactSnapshots() },
        views: nodeView.getViews()
      });
    },
    getNode: (nodeId) => snapshots.getNodeSnapshot(nodeId),
    getNodeView: (nodeId) => {
      ensureActive();
      return nodeView.getNodeViewSnapshot(nodeId);
    },
    getNodeHandle: snapshots.getNodeHandle,
    getNodeActions: snapshots.getNodeActions,
    getField: snapshots.getFieldSnapshot,
    getFieldHandle: snapshots.getFieldHandle,
    getReferenceOptions: snapshots.getReferenceOptions,
    getWorkflowActions: snapshots.getWorkflowActions,
    getHistory: () => history.getSnapshot(),
    getSavepoint: () => {
      ensureActive();
      return freezeValue({
        contentRevision,
        isDirty: contentRevision !== savedRevision
      }) as WorkflowSavepoint;
    },
    markSaved: (revision) => {
      // 保存请求可能在 runtime 释放之后才回来；此时没有可回填的状态，忽略即可。
      if (disposed) return;
      savedRevision = revision;
    },
    dispatch,
    replayHistory: (direction, count) => replayHistory(direction, { count }),
    replayHistoryToRevision,
    rollbackDocumentReplacement,
    confirmDocumentReplacement: (revision) => history.completeReplacement(revision),
    subscribe: subscriptions.subscribe,
    subscribeWorkflow: subscriptions.subscribeWorkflow,
    subscribeNode: subscriptions.subscribeNode,
    subscribeNodeView: subscriptions.subscribeNodeView,
    subscribeField: subscriptions.subscribeField,
    subscribeReferenceOptions: subscriptions.subscribeReferenceOptions,
    /**
     * Issue-only 刷新：按当前环境事实重算 Issue View。
     * Content Revision、History、Savepoint 与 dirty 一律不动，也不发布 Workflow Change；
     * Issue View 和 Runtime 派生的 output invalid 通过独立通知与版本失效同步给消费者。
     */
    refreshIssues: (scope: WorkflowIssueScope = 'all') => {
      // 刷新可能由 host effect 在 runtime 释放后触发：此时没有可刷新的状态，静默返回空结果。
      if (disposed) return EMPTY_ISSUE_UPDATE;
      const issueState = issue.getState();
      let validityNodeIds: string[] = [];
      let nodeIds: string[] = [];
      let configChanged = false;
      try {
        validityNodeIds = refreshRuntimeOutputValidity();
        const expandedScope =
          scope === 'all'
            ? scope
            : [
                ...new Set([
                  ...scope,
                  ...validityNodeIds,
                  // validityNodeIds 已包含本轮所有变更来源；逐个补直接 consumer 即可覆盖本轮引用诊断。
                  ...reference.getConsumerNodeIds(validityNodeIds)
                ])
              ];
        ({ nodeIds, configChanged } = issue.refreshIssues(expandedScope));
      } catch (error) {
        issue.restoreState(issueState);
        throw error;
      }
      const changedNodeIds = [...new Set([...validityNodeIds, ...nodeIds])];
      if (changedNodeIds.length === 0 && !configChanged) return EMPTY_ISSUE_UPDATE;
      // WorkflowSnapshot 携带节点 issues；Issue-only 刷新不改 revision，但必须让 getWorkflow 与 getNode 同步。
      if (changedNodeIds.length > 0 || configChanged) snapshots.invalidateWorkflowSnapshot();
      const update = freezeValue({ nodeIds: changedNodeIds }) as WorkflowIssueUpdate;
      subscriptions.publishIssues(update);
      return update;
    },
    subscribeIssues: subscriptions.subscribeIssues,
    /**
     * placement context 是渲染路径上的只读派生：runtime 释放后返回 null（调用方按「不限制」处理），
     * 不与其他 getter 一样抛错，避免卸载竞态把页面打崩。
     */
    getPlacementContext: (request) => (disposed ? null : document.getPlacementContext(request)),
    /** 图查询对象身份恒定；释放后 Document 索引已清空，查询自然返回空结果，无需 disposed 分支。 */
    getGraphQueries: document.getGraphQueries,
    undo: () => replayHistory('undo'),
    redo: () => replayHistory('redo'),
    isDisposed: () => disposed,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      validityModelSnapshot = undefined;
      subscriptions.clear();
      history.clear();
      snapshots.clear();
      nodeView.clear();
      reference.clear();
      issue.clear();
      document.clear();
    }
  };

  // endregion
  return port;
};

/** 从 StoreWorkflow 创建 fresh Runtime；迁移校验后恢复内存态输出回调，不改持久化形状。 */
export const hydrateWorkflowEditor = (
  input: unknown,
  options?: WorkflowRuntimeOptions
): WorkflowRuntimePort => {
  const inputNodes =
    typeof input === 'object' && input !== null && 'nodes' in input && Array.isArray(input.nodes)
      ? input.nodes
      : [];
  const inputNodesById = new Map<string, unknown>();
  inputNodes.forEach((node) => {
    if (
      typeof node === 'object' &&
      node !== null &&
      'nodeId' in node &&
      typeof node.nodeId === 'string'
    ) {
      inputNodesById.set(node.nodeId, node);
    }
  });
  const workflow = migrateStoreWorkflow(input);
  return createWorkflowEditor(
    {
      ...workflow,
      nodes: workflow.nodes.map((node) =>
        restoreRuntimeNodeOutputValidity({ node, rawNode: inputNodesById.get(node.nodeId) })
      )
    },
    options
  );
};
