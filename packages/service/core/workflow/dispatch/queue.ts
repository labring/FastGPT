import { cloneDeep } from 'lodash-es';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { SpanStatusCode, type Span } from '@opentelemetry/api';
import type {
  AIChatItemValueItemType,
  ChatHistoryItemResType,
  ToolRunResponseItemType
} from '@fastgpt/global/core/chat/type';
import type {
  NodeOutputItemType,
  RuntimeNodeItemType
} from '@fastgpt/global/core/workflow/runtime/type';
import { NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import {
  workflowSseEvent,
  type WorkflowResponseType
} from '@fastgpt/global/core/workflow/runtime/sse';
import type {
  DispatchNodeResultType,
  ModuleDispatchProps,
  NodeEdgeGroups,
  NodeEdgeGroupsMap
} from '../types/runtime';
import { getErrText, isUserConfigError } from '@fastgpt/global/common/error/utils';
import {
  attachClientInteractiveCard,
  filterWorkflowEdges,
  valueTypeFormat
} from '@fastgpt/global/core/workflow/runtime/utils';
import { hasVisibleAIChatValueContent } from '@fastgpt/global/core/chat/adapt';
import { getReferenceVariableValue } from '@fastgpt/global/common/workflow/runtime';
import type {
  DagCursor,
  PausedNodeCursor,
  PendingInterruptEntry,
  SparseEdgeStateMap
} from '@fastgpt/global/core/workflow/checkpoint/type';
import {
  encodeEdgeStateKey,
  encodeScopeSegment
} from '@fastgpt/global/core/workflow/checkpoint/utils';
import { getInteractiveContinuationMode } from '@fastgpt/global/core/workflow/template/system/interactive/constants';
import type {
  ClientInteractiveCard,
  PersistedInteractiveCard
} from '@fastgpt/global/core/workflow/template/system/interactive/type';
import type { WorkflowCheckpointContext, WorkflowSuspendResult } from '../checkpoint/type';
import { sortPendingInterrupts } from '../checkpoint/context';
import {
  buildClientInteractiveCardFromInterrupt,
  buildPersistedInteractiveCardFromInterrupt
} from '../../chat/interactiveCard';
import type { RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import { getLogger, LogCategories } from '../../../common/logger';
import { surrenderProcess } from '../../../common/system/tools';
import type { WorkflowRuntimeSummaryType, WorkflowDebugResponse, RunWorkflowProps } from './type';
import { createNodeSummary, mergeWorkflowRuntimeSummary } from './utils/summary';
import { getHandleId } from '@fastgpt/global/common/workflow/reference';
import { callbackMap } from './constants';
import { checkTeamAIPoints } from '../../../support/permission/teamLimit';
import { buildUsageItemDedupeKey, createUsageSink } from '../../../support/wallet/usage/controller';
import {
  buildDeterministicNodeResponseId,
  buildStepMemoKey,
  computeNodeInputDigest,
  isVisibleWorkflowSseEvent,
  shouldMemoizeNode,
  shouldTrackInFlightNonIdempotentWrite,
  StepMemoInputDriftError
} from '../memo/policy';
import { resolveHttp468DigestParams } from './tools/http468';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { classifyEdgesByDFS, findSCCs, isNodeInCycle, getEdgeType } from '../utils/tarjan';
import { observeWorkflowStep } from '../metrics';
import { withActiveSpan } from '../../../common/tracing';
import { onWorkflowNodeEnd, onWorkflowNodeStart } from '../../../common/langfuse/workflow';
import {
  consumeWorkflowBudgetStep,
  getWorkflowContext,
  isInsideToolCall,
  isRootWorkflow,
  runWithContext,
  type WorkflowRuntimeControl
} from './context';
import { createWorkflowNodeResponseActivity } from './context/nodeResponse';
import { getNodeResponseChildResponseCount } from '../../chat/nodeResponseStorage';
import {
  addWorkflowStepEvent,
  getWorkflowStepStatus,
  shouldTraceWorkflowStep,
  type WorkflowObservedStepResult
} from './utils/trace';
import {
  createRuntimeReferenceGraph,
  getDispatchModerationContext,
  getWorkflowNodeRunParams
} from './utils/runtime';
import { getWorkflowSource } from './utils/source';
import {
  filterToolNodeIdByEdges,
  getInlineMcpToolSetRuntimeNodes,
  removeUnfinishedInteractiveHistories
} from './utils/index';
import type { WorkflowMemoryContext } from './context/memory';
import { runWithNodeModerationContext } from '../../plugin/moderation/collector';
import {
  checkToolResultModeration,
  sanitizeModeratedToolNodeResponse
} from '../../plugin/moderation/modelInput';
import {
  isModerationBlockErrorMessage,
  MODERATION_BLOCKED_REPLACE_TEXT,
  ModerationActionEnum
} from '@fastgpt/global/core/plugin/moderation/constants';
import type { NodeModerationRecordType } from '@fastgpt/global/core/plugin/moderation/type';
import {
  createStopChildSchedulerTracker,
  isStopRequested,
  LEAF_STOP_GRACE_MS,
  raceWithLeafStopGrace
} from '../../../common/system/abort';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH);

type NodeResponseType = DispatchNodeResultType<{
  [key: string]: any;
}>;

type NodeResponseCompleteType = Omit<NodeResponseType, 'responseData'> & {
  [DispatchNodeResponseKeyEnum.nodeResponse]?: ChatHistoryItemResType;
  workflowRuntimeSummary?: WorkflowRuntimeSummaryType;
};

/** 合并既有已恢复输出与本轮实际执行节点的新输出（1× 增量，不扫描未执行的外层父节点）。 */
const mergeNodeOutputs = ({
  priorOutputs,
  executedNodeIds,
  runtimeNodesMap
}: {
  priorOutputs: NodeOutputItemType[];
  executedNodeIds: ReadonlySet<string>;
  runtimeNodesMap: ReadonlyMap<string, RuntimeNodeItemType>;
}): NodeOutputItemType[] => {
  const merged: NodeOutputItemType[] = priorOutputs
    .filter((item) => !executedNodeIds.has(item.nodeId))
    .map((item) => ({ ...item }));

  for (const nodeId of executedNodeIds) {
    const node = runtimeNodesMap.get(nodeId);
    if (!node) continue;
    for (const output of node.outputs) {
      if (output.value !== undefined) {
        merged.push({
          nodeId: node.nodeId,
          key: output.key,
          value: output.value
        });
      }
    }
  }

  return merged;
};

/**
  工作流队列控制
  特点：
    1. 可以控制一个 team 下，并发 run 的节点数量。
    2. 每个节点，同时只会执行一个。一个节点不可能同时运行多次。
    3. 都会返回 resolve，不存在 reject 状态。
  方案：
    - 采用回调的方式，避免深度递归。
    - 使用 activeRunQueue 记录待运行检查的节点（可能可以运行），并控制并发数量。
    - 每次添加新节点，以及节点运行结束后，均会执行一次 processActiveNode 方法。 processActiveNode 方法，如果没触发跳出条件，则必定会取一个 activeRunQueue 继续检查处理。
    - checkNodeCanRun 会检查该节点状态
      - 没满足运行条件：跳出函数
      - 运行：执行节点逻辑，并返回结果，将 target node 加入到 activeRunQueue 中，等待队列处理。
      - 跳过：执行跳过逻辑，并将其后续的 target node 也进行一次检查。
  特殊情况：
    - 触发交互节点后，需要跳过所有 skip 节点，避免后续执行了 skipNode。
*/
export class WorkflowQueue {
  private data: RunWorkflowProps;
  private runtimeControl: WorkflowRuntimeControl;
  isRootRuntime: boolean;
  private runtimeNodesMap: Map<string, RuntimeNodeItemType>;
  private inlineMcpExpansions = new Map<string, Promise<void>>();
  // Workflow variables
  workflowRunTimes = 0;
  workflowRuntimeSummary: WorkflowRuntimeSummaryType;
  chatAssistantResponse: AIChatItemValueItemType[] = []; // The value will be returned to the user
  chatNodeUsages: ChatNodeUsageType[] = [];
  toolRunResponse: ToolRunResponseItemType; // Run with tool mode. Result will response to tool node.
  // 扁平作用域断点上下文与本层暂停/继承状态
  private checkpointContext: WorkflowCheckpointContext;
  private hadPriorDagCursor = false;
  private priorNodeOutputs: NodeOutputItemType[] = [];
  private executedNodeIds = new Set<string>();
  private dispatchedPausedNodes = new Map<string, PausedNodeCursor>();
  private carryoverPausedNodes = new Map<string, PausedNodeCursor>();
  private carryoverInterrupts: PendingInterruptEntry[] = [];
  private resumedNodeIds = new Set<string>();
  private consumedDebugResumeNodes = new Set<string>();
  private suspendedPausedNodes = new Map<string, PausedNodeCursor>();
  private suspendedInterrupts: PendingInterruptEntry[] = [];
  private preExecutePaymentNodeIds: string[] = [];
  private preExecutePaymentInterruptId?: string;
  memoryContext: WorkflowMemoryContext;
  customFeedbackList: string[] = []; // Custom feedbacks collected from nodes

  // Debug
  private isDebugMode: boolean;
  private debugNextStepCandidates = new Set<RuntimeNodeItemType>();
  private debugPausedNodeIds?: Set<string>;
  private debugPausedEdgeStatuses = new Map<RuntimeEdgeItemType, RuntimeEdgeItemType['status']>();
  private debugResumeNodeIds?: Set<string>;
  private debugNodeResponses: WorkflowDebugResponse['nodeResponses'] = {};

  // Queue variables
  private activeRunQueue = new Set<string>();
  private skipNodeQueue = new Map<
    string,
    { node: RuntimeNodeItemType; skippedNodeIdList: Set<string> }
  >();
  private maxConcurrency: number;
  private leafStopGraceMs: number;
  private stopSignal?: AbortSignal;
  private resolve: (e: WorkflowQueue) => void;
  private processingActive = false; // 标记是否正在处理队列
  private closed = false; // 队列收尾后封锁迟到副作用标记

  // Buffer
  // 可以根据 nodeId 获取所有的 source 边和 target 边
  private edgeIndex = {
    bySource: new Map<string, RuntimeEdgeItemType[]>(),
    byTarget: new Map<string, RuntimeEdgeItemType[]>()
  };
  // 引用来源需要经过工具挂载边，普通调度索引不包含这些边。
  private referenceGraph?: ReturnType<typeof createRuntimeReferenceGraph>;
  // 🆕 预构建的节点边分组 Map
  private nodeEdgeGroupsMap: NodeEdgeGroupsMap;

  private isStopping(workflowContext = getWorkflowContext()) {
    return isStopRequested({
      stopSignal: this.stopSignal ?? workflowContext.stopSignal,
      checkIsStopping: workflowContext.checkIsStopping
    });
  }

  constructor({
    data,
    maxConcurrency = 10,
    defaultSkipNodeQueue,
    resolve,
    workflowRuntimeSummary,
    stopSignal,
    checkpointContext,
    priorDagCursor
  }: {
    data: RunWorkflowProps;
    maxConcurrency?: number;
    defaultSkipNodeQueue?: WorkflowDebugResponse['skipNodeQueue'];
    resolve: (e: WorkflowQueue) => void;
    workflowRuntimeSummary: WorkflowRuntimeSummaryType;
    stopSignal?: AbortSignal;
    checkpointContext: WorkflowCheckpointContext;
    priorDagCursor?: DagCursor;
  }) {
    this.data = data;
    const workflowContext = getWorkflowContext();
    this.runtimeControl = workflowContext.runtimeControl;
    this.isRootRuntime = isRootWorkflow(this.runtimeControl);
    this.checkpointContext = checkpointContext;
    this.maxConcurrency = maxConcurrency;
    this.leafStopGraceMs = this.runtimeControl.leafStopGraceMs ?? LEAF_STOP_GRACE_MS;
    this.stopSignal = stopSignal ?? workflowContext.stopSignal;
    this.resolve = resolve;
    this.workflowRuntimeSummary = workflowRuntimeSummary;
    this.memoryContext = workflowContext.memoryContext;
    this.runtimeNodesMap = new Map(data.runtimeNodes.map((item) => [item.nodeId, item]));
    this.isDebugMode = this.runtimeControl.mode === 'debug';

    this.edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: data.runtimeEdges });
    // 🆕 预构建节点边分组 Map（一次性计算，后续直接查询）
    this.nodeEdgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
      nodesMap: this.runtimeNodesMap,
      runtimeNodes: data.runtimeNodes,
      edgeIndex: this.edgeIndex
    });

    if (this.isDebugMode) {
      const debugResumeNodeIds =
        data.debugResumeNodeIds && data.debugResumeNodeIds.length > 0
          ? data.debugResumeNodeIds
          : [
              ...new Set(
                this.checkpointContext.initialPendingInterrupts.map((item) => item.rootEntryNodeId)
              )
            ];
      if (debugResumeNodeIds.length > 0) {
        this.restoreDebugCarryover(debugResumeNodeIds);
      }
    } else if (priorDagCursor) {
      this.restoreFromDagCursor(priorDagCursor);
    }

    // Init skip node queue（生产恢复优先使用 DagCursor 中的 skipNodeQueue，否则使用外部默认值）
    const initialSkipQueue =
      !this.isDebugMode && priorDagCursor ? priorDagCursor.skipNodeQueue : defaultSkipNodeQueue;
    initialSkipQueue?.forEach(({ id, skippedNodeIdList }) => {
      const node = this.runtimeNodesMap.get(id);
      if (!node) return;
      this.addSkipNode(node, new Set(skippedNodeIdList));
    });
  }

  /**
   * 从当前作用域的 DagCursor 恢复输出、稀疏边状态、本次派发节点与未决兄弟 carryover。
   * 仅对未派发的兄弟暂停节点保留 carryover，所有已派发节点全权负责重新上报自身子树中断。
   */
  private restoreFromDagCursor(priorDagCursor: DagCursor) {
    this.hadPriorDagCursor = true;
    this.priorNodeOutputs = cloneDeep(priorDagCursor.nodeOutputs);

    // 1. 恢复本层先前的节点输出。
    for (const outputItem of priorDagCursor.nodeOutputs) {
      const targetNode = this.runtimeNodesMap.get(outputItem.nodeId);
      const targetOutput = targetNode?.outputs.find((out) => out.key === outputItem.key);
      if (targetOutput) {
        targetOutput.value = cloneDeep(outputItem.value);
      }
    }

    // 2. 恢复稀疏边状态（仅 active / skipped，缺省保持 waiting）。
    for (const edge of this.data.runtimeEdges) {
      const savedStatus = priorDagCursor.edgeStates[encodeEdgeStateKey(edge)];
      if (savedStatus) {
        edge.status = savedStatus;
      }
    }

    // 3. 按 answeringInterrupt 划分本次派发的暂停节点与留作 carryover 的兄弟暂停节点。
    const currentScope = this.checkpointContext.scopePath;
    const answering = this.checkpointContext.answeringInterrupt;
    const isSelfPaymentPause = answering?.priority === 0 && answering.scopePath === currentScope;

    for (const [nodeId, cursor] of Object.entries(priorDagCursor.pausedNodes)) {
      const shouldDispatch = (() => {
        if (!answering) return false;
        if (isSelfPaymentPause) {
          return cursor.entryMode === 'pre_execute';
        }
        const nodeScope = `${currentScope}/${encodeScopeSegment(nodeId)}`;
        return answering.scopePath === nodeScope || answering.scopePath.startsWith(`${nodeScope}/`);
      })();

      if (shouldDispatch) {
        this.dispatchedPausedNodes.set(nodeId, cursor);
        this.resumedNodeIds.add(nodeId);
      } else {
        this.carryoverPausedNodes.set(nodeId, cursor);
      }
    }

    // 4. 仅回填本次派发节点的入边消费前状态（不污染未派发的兄弟暂停节点）。
    for (const [nodeId, cursor] of this.dispatchedPausedNodes) {
      const incomingEdges = this.edgeIndex.byTarget.get(nodeId) ?? [];
      for (const edge of incomingEdges) {
        if (edge.status !== 'waiting') continue;
        const saved = cursor.consumedIncomingEdges[encodeEdgeStateKey(edge)];
        if (saved) {
          edge.status = saved;
        }
      }
    }

    // 5. 收集归属 carryover 暂停节点的未决中断（严格满足通用 carryover 归属不变量）。
    const seenInterruptIds = new Set<string>();
    for (const [nodeId, cursor] of this.carryoverPausedNodes) {
      if (cursor.entryMode === 'mid_node') {
        const nodeScope = `${currentScope}/${encodeScopeSegment(nodeId)}`;
        for (const entry of this.checkpointContext.initialPendingInterrupts) {
          if (
            !seenInterruptIds.has(entry.interruptId) &&
            (entry.scopePath === nodeScope || entry.scopePath.startsWith(`${nodeScope}/`))
          ) {
            seenInterruptIds.add(entry.interruptId);
            this.carryoverInterrupts.push(entry);
          }
        }
      } else {
        for (const entry of this.checkpointContext.initialPendingInterrupts) {
          if (
            !seenInterruptIds.has(entry.interruptId) &&
            entry.priority === 0 &&
            entry.scopePath === currentScope
          ) {
            seenInterruptIds.add(entry.interruptId);
            this.carryoverInterrupts.push(entry);
          }
        }
      }
    }

    // 6. 本层欠费暂停恢复前先裁掉未完成交互历史，使即将全新执行的节点不会看到欠费暂停轮次。
    if (isSelfPaymentPause) {
      this.data.histories = removeUnfinishedInteractiveHistories(this.data.histories);
    }
  }

  /**
   * 调试模式单步续跑时，按 answeringInterrupt 拆分上次暂停的根节点：
   * 仅命中本次回答目标的节点照常派发，其余未决兄弟节点记作 carryover 跳过执行，
   * 并保留其中断、暂停入口、子作用域与画布交互卡。
   */
  private restoreDebugCarryover(debugResumeNodeIds: readonly string[]) {
    const currentScope = this.checkpointContext.scopePath;
    const answering = this.checkpointContext.answeringInterrupt;
    const isSelfPaymentPause = answering?.priority === 0 && answering.scopePath === currentScope;
    const selfPaymentInterrupt = this.checkpointContext.initialPendingInterrupts.find(
      (entry) => entry.priority === 0 && entry.scopePath === currentScope
    );
    const seenInterruptIds = new Set<string>();

    for (const nodeId of debugResumeNodeIds) {
      if (!this.runtimeNodesMap.has(nodeId)) continue;
      const nodeScope = `${currentScope}/${encodeScopeSegment(nodeId)}`;
      const subtreeInterrupts = this.checkpointContext.initialPendingInterrupts.filter(
        (entry) => entry.scopePath === nodeScope || entry.scopePath.startsWith(`${nodeScope}/`)
      );

      const shouldResume = (() => {
        if (!answering) return false;
        if (isSelfPaymentPause) {
          return subtreeInterrupts.length === 0;
        }
        return answering.scopePath === nodeScope || answering.scopePath.startsWith(`${nodeScope}/`);
      })();

      if (shouldResume) {
        if (isSelfPaymentPause) {
          this.dispatchedPausedNodes.set(nodeId, {
            entryMode: 'pre_execute',
            consumedIncomingEdges: {}
          });
        }
        continue;
      }

      const nodeInterrupts =
        subtreeInterrupts.length > 0
          ? subtreeInterrupts
          : !isSelfPaymentPause && selfPaymentInterrupt
            ? [selfPaymentInterrupt]
            : [];
      if (nodeInterrupts.length === 0) continue;

      (this.debugPausedNodeIds ??= new Set()).add(nodeId);
      this.carryoverPausedNodes.set(nodeId, {
        entryMode: subtreeInterrupts.length > 0 ? 'mid_node' : 'pre_execute',
        consumedIncomingEdges: {}
      });
      for (const entry of nodeInterrupts) {
        if (!seenInterruptIds.has(entry.interruptId)) {
          seenInterruptIds.add(entry.interruptId);
          this.carryoverInterrupts.push(entry);
        }
      }
      const sortedNodeInterrupts = sortPendingInterrupts(nodeInterrupts);
      if (sortedNodeInterrupts[0]) {
        this.debugNodeResponses[nodeId] = {
          nodeId,
          type: 'run',
          interactiveResponse: buildClientInteractiveCardFromInterrupt({
            entry: sortedNodeInterrupts[0]
          })
        };
      }
    }

    if (isSelfPaymentPause) {
      this.data.histories = removeUnfinishedInteractiveHistories(this.data.histories);
    }
  }

  /** 是否已从本层先前的 DagCursor 恢复（用于避免 carryover 暂停节点场景误回退到 entryNodes 重跑）。 */
  hasPriorDagCursor(): boolean {
    return this.hadPriorDagCursor;
  }

  /** 本层合并后的欠费暂停中断共用同一个 interruptId（确保调试节点卡与 debugCheckpoint 一致）。 */
  private getPreExecutePaymentInterruptId(): string {
    if (!this.preExecutePaymentInterruptId) {
      const currentScope = this.checkpointContext.scopePath;
      const existingSelfPayment = this.carryoverInterrupts.find(
        (entry) => entry.priority === 0 && entry.scopePath === currentScope
      );
      this.preExecutePaymentInterruptId = existingSelfPayment?.interruptId ?? getNanoid();
    }
    return this.preExecutePaymentInterruptId;
  }

  /** 返回本层从断点恢复时应当直接派发的入口节点 ID（含根无出边简单 Agent 轻量化恢复）。 */
  getResumeDispatchNodeIds(): string[] {
    if (this.isDebugMode) return [];
    if (this.dispatchedPausedNodes.size > 0) {
      return Array.from(this.dispatchedPausedNodes.keys());
    }
    const answering = this.checkpointContext.answeringInterrupt;
    if (
      this.isRootRuntime &&
      this.checkpointContext.isResuming &&
      answering &&
      answering.scopePath !== this.checkpointContext.scopePath &&
      this.runtimeNodesMap.has(answering.rootEntryNodeId)
    ) {
      this.resumedNodeIds.add(answering.rootEntryNodeId);
      return [answering.rootEntryNodeId];
    }
    return [];
  }

  /* ===== utils ===== */
  // 一次性构建edge索引 - O(m)
  static buildEdgeIndex({ runtimeEdges }: { runtimeEdges: RuntimeEdgeItemType[] }) {
    const edgeIndex = {
      bySource: new Map<string, RuntimeEdgeItemType[]>(),
      byTarget: new Map<string, RuntimeEdgeItemType[]>()
    };
    const filteredEdges = filterWorkflowEdges(runtimeEdges);
    filteredEdges.forEach((edge) => {
      if (!edgeIndex.bySource.has(edge.source)) {
        edgeIndex.bySource.set(edge.source, []);
      }
      edgeIndex.bySource.get(edge.source)!.push(edge);

      if (!edgeIndex.byTarget.has(edge.target)) {
        edgeIndex.byTarget.set(edge.target, []);
      }
      edgeIndex.byTarget.get(edge.target)!.push(edge);
    });

    return edgeIndex;
  }

  /**
   * 预构建所有节点的边分组
   * 使用 DFS 回边检测 + Tarjan SCC 算法
   *
   * 分组策略：
   * 1. 使用 DFS 边分类识别回边（循环边）
   * 2. 使用 Tarjan SCC 判断节点是否在循环中
   * 3. 根据节点是否在循环中决定是否按 branchHandle 分组
   */
  static buildNodeEdgeGroupsMap({
    nodesMap,
    runtimeNodes,
    edgeIndex
  }: {
    nodesMap?: Map<string, RuntimeNodeItemType>;
    runtimeNodes: RuntimeNodeItemType[];
    edgeIndex: {
      bySource: Map<string, RuntimeEdgeItemType[]>;
      byTarget: Map<string, RuntimeEdgeItemType[]>;
    };
  }): NodeEdgeGroupsMap {
    const formatNodesMap = nodesMap
      ? nodesMap
      : new Map(runtimeNodes.map((item) => [item.nodeId, item]));
    const nodeEdgeGroupsMap = new Map<string, NodeEdgeGroups>();

    // 第一步：全局 DFS 边分类
    const edgeTypes = classifyEdgesByDFS(runtimeNodes, edgeIndex);

    // 第二步：Tarjan 找出所有 SCC
    const { nodeToSCC, sccSizes } = findSCCs(runtimeNodes, edgeIndex);

    // 辅助函数
    const isBranchNode = (node: RuntimeNodeItemType) => {
      const type = {
        [FlowNodeTypeEnum.ifElseNode]: true,
        [FlowNodeTypeEnum.classifyQuestion]: true,
        [FlowNodeTypeEnum.userSelect]: true
      };
      return !!type[node.flowNodeType as keyof typeof type];
    };

    // 第三步：为每个节点构建分组
    runtimeNodes.forEach((targetNode) => {
      const sourceEdges = edgeIndex.byTarget.get(targetNode.nodeId) || [];

      // 判断目标节点是否在循环中
      const targetInCycle = isNodeInCycle({ nodeId: targetNode.nodeId, nodeToSCC, sccSizes });

      // 分类边：回边 vs 非回边
      const backEdges: RuntimeEdgeItemType[] = [];
      const nonBackEdges: RuntimeEdgeItemType[] = [];

      sourceEdges.forEach((edge) => {
        const type = getEdgeType(edge, edgeTypes);
        if (type === 'back') {
          backEdges.push(edge);
        } else {
          nonBackEdges.push(edge);
        }
      });

      // 构建分组
      const edgesGroup: NodeEdgeGroups = [];

      // 处理非回边
      if (nonBackEdges.length > 0) {
        if (targetInCycle) {
          // 目标节点在循环中 → 按 branchHandle 分组
          const branchGroups = this.groupEdgesByBranch(
            nonBackEdges,
            edgeIndex,
            formatNodesMap,
            isBranchNode
          );
          edgesGroup.push(...branchGroups);
        } else {
          // 目标节点不在循环中 → 所有非回边放在同一组
          edgesGroup.push(nonBackEdges);
        }
      }

      // 处理回边
      if (backEdges.length > 0) {
        // 回边按 branchHandle 分组
        const branchGroups = this.groupEdgesByBranch(
          backEdges,
          edgeIndex,
          formatNodesMap,
          isBranchNode
        );
        edgesGroup.push(...branchGroups);
      }

      nodeEdgeGroupsMap.set(targetNode.nodeId, edgesGroup);
    });

    return nodeEdgeGroupsMap;
  }

  /**
   * 按 branchHandle 分组边
   */
  private static groupEdgesByBranch(
    edges: RuntimeEdgeItemType[],
    edgeIndex: {
      bySource: Map<string, RuntimeEdgeItemType[]>;
      byTarget: Map<string, RuntimeEdgeItemType[]>;
    },
    nodesMap: Map<string, RuntimeNodeItemType>,
    isBranchNode: (node: RuntimeNodeItemType) => boolean
  ): RuntimeEdgeItemType[][] {
    // 为每条边找到其 branchHandle
    const edgeBranchMap = new Map<RuntimeEdgeItemType, string>();

    edges.forEach((edge) => {
      const branchHandle = this.findBranchHandle(edge, edgeIndex, nodesMap, isBranchNode);
      edgeBranchMap.set(edge, branchHandle);
    });

    // 按 branchHandle 分组
    const branchGroups = new Map<string, RuntimeEdgeItemType[]>();

    edges.forEach((edge) => {
      const handle = edgeBranchMap.get(edge)!;
      if (!branchGroups.has(handle)) {
        branchGroups.set(handle, []);
      }
      branchGroups.get(handle)!.push(edge);
    });

    return Array.from(branchGroups.values());
  }

  /**
   * 找到边的 branchHandle
   * 向上回溯，找到第一个分支节点的 sourceHandle
   */
  private static findBranchHandle(
    edge: RuntimeEdgeItemType,
    edgeIndex: {
      bySource: Map<string, RuntimeEdgeItemType[]>;
      byTarget: Map<string, RuntimeEdgeItemType[]>;
    },
    nodesMap: Map<string, RuntimeNodeItemType>,
    isBranchNode: (node: RuntimeNodeItemType) => boolean
  ): string {
    const visited = new Set<string>();
    const queue: Array<{ nodeId: string; handle?: string }> = [
      { nodeId: edge.source, handle: edge.sourceHandle }
    ];

    while (queue.length > 0) {
      const { nodeId, handle } = queue.shift()!;

      if (visited.has(nodeId)) continue;
      visited.add(nodeId);

      const node = nodesMap.get(nodeId);
      if (!node) continue;

      // 如果当前节点是分支节点且有 handle，返回 handle
      if (isBranchNode(node) && handle) {
        return handle;
      }

      // 继续向上回溯
      const inEdges = edgeIndex.byTarget.get(nodeId) || [];
      for (const inEdge of inEdges) {
        const sourceNode = nodesMap.get(inEdge.source);
        if (!sourceNode) continue;

        const newHandle = isBranchNode(sourceNode) ? inEdge.sourceHandle : handle;
        queue.push({ nodeId: inEdge.source, handle: newHandle });
      }
    }

    return 'common';
  }

  // 获取 node 的运行状态，根据 source edges
  static getNodeRunStatus = ({
    node,
    nodeEdgeGroupsMap
  }: {
    node: RuntimeNodeItemType;
    nodeEdgeGroupsMap: NodeEdgeGroupsMap;
  }): 'run' | 'skip' | 'wait' => {
    // 直接从 Map 获取预构建的边分组
    const edgeGroups = nodeEdgeGroupsMap.get(node.nodeId);

    // 没有输入边或无分组 → 入口节点
    if (!edgeGroups || edgeGroups.length === 0) {
      return 'run';
    }

    // check active（任意一组边满足条件即可运行）
    // 每组边内: 至少有一个 active，且没有 waiting
    if (
      edgeGroups.some(
        (group) =>
          group.some((edge) => edge.status === 'active') &&
          group.every((edge) => edge.status !== 'waiting')
      )
    ) {
      return 'run';
    }

    // check skip（所有组的边都是 skipped 才跳过）
    if (edgeGroups.every((group) => group.every((edge) => edge.status === 'skipped'))) {
      return 'skip';
    }

    return 'wait';
  };

  private sink?: ReturnType<typeof createUsageSink>;
  async flushUsage() {
    await this.sink?.flush();
  }

  private usagePush(usages: ChatNodeUsageType[]) {
    if (this.closed) return;
    // 暂时只有 root runtime 需要 push usage，child 的统一给到 root 去推送
    if (this.isRootRuntime) {
      if (this.data.usageId) {
        this.sink ??= createUsageSink(this.data.runningUserInfo.teamId, this.data.usageId);
        this.sink.push(usages);
      }
      if (this.data.concatUsage) {
        this.data.concatUsage(usages.reduce((sum, item) => sum + (item.totalPoints || 0), 0));
      }
    }

    this.chatNodeUsages = this.chatNodeUsages.concat(usages);
  }

  /* ===== life circle ===== */
  // Add active node to queue (if already in the queue, it will not be added again)
  addActiveNode(nodeId: string, resumeDebugInteraction = false) {
    if (this.closed || this.activeRunQueue.has(nodeId)) {
      return;
    }
    if (resumeDebugInteraction) {
      (this.debugResumeNodeIds ??= new Set()).add(nodeId);
    }
    this.activeRunQueue.add(nodeId);

    // 非递归触发：如果没有正在处理，则启动处理循环
    if (!this.processingActive) {
      this.startProcessing();
    }
  }

  // 迭代处理队列（替代递归的 processActiveNode）
  private async startProcessing() {
    // 防止重复启动
    if (this.processingActive) {
      return;
    }

    this.processingActive = true;
    const workflowContext = getWorkflowContext();
    const stopSignal = this.stopSignal;
    let cleanupStopListener: (() => void) | undefined;

    const stopAbortPromise = new Promise<'stop_aborted'>((resolveAbort) => {
      if (this.isStopping(workflowContext)) {
        resolveAbort('stop_aborted');
        return;
      }
      if (!stopSignal) return;
      const onAbort = () => resolveAbort('stop_aborted');
      stopSignal.addEventListener('abort', onAbort, { once: true });
      cleanupStopListener = () => stopSignal.removeEventListener('abort', onAbort);
    });

    try {
      const runningNodePromises = new Set<Promise<unknown>>();

      // 迭代循环替代递归
      while (true) {
        // 1. 收到停止信号后立即清空待运行与待跳过队列，等待已启动节点自行收敛或由叶子 1s 兜底脱钩。
        if (this.isStopping(workflowContext)) {
          this.activeRunQueue.clear();
          this.skipNodeQueue.clear();
          if (runningNodePromises.size === 0) {
            break;
          }

          await Promise.race(runningNodePromises).catch((error) => {
            if (error instanceof Error) {
              logger.error('Workflow race error', { chatId: this.data.chatId, error });
            }
          });
          continue;
        }

        // 检查结束条件
        if (this.activeRunQueue.size === 0 && runningNodePromises.size === 0) {
          if (this.isDebugMode) {
            // 还没有可运行的入口时传播跳过状态，汇合节点才能在所有入边就绪后继续。
            if (this.skipNodeQueue.size > 0 && this.getDebugEntryNodeIds().length === 0) {
              await this.processSkipNodes();
              continue;
            } else {
              break;
            }
          }

          // 如果存在本轮新增暂停或尚未解决的兄弟 carryover 中断，冻结 skipNodeQueue 留待后续轮次合流处理。
          const hasPendingSuspension =
            this.suspendedPausedNodes.size > 0 || this.carryoverPausedNodes.size > 0;
          if (this.skipNodeQueue.size > 0 && !hasPendingSuspension) {
            await this.processSkipNodes();
            continue;
          } else {
            break;
          }
        }

        // 检查并发限制
        if (this.activeRunQueue.size === 0 || runningNodePromises.size >= this.maxConcurrency) {
          if (runningNodePromises.size > 0) {
            // 当上一个节点运行结束或收到停止信号时，立即进入下一轮检查。
            await Promise.race([
              Promise.race(runningNodePromises).catch((error) => {
                if (error instanceof Error) {
                  logger.error('Workflow race error', { chatId: this.data.chatId, error });
                }
              }),
              stopAbortPromise
            ]);
          } else {
            // 理论上不应出现此情况，防御性退回到让出进程
            await surrenderProcess();
          }
          continue;
        }

        // 处理下一个节点
        const nodeId = this.activeRunQueue.keys().next().value;
        const node = nodeId ? this.runtimeNodesMap.get(nodeId) : undefined;

        if (nodeId) {
          this.activeRunQueue.delete(nodeId);
        }

        if (node) {
          // 不再递归调用，异步执行节点（不等待完成）
          const nodePromise: Promise<unknown> = this.checkNodeCanRun(node)
            .catch((error) => {
              logger.error('Workflow node execution rejected unexpectedly', {
                ...getWorkflowSource(this.data.runningAppInfo),
                chatId: this.data.chatId,
                nodeId: node.nodeId,
                nodeName: node.name,
                error
              });
            })
            .finally(() => {
              runningNodePromises.delete(nodePromise);
            });
          runningNodePromises.add(nodePromise);
        }
      }
    } finally {
      cleanupStopListener?.();
      this.closed = true;
      this.resolve(this);
      this.processingActive = false;
    }
  }

  private addSkipNode(node: RuntimeNodeItemType, skippedNodeIdList: Set<string>) {
    // 保证一个node 只在queue里记录一次
    const skipNodeSkippedNodeIdList =
      this.skipNodeQueue.get(node.nodeId)?.skippedNodeIdList || new Set<string>();

    const concatSkippedNodeIdList = new Set([...skippedNodeIdList, ...skipNodeSkippedNodeIdList]);

    this.skipNodeQueue.set(node.nodeId, { node, skippedNodeIdList: concatSkippedNodeIdList });
  }

  // 迭代处理 skip 节点（每次只处理一个，然后返回主循环检查 active）
  private async processSkipNodes() {
    await surrenderProcess();
    const skipItem = this.skipNodeQueue.values().next().value;
    if (skipItem) {
      this.skipNodeQueue.delete(skipItem.node.nodeId);
      await this.checkNodeCanRun(skipItem.node, skipItem.skippedNodeIdList).catch((error) => {
        if (error instanceof Error) {
          logger.error('Workflow skip node run error', { error, nodeName: skipItem.node.name });
        }
      });
    }
  }

  /* ===== runtime ===== */
  /** 内联 MCP 在 ToolCall 可运行时才发现工具；并发入口共享同一次展开。 */
  private async prepareInlineMcpToolSets(nodeId: string) {
    const toolNodeIds = filterToolNodeIdByEdges({ nodeId, edges: this.data.runtimeEdges });
    await Promise.all(
      toolNodeIds.map(async (toolSetId) => {
        const toolSetNode = this.runtimeNodesMap.get(toolSetId);
        if (
          toolSetNode?.flowNodeType !== FlowNodeTypeEnum.toolSet ||
          toolSetNode.pluginId ||
          !toolSetNode.toolConfig?.mcpToolSet
        ) {
          return;
        }

        let expansion = this.inlineMcpExpansions.get(toolSetId);
        if (!expansion) {
          expansion = (async () => {
            const incomingEdges = this.data.runtimeEdges.filter(
              (edge) => edge.target === toolSetId
            );
            const nodes = await getInlineMcpToolSetRuntimeNodes({
              toolSetNode,
              resolveReference: (reference) =>
                getReferenceVariableValue({
                  value: reference,
                  nodesMap: this.runtimeNodesMap,
                  variables: getWorkflowContext().variableContext.toRuntimeRecord()
                })
            });

            // 只替换 selectedTools 子图；普通调度边未变化，保留已构建的队列索引。
            const index = this.data.runtimeNodes.indexOf(toolSetNode);
            this.data.runtimeNodes.splice(index, 1, ...nodes);
            this.runtimeNodesMap.delete(toolSetId);
            nodes.forEach((item) => this.runtimeNodesMap.set(item.nodeId, item));
            for (let i = this.data.runtimeEdges.length - 1; i >= 0; i--) {
              if (this.data.runtimeEdges[i].target === toolSetId) {
                this.data.runtimeEdges.splice(i, 1);
              }
            }
            this.data.runtimeEdges.push(
              ...incomingEdges.flatMap((edge) =>
                nodes.map((item) => ({
                  ...edge,
                  target: item.nodeId,
                  targetHandle: NodeOutputKeyEnum.selectedTools
                }))
              )
            );
            this.referenceGraph = undefined;
          })();
          this.inlineMcpExpansions.set(toolSetId, expansion);
        }
        await expansion;
      })
    );
  }

  private async nodeRunWithActive(
    node: RuntimeNodeItemType,
    options: { allowResumeScope: boolean }
  ): Promise<{
    node: RuntimeNodeItemType;
    runStatus: 'run';
    nodeResponseId: string;
    result: NodeResponseCompleteType;
  }> {
    const mode = this.isDebugMode ? 'test' : this.runtimeControl.mode;
    const stepMetricAttributes = {
      nodeType: node.flowNodeType,
      mode
    };
    // 每次节点执行独立保存观测状态，避免持久化后移除 responseData 导致业务失败被记为成功。
    let stepStatus: ReturnType<typeof getWorkflowStepStatus> = 'ok';

    const executeNode = async (stepSpan?: Span): Promise<WorkflowObservedStepResult> => {
      const priorPaused = this.dispatchedPausedNodes.get(node.nodeId);
      const answeringPromptType = this.checkpointContext.answeringInterrupt?.prompt.type;
      const isSubmitResume =
        this.checkpointContext.isResuming &&
        answeringPromptType !== undefined &&
        getInteractiveContinuationMode(answeringPromptType) === 'submit';
      const workflowContext = getWorkflowContext();
      const stepMemoContext = this.isDebugMode ? undefined : workflowContext.stepMemoContext;
      const activationIdx = stepMemoContext ? stepMemoContext.nextActivationIndex(node.nodeId) : 0;
      const memoKey = stepMemoContext
        ? buildStepMemoKey({
            scopePath: stepMemoContext.scopePath,
            nodeId: node.nodeId,
            activationIdx
          })
        : undefined;
      const nodeResponseId =
        isSubmitResume && priorPaused?.nodeResponseId
          ? priorPaused.nodeResponseId
          : stepMemoContext && memoKey
            ? buildDeterministicNodeResponseId({
                runId: stepMemoContext.runId,
                memoKey
              })
            : getNanoid();
      const startTime = Date.now();
      // get node running params
      const params = getWorkflowNodeRunParams({
        node,
        runtimeNodesMap: this.runtimeNodesMap,
        variableState: workflowContext.variableContext,
        chatConfig: this.data.chatConfig,
        isDebugMode: this.isDebugMode,
        getReferenceGraph: () =>
          (this.referenceGraph ??= createRuntimeReferenceGraph({
            runtimeEdges: this.data.runtimeEdges,
            runtimeNodesMap: this.runtimeNodesMap
          }))
      });
      const memoPolicyTarget = {
        flowNodeType: node.flowNodeType,
        ...(node.pluginId ? { pluginId: node.pluginId } : {})
      };
      const nodeMemoEligible = Boolean(
        stepMemoContext &&
        memoKey &&
        !options.allowResumeScope &&
        shouldMemoizeNode(memoPolicyTarget)
      );
      let httpPreResolveError: unknown;
      let digestParams: Record<string, unknown> = params;
      if (nodeMemoEligible && node.flowNodeType === FlowNodeTypeEnum.httpRequest468) {
        try {
          digestParams = resolveHttp468DigestParams({
            runningAppInfo: this.data.runningAppInfo,
            chatId: this.data.chatId,
            responseChatItemId: this.data.responseChatItemId,
            histories: this.data.histories,
            runtimeNodesMap: this.runtimeNodesMap,
            variableState: workflowContext.variableContext,
            params
          });
        } catch (err) {
          // 模板或密钥解析错误延后到节点统一 try/catch 边界处理，确保 catchError 分支照常触发且不外发 HTTP 请求。
          httpPreResolveError = err;
        }
      }
      const inputDigest =
        nodeMemoEligible && httpPreResolveError === undefined
          ? computeNodeInputDigest({
              flowNodeType: node.flowNodeType,
              nodeId: node.nodeId,
              params: digestParams,
              normalizeString: (raw) => workflowContext.fileContext.getIdentity(raw) ?? raw
            })
          : undefined;
      const memoLookup =
        nodeMemoEligible && stepMemoContext && memoKey && inputDigest
          ? await stepMemoContext.lookupMemo({
              memoKey,
              inputDigest,
              flowNodeType: node.flowNodeType,
              ...(node.pluginId ? { pluginId: node.pluginId } : {})
            })
          : { status: 'miss' as const };
      if (memoLookup.status === 'drift_recompute' && stepMemoContext) {
        stepMemoContext.unmarkPersistedResponseId(nodeResponseId);
      }

      // 阶段二备忘命中短路：跳过上游调用、不发 SSE，复用原结果与原带确定性 dedupeKey 的计费明细（DB 唯一索引保零重扣并补齐容器子队列账单）。
      if (memoLookup.status === 'hit') {
        const restoredPayload = memoLookup.payload;
        if (restoredPayload.usages && restoredPayload.usages.length > 0) {
          this.usagePush(cloneDeep(restoredPayload.usages));
        }
        const restoredNodeSummary = createNodeSummary();
        if (restoredPayload.nodeSummary) {
          restoredNodeSummary.mergeNodeSummary(restoredPayload.nodeSummary);
        }
        const restoredNodeResponse: ChatHistoryItemResType | undefined =
          restoredPayload.nodeResponse
            ? {
                ...cloneDeep(restoredPayload.nodeResponse),
                id: nodeResponseId,
                ...(this.data.nodeResponseParentId
                  ? { parentId: this.data.nodeResponseParentId }
                  : {}),
                nodeId: node.nodeId
              }
            : undefined;
        const persistedRestoredResponses = restoredNodeResponse
          ? await workflowContext.nodeResponseSink.publish([
              { response: restoredNodeResponse, emit: false }
            ])
          : [];
        const restoredResponseForQueue = restoredNodeResponse
          ? persistedRestoredResponses.find((item) => item.id === restoredNodeResponse.id) ||
            restoredNodeResponse
          : undefined;
        const shouldDropPersisted = workflowContext.nodeResponseSink.hasOutput;
        const restoredData = restoredPayload.data ? cloneDeep(restoredPayload.data) : undefined;
        if (restoredData && !restoredPayload.error) {
          node.outputs.forEach((item) => {
            if (!item.required) return;
            if (restoredData[item.key] !== undefined) return;
            restoredData[item.key] = valueTypeFormat({
              value: item.defaultValue,
              valueType: item.valueType
            });
          });
        }
        if (stepSpan) {
          stepSpan.setStatus({ code: SpanStatusCode.OK });
        }
        return {
          node,
          runStatus: 'run',
          nodeResponseId,
          result: {
            ...(restoredData !== undefined ? { data: restoredData } : {}),
            ...(restoredPayload.error !== undefined
              ? { error: cloneDeep(restoredPayload.error) }
              : {}),
            ...(restoredPayload.skipHandleId
              ? { [DispatchNodeResponseKeyEnum.skipHandleId]: [...restoredPayload.skipHandleId] }
              : {}),
            ...(restoredPayload.answerText !== undefined
              ? { [DispatchNodeResponseKeyEnum.answerText]: restoredPayload.answerText }
              : {}),
            ...(restoredPayload.reasoningText !== undefined
              ? { [DispatchNodeResponseKeyEnum.reasoningText]: restoredPayload.reasoningText }
              : {}),
            ...(restoredPayload.assistantResponses !== undefined
              ? {
                  [DispatchNodeResponseKeyEnum.assistantResponses]: cloneDeep(
                    restoredPayload.assistantResponses
                  )
                }
              : {}),
            ...(restoredPayload.toolResponse !== undefined
              ? {
                  [DispatchNodeResponseKeyEnum.toolResponse]: cloneDeep(
                    restoredPayload.toolResponse
                  )
                }
              : {}),
            ...(restoredPayload.customFeedbacks
              ? {
                  [DispatchNodeResponseKeyEnum.customFeedbacks]: [
                    ...restoredPayload.customFeedbacks
                  ]
                }
              : {}),
            ...(restoredPayload.system_memories
              ? {
                  [DispatchNodeResponseKeyEnum.memories]: cloneDeep(restoredPayload.system_memories)
                }
              : {}),
            workflowRuntimeSummary: mergeWorkflowRuntimeSummary({
              nodeSummary: restoredNodeSummary
            }),
            ...(shouldDropPersisted
              ? { [DispatchNodeResponseKeyEnum.nodeResponse]: undefined }
              : { [DispatchNodeResponseKeyEnum.nodeResponse]: restoredResponseForQueue })
          }
        };
      }

      // push run status messages
      if (node.showStatus && !isInsideToolCall(this.runtimeControl)) {
        workflowContext.workflowStreamResponse?.(workflowSseEvent.flowNodeStatus(node.name));
      }
      const nodeSummary = createNodeSummary();
      // 为当前节点建立独立的子调度器追踪器与脱钩闸门：
      // 仅当本节点无活跃子调度器（即叶子节点）时受 1s 停止兜底保护；超时仅脱钩本节点，不影响其他并发兄弟节点。
      let nodeDetached = false;
      let nodeEmittedVisibleStream = false;
      const nodeChildTracker = createStopChildSchedulerTracker();
      const parentStreamResponse = workflowContext.workflowStreamResponse;
      const gatedNodeStreamResponse: WorkflowResponseType | undefined = parentStreamResponse
        ? (eventParams) => {
            if (nodeDetached || this.closed) return;
            if (!nodeEmittedVisibleStream && isVisibleWorkflowSseEvent(eventParams)) {
              nodeEmittedVisibleStream = true;
            }
            parentStreamResponse(eventParams);
          }
        : undefined;
      const nodeResponseActivity = createWorkflowNodeResponseActivity();
      const gatedNodeResponseSink = workflowContext.nodeResponseSink.getChildContext({
        activity: nodeResponseActivity,
        isBlocked: () => nodeDetached || this.closed
      });
      // 为节点派生独立断点作用域：仅允许本轮显式恢复的 mid_node 节点读取旧断点，
      // pre_execute（paymentPause）、下游新节点及循环回连二次重入均通过 bypass 彻底隔离。
      const nodeCheckpointContext = this.checkpointContext.forkScope(node.nodeId, {
        bypass: this.checkpointContext.isResuming && !options.allowResumeScope
      });
      const nodeStepMemoContext = stepMemoContext?.forkScope(
        activationIdx > 0 ? `${node.nodeId}#${activationIdx}` : node.nodeId
      );
      // 旧实现通过节点 props 捕获预算；现在由节点 Context 保留同一时机的快照。
      // Debug 队列只控制当前层，节点启动的子流程仍按 test 模式执行。
      const nodeContext = workflowContext.getChildContext({
        runtimeControl: {
          ...this.runtimeControl,
          mode
        },
        stopSignal: this.stopSignal,
        childSchedulerTracker: nodeChildTracker,
        workflowStreamResponse: gatedNodeStreamResponse,
        nodeResponseSink: gatedNodeResponseSink,
        checkpointContext: nodeCheckpointContext,
        ...(nodeStepMemoContext ? { stepMemoContext: nodeStepMemoContext } : {})
      });
      const nodeUsage = { inputTokens: 0, outputTokens: 0 };
      const nodeCapturedUsages: (ChatNodeUsageType & { dedupeKey: string })[] = [];
      let usageItemIdx = 0;
      const usageDedupeEpoch = stepMemoContext?.epoch ?? 1;
      // 正向选择节点业务输入，禁止入口配置、Queue 闭包和旧依赖随对象展开进入 callback。
      // 图引用仍遵循现有运行协议；Agent 准备动作是实际业务输入，必须显式保留。
      const dispatchData: ModuleDispatchProps<Record<string, any>> = {
        lang: this.data.lang,
        requestOrigin: this.data.requestOrigin,
        timezone: this.data.timezone,
        externalProvider: this.data.externalProvider,
        runningAppInfo: this.data.runningAppInfo,
        runningUserInfo: this.data.runningUserInfo,
        uid: this.data.uid,
        chatId: this.data.chatId,
        responseChatItemId: this.data.responseChatItemId,
        query: this.data.query,
        chatConfig: this.data.chatConfig,
        stream: this.data.stream,
        usageId: this.data.usageId,
        agentSandboxPrepareActions: this.data.agentSandboxPrepareActions,
        usagePush: (usages) => {
          const accumulateTokens = (items: ChatNodeUsageType[]) => {
            items.forEach((item) => {
              nodeUsage.inputTokens += item.inputTokens ?? 0;
              nodeUsage.outputTokens += item.outputTokens ?? 0;
            });
          };
          if (stepMemoContext && memoKey) {
            const taggedUsages = usages.map((item) => {
              const currentItemIdx = usageItemIdx++;
              const trimmedKey = item.dedupeKey?.trim();
              return {
                ...item,
                dedupeKey:
                  trimmedKey ||
                  buildUsageItemDedupeKey({
                    runId: stepMemoContext.runId,
                    epoch: usageDedupeEpoch,
                    scopePath: stepMemoContext.scopePath,
                    nodeId: node.nodeId,
                    activationIdx,
                    itemIdx: currentItemIdx
                  })
              };
            });
            accumulateTokens(taggedUsages);
            if (nodeMemoEligible) {
              nodeCapturedUsages.push(...taggedUsages);
            }
            this.usagePush(taggedUsages);
            return;
          }
          accumulateTokens(usages);
          this.usagePush(usages);
        },
        nodeSummary,
        histories: this.data.histories,
        retainDatasetCite: this.data.retainDatasetCite,
        node,
        runtimeNodes: this.data.runtimeNodes,
        runtimeNodesMap: this.runtimeNodesMap,
        runtimeEdges: this.data.runtimeEdges,
        params,
        ...(this.isDebugMode && { isDebugMode: true }),
        nodeResponseParentId: nodeResponseId
      };

      // run module
      const collectedModerationRecords: NodeModerationRecordType[] = [];
      let detachedByStopGrace = false;
      const tracksNonIdempotentWrite = Boolean(
        stepMemoContext &&
        memoLookup.status !== 'drift_abort' &&
        shouldTrackInFlightNonIdempotentWrite(memoPolicyTarget)
      );
      const dispatchRes: NodeResponseType = await (async (): Promise<NodeResponseType> => {
        if (callbackMap[node.flowNodeType]) {
          const targetEdges = this.edgeIndex.bySource.get(node.nodeId) || [];
          const errorHandleId = getHandleId({
            nodeId: node.nodeId,
            type: 'source_catch',
            key: 'right'
          });

          // 外部写/有状态循环节点跨代次入参漂移或溢出载荷缺失时 fail-closed，严禁盲目重放外部副作用。
          if (memoLookup.status === 'drift_abort') {
            const driftError = new StepMemoInputDriftError({
              memoKey: memoKey!,
              flowNodeType: node.flowNodeType
            });
            const errorText = getErrText(driftError);
            let skipHandleId = targetEdges.map((item) => item.sourceHandle);
            if (node.catchError) {
              skipHandleId = skipHandleId.filter((item) => item !== errorHandleId);
            }
            return {
              rawError: driftError,
              error: { [NodeOutputKeyEnum.errorText]: errorText },
              [DispatchNodeResponseKeyEnum.nodeResponse]: {
                errorText,
                ...(node.catchError ? { errorCaptured: true } : {})
              },
              [DispatchNodeResponseKeyEnum.skipHandleId]: skipHandleId
            };
          }

          try {
            if (httpPreResolveError !== undefined) {
              throw httpPreResolveError;
            }
            if (tracksNonIdempotentWrite) {
              await stepMemoContext!.enterNonIdempotentWrite();
            }
            const raceResult = await raceWithLeafStopGrace({
              task: async () => {
                if (node.flowNodeType === FlowNodeTypeEnum.toolCall) {
                  await this.prepareInlineMcpToolSets(node.nodeId);
                }
                return await runWithNodeModerationContext(
                  collectedModerationRecords,
                  async () =>
                    (await runWithContext(nodeContext, () =>
                      callbackMap[node.flowNodeType](dispatchData)
                    )) as NodeResponseType
                );
              },
              stopSignal: this.stopSignal,
              checkIsStopping: workflowContext.checkIsStopping,
              childTracker: nodeChildTracker,
              graceMs: this.leafStopGraceMs
            });
            if (raceResult.status === 'detached') {
              nodeDetached = true;
              detachedByStopGrace = true;
              logger.warn('Workflow leaf node stop grace timeout reached, detaching node', {
                ...getWorkflowSource(this.data.runningAppInfo),
                chatId: this.data.chatId,
                nodeId: node.nodeId,
                nodeName: node.name,
                leafStopGraceMs: this.leafStopGraceMs
              });
              return {};
            }
            const result = raceResult.value;
            // 原始异常缺少故障详情时补展示文本；错误分支的数据不参与异常判定。
            // 若节点未返回外层 responseData 且已在当前层发布可见错误响应（如平铺对话 Agent 的主模型调用失败），不再重复合成空壳节点响应。
            if (
              Object.hasOwn(result, 'rawError') &&
              result.responseData?.error === undefined &&
              result.responseData?.errorText === undefined &&
              (result.responseData !== undefined || !nodeResponseActivity.hasPublishedErrorResponse)
            ) {
              result.responseData = {
                ...result.responseData,
                // 列表预览投影与分享树裁剪只保留轻量的 errorText，调度层统一写 errorText，不再写历史兼容字段 error。
                errorText: getErrText(result.rawError)
              };
            }

            // error 是错误分支的数据记录；主动选该分支不代表出现了系统异常。
            if (result.error) {
              // Run error and not catch error, skip all edges
              if (!node.catchError) {
                return {
                  ...result,
                  [DispatchNodeResponseKeyEnum.skipHandleId]: targetEdges.map(
                    (item) => item.sourceHandle
                  )
                };
              }

              // Catch error, skip unError handle
              const skipHandleIds = targetEdges
                .filter((item) => item.sourceHandle !== errorHandleId)
                .map((item) => item.sourceHandle);

              return {
                ...result,
                ...(result[DispatchNodeResponseKeyEnum.nodeResponse]
                  ? {
                      [DispatchNodeResponseKeyEnum.nodeResponse]: {
                        ...result[DispatchNodeResponseKeyEnum.nodeResponse],
                        errorCaptured: true
                      }
                    }
                  : {}),
                [DispatchNodeResponseKeyEnum.skipHandleId]: result[
                  DispatchNodeResponseKeyEnum.skipHandleId
                ]
                  ? [...result[DispatchNodeResponseKeyEnum.skipHandleId], ...skipHandleIds].filter(
                      Boolean
                    )
                  : skipHandleIds
              };
            }

            // Not error
            const errorHandle =
              targetEdges.find((item) => item.sourceHandle === errorHandleId)?.sourceHandle || '';

            return {
              ...result,
              [DispatchNodeResponseKeyEnum.skipHandleId]: (result[
                DispatchNodeResponseKeyEnum.skipHandleId
              ]
                ? [...result[DispatchNodeResponseKeyEnum.skipHandleId], errorHandle]
                : [errorHandle]
              ).filter(Boolean)
            };
          } catch (error) {
            const errorText = getErrText(error);
            // Skip all edges and return error
            let skipHandleId = targetEdges.map((item) => item.sourceHandle);
            if (node.catchError) {
              skipHandleId = skipHandleId.filter((item) => item !== errorHandleId);
            }

            return {
              rawError: error,
              error: { [NodeOutputKeyEnum.errorText]: errorText },
              ...(!nodeResponseActivity.hasPublishedErrorResponse
                ? {
                    [DispatchNodeResponseKeyEnum.nodeResponse]: {
                      // 列表预览投影与分享树裁剪只保留轻量的 errorText，调度层统一写 errorText，不再写历史兼容字段 error。
                      errorText,
                      ...(node.catchError ? { errorCaptured: true } : {})
                    }
                  }
                : {}),
              [DispatchNodeResponseKeyEnum.skipHandleId]: skipHandleId
            };
          }
        }
        return {};
      })();

      // 队列已关闭后，迟到节点不再发布响应或汇总指标。
      if (this.closed) {
        return {
          node,
          runStatus: 'run',
          nodeResponseId,
          result: {}
        };
      }

      // 叶子节点在停止宽限期（1s）超时后单点脱钩：丢弃其迟到返回值，补记 finishReason='close' 的轻量运行详情。
      if (detachedByStopGrace) {
        const detachedNodeResponse: ChatHistoryItemResType = {
          moduleName: node.name,
          moduleType: node.flowNodeType,
          moduleLogo: node.avatar,
          id: nodeResponseId,
          ...(this.data.nodeResponseParentId ? { parentId: this.data.nodeResponseParentId } : {}),
          nodeId: node.nodeId,
          runningTime: +((Date.now() - startTime) / 1000).toFixed(2),
          finishReason: 'close'
        };
        const persistedDetached = await workflowContext.nodeResponseSink.publish([
          { response: detachedNodeResponse }
        ]);
        const detachedForQueue =
          persistedDetached.find((item) => item.id === detachedNodeResponse.id) ??
          detachedNodeResponse;
        const shouldDropPersisted = workflowContext.nodeResponseSink.hasOutput;
        if (stepSpan) {
          stepSpan.setStatus({ code: SpanStatusCode.OK });
        }
        return {
          node,
          runStatus: 'run',
          nodeResponseId,
          result: {
            ...(shouldDropPersisted
              ? {}
              : { [DispatchNodeResponseKeyEnum.nodeResponse]: detachedForQueue })
          }
        };
      }

      // 出口统一裁决：先保证前序内容审核阻断不被停止掩盖，再清理用户停止引发的中断错误与分支标记，
      // 停止态下不触发新的工具结果外网审核并直接丢弃未审工具返回。
      const isStoppingNow = this.isStopping(workflowContext);
      const preModerationErrorCandidate = getErrText(
        dispatchRes.rawError ??
          dispatchRes.error?.[NodeOutputKeyEnum.errorText] ??
          dispatchRes[DispatchNodeResponseKeyEnum.nodeResponse]?.errorText ??
          dispatchRes[DispatchNodeResponseKeyEnum.nodeResponse]?.error,
        ''
      );
      const hasModerationRecordBlock = collectedModerationRecords.some(
        (item) => item.actionTaken === ModerationActionEnum.block
      );
      const hasDirectModerationBlock =
        hasModerationRecordBlock || isModerationBlockErrorMessage(preModerationErrorCandidate);
      const hasModerationBlockError = nodeSummary.hasModerationBlock || hasDirectModerationBlock;

      if (isStoppingNow && !hasModerationBlockError) {
        delete dispatchRes.rawError;
        delete dispatchRes.error;
        delete dispatchRes[DispatchNodeResponseKeyEnum.skipHandleId];
        const stoppingNodeResponse = dispatchRes[DispatchNodeResponseKeyEnum.nodeResponse];
        if (stoppingNodeResponse) {
          const {
            error: _err,
            errorText: _errText,
            errorCaptured: _captured,
            ...restNodeResponse
          } = stoppingNodeResponse;
          dispatchRes[DispatchNodeResponseKeyEnum.nodeResponse] = {
            ...restNodeResponse,
            finishReason: restNodeResponse.finishReason ?? 'close'
          };
        }
      }

      // 工具调用子流程内若节点命中内容审核或产出敏感工具返回值，不将其作为工作流错误上报，
      // 而是隐藏原始敏感值并转为统一工具审核占位文本交由上层 Agent Loop 继续推理。
      if (isInsideToolCall(this.runtimeControl)) {
        const preCheckNodeResponse = dispatchRes[DispatchNodeResponseKeyEnum.nodeResponse];
        const applyModeratedToolResult = () => {
          dispatchRes[DispatchNodeResponseKeyEnum.toolResponse] = MODERATION_BLOCKED_REPLACE_TEXT;
          dispatchRes[DispatchNodeResponseKeyEnum.assistantResponses] = undefined;
          dispatchRes[DispatchNodeResponseKeyEnum.answerText] = undefined;
          dispatchRes[DispatchNodeResponseKeyEnum.reasoningText] = undefined;
          // 当前层已发布可见错误响应且无外层 nodeResponse 时，不额外虚构空壳 toolRes 响应。
          if (
            preCheckNodeResponse !== undefined ||
            !nodeResponseActivity.hasPublishedErrorResponse
          ) {
            dispatchRes[DispatchNodeResponseKeyEnum.nodeResponse] =
              sanitizeModeratedToolNodeResponse(
                (preCheckNodeResponse ?? {}) as ChatHistoryItemResType
              );
          }
          nodeSummary.mergeNodeSummary({
            hasModerationBlock: true,
            hasToolResultModerated: true
          });
        };

        if (!node.catchError && hasDirectModerationBlock) {
          delete dispatchRes.rawError;
          delete dispatchRes.error;
          applyModeratedToolResult();
        } else if (isStoppingNow) {
          // 停止态下不再发起外部工具结果审核，直接丢弃同步工具结果（已流出的 answerText 仍保留）。
          delete dispatchRes[DispatchNodeResponseKeyEnum.toolResponse];
        } else if (!dispatchRes.error && !nodeSummary.hasToolResultModerated) {
          const rawToolOut =
            dispatchRes[DispatchNodeResponseKeyEnum.toolResponse] ??
            (node.flowNodeType === FlowNodeTypeEnum.pluginOutput
              ? preCheckNodeResponse?.pluginOutput
              : undefined);
          const hasNonEmptyToolOut =
            rawToolOut !== undefined &&
            rawToolOut !== null &&
            rawToolOut !== '' &&
            (!Array.isArray(rawToolOut) || rawToolOut.length > 0) &&
            (typeof rawToolOut !== 'object' ||
              Array.isArray(rawToolOut) ||
              Object.keys(rawToolOut).length > 0);

          if (hasNonEmptyToolOut) {
            const candidateText =
              typeof rawToolOut === 'string' ? rawToolOut : JSON.stringify(rawToolOut);
            const moderatedText = await runWithNodeModerationContext(
              collectedModerationRecords,
              () =>
                checkToolResultModeration({
                  response: candidateText,
                  context: getDispatchModerationContext(dispatchData),
                  signal: this.stopSignal
                })
            );
            if (this.isStopping(workflowContext)) {
              delete dispatchRes[DispatchNodeResponseKeyEnum.toolResponse];
            } else if (moderatedText !== candidateText) {
              applyModeratedToolResult();
            } else {
              nodeSummary.mergeNodeSummary({
                hasToolResultModerated: true
              });
            }
          }
        }
      }

      if (this.closed) {
        return {
          node,
          runStatus: 'run',
          nodeResponseId,
          result: {}
        };
      }

      const rawNodeResponse = dispatchRes[DispatchNodeResponseKeyEnum.nodeResponse];
      const nodeResponse =
        !rawNodeResponse && collectedModerationRecords.length > 0 ? {} : rawNodeResponse;
      const mergedModerationRecords = [
        ...(nodeResponse?.moderationRecords ?? []),
        ...collectedModerationRecords
      ];
      const nodeResponsesForWrite: ChatHistoryItemResType[] = [];
      const currentNodeChildResponseCount = getNodeResponseChildResponseCount(
        nodeResponse?.childrenResponses as ChatHistoryItemResType[] | undefined
      );
      // format response data. Add modulename and module type
      const formatCurrentNodeResponse: ChatHistoryItemResType | undefined = (() => {
        if (!nodeResponse) return undefined;
        const val = {
          moduleName: node.name,
          moduleType: node.flowNodeType,
          moduleLogo: node.avatar,
          ...nodeResponse,
          // 工具类型也能作为画布普通节点执行，不能仅凭类型把错误当成模型可恢复的工具结果。
          ...(node.flowNodeType === FlowNodeTypeEnum.tool ||
          node.flowNodeType === FlowNodeTypeEnum.toolSet
            ? { isToolCall: isInsideToolCall(this.runtimeControl) }
            : {}),
          ...(mergedModerationRecords.length > 0
            ? { moderationRecords: mergedModerationRecords }
            : {}),
          ...(nodeResponse?.childResponseCount === undefined &&
          currentNodeChildResponseCount !== undefined
            ? { childResponseCount: currentNodeChildResponseCount }
            : {}),
          id: nodeResponseId,
          ...(this.data.nodeResponseParentId ? { parentId: this.data.nodeResponseParentId } : {}),
          nodeId: node.nodeId,
          runningTime: +((Date.now() - startTime) / 1000).toFixed(2)
        };
        nodeResponsesForWrite.push(val);
        return val;
      })();
      stepStatus = getWorkflowStepStatus({
        node,
        runStatus: 'run',
        nodeResponseId,
        result: {
          ...dispatchRes,
          [DispatchNodeResponseKeyEnum.nodeResponse]: formatCurrentNodeResponse
        }
      });
      const currentNodeError =
        formatCurrentNodeResponse?.errorText ?? formatCurrentNodeResponse?.error;

      // Queue 只合并 callback 主动贡献的增量；所有 nodeResponse
      // 均交给当前 workflow 的 sink scope 统一提取 summary。
      const mergedWorkflowRuntimeSummary = mergeWorkflowRuntimeSummary({
        nodeSummary
      });

      // 成功和失败 response 使用同一条链路：sink scope 先统计，
      // 再由请求级 sink 统一写库、发布 V2 SSE 并执行 Share 字段裁剪。
      const { nodeResponseSink } = getWorkflowContext();
      const persistedNodeResponses = await nodeResponseSink.publish(
        nodeResponsesForWrite.map((response) => ({
          // 每个实际写入的节点响应都要实时发布。父子关系通过 parentId 表达；
          // dataset 等内部明细如果没有独立 publish，则随父响应的 childrenResponses 一次性发布。
          response
        }))
      );
      const formatResponseDataForQueue = formatCurrentNodeResponse
        ? persistedNodeResponses.find((item) => item.id === formatCurrentNodeResponse.id) ||
          formatCurrentNodeResponse
        : undefined;
      // summary-only scope 也会存在于无 sink 的直接 runWorkflow 调用中；只有真实共享
      // writer/output 已接管响应时，才从 queue 返回值中移除当前响应。
      const shouldDropPersistedNodeResponses = nodeResponseSink.hasOutput;

      // 仅成功节点补齐默认值；商业插件等业务失败可能只有错误详情，没有原始异常。
      if (
        dispatchRes.data &&
        !dispatchRes.error &&
        stepStatus === 'ok' &&
        !this.isStopping(workflowContext)
      ) {
        node.outputs.forEach((item) => {
          if (!item.required) return;
          if (dispatchRes.data?.[item.key] !== undefined) return;
          dispatchRes.data![item.key] = valueTypeFormat({
            value: item.defaultValue,
            valueType: item.valueType
          });
        });
      }

      // 阶段二节点备忘追加与外部写闸门清零：仅对未停止、未挂起、未吐可见流且执行成功的应备忘节点落库；
      // 外部写/有状态循环节点严格保证先成功落备忘再清 `inFlightNonIdempotentWrite`。
      const canSaveMemo = Boolean(
        nodeMemoEligible &&
        stepMemoContext &&
        memoKey &&
        inputDigest &&
        !this.closed &&
        !detachedByStopGrace &&
        !isStoppingNow &&
        !this.isStopping(workflowContext) &&
        !dispatchRes[DispatchNodeResponseKeyEnum.interactive] &&
        !dispatchRes.rawError &&
        !dispatchRes.error &&
        stepStatus === 'ok' &&
        !nodeEmittedVisibleStream
      );
      if (canSaveMemo) {
        const memoSaved = await stepMemoContext!.saveMemo({
          memoKey: memoKey!,
          inputDigest: inputDigest!,
          nodeResponseId,
          payload: {
            ...(dispatchRes.data !== undefined ? { data: dispatchRes.data } : {}),
            ...(dispatchRes[DispatchNodeResponseKeyEnum.skipHandleId]
              ? { skipHandleId: dispatchRes[DispatchNodeResponseKeyEnum.skipHandleId] }
              : {}),
            ...(dispatchRes[DispatchNodeResponseKeyEnum.answerText] !== undefined
              ? { answerText: dispatchRes[DispatchNodeResponseKeyEnum.answerText] }
              : {}),
            ...(dispatchRes[DispatchNodeResponseKeyEnum.reasoningText] !== undefined
              ? { reasoningText: dispatchRes[DispatchNodeResponseKeyEnum.reasoningText] }
              : {}),
            ...(dispatchRes[DispatchNodeResponseKeyEnum.assistantResponses] !== undefined
              ? {
                  assistantResponses: dispatchRes[DispatchNodeResponseKeyEnum.assistantResponses]
                }
              : {}),
            ...(dispatchRes[DispatchNodeResponseKeyEnum.toolResponse] !== undefined
              ? { toolResponse: dispatchRes[DispatchNodeResponseKeyEnum.toolResponse] }
              : {}),
            ...(dispatchRes[DispatchNodeResponseKeyEnum.customFeedbacks]
              ? { customFeedbacks: dispatchRes[DispatchNodeResponseKeyEnum.customFeedbacks] }
              : {}),
            ...(dispatchRes[DispatchNodeResponseKeyEnum.memories]
              ? { system_memories: dispatchRes[DispatchNodeResponseKeyEnum.memories] }
              : {}),
            ...(formatCurrentNodeResponse ? { nodeResponse: formatCurrentNodeResponse } : {}),
            nodeSummary: {
              ...(nodeSummary.llmInputTokens ? { llmInputTokens: nodeSummary.llmInputTokens } : {}),
              ...(nodeSummary.llmOutputTokens
                ? { llmOutputTokens: nodeSummary.llmOutputTokens }
                : {}),
              ...(nodeSummary.totalPoints ? { totalPoints: nodeSummary.totalPoints } : {}),
              ...(nodeSummary.citeCollectionIds && nodeSummary.citeCollectionIds.length > 0
                ? { citeCollectionIds: nodeSummary.citeCollectionIds }
                : {}),
              ...(nodeSummary.hasModerationBlock ? { hasModerationBlock: true } : {}),
              ...(nodeSummary.hasToolResultModerated ? { hasToolResultModerated: true } : {})
            },
            ...(nodeCapturedUsages.length > 0 ? { usages: nodeCapturedUsages } : {})
          }
        });
        if (tracksNonIdempotentWrite && memoSaved) {
          await stepMemoContext!.leaveNonIdempotentWrite();
        }
      }

      onWorkflowNodeEnd({
        isRootRuntime: this.isRootRuntime,
        mode,
        nodeType: node.flowNodeType,
        input: params,
        output: dispatchRes.data,
        response: formatCurrentNodeResponse,
        // agent 等节点的自身响应不带 token，用本次节点执行期间收到的 usage 兜底。
        usage: nodeUsage
      });

      // 与指标共用 stepStatus 三态口径：系统异常记 ERROR，正常记 OK，user_error 保持 UNSET 避免污染告警。
      if (stepSpan) {
        if (stepStatus === 'error') {
          stepSpan.setAttribute('fastgpt.workflow.step.error', true);
          stepSpan.setStatus({
            code: SpanStatusCode.ERROR,
            message: String(currentNodeError ?? preModerationErrorCandidate)
          });
        } else if (stepStatus === 'ok') {
          stepSpan.setStatus({ code: SpanStatusCode.OK });
        }
      }

      // 统一日志只读取节点返回的原始 Error；responseData 的文本仅用于展示和流程控制。
      if (dispatchRes.rawError instanceof Error) {
        logger.warn('Workflow node returned error', { error: dispatchRes.rawError });
      }

      if (stepSpan && formatCurrentNodeResponse?.runningTime !== undefined) {
        stepSpan.setAttribute(
          'fastgpt.workflow.step.running_time_seconds',
          formatCurrentNodeResponse.runningTime
        );
      }

      // 兼容旧 callback 的运行时返回值，但不让旧的 nodeSummary 重新进入结果边界；
      // 当前 queue 只信任本次执行期间写入的 collector。
      const { nodeSummary: _ignoredCallbackNodeSummary, ...dispatchResponse } =
        dispatchRes as NodeResponseType & { nodeSummary?: unknown };

      return {
        node,
        runStatus: 'run',
        nodeResponseId,
        result: {
          ...dispatchResponse,
          // 当前层 response 已由 sink scope 写入共享 summary；这里只把 callback
          // 的显式增量交给 queue，避免 response token/control 重复累计。
          workflowRuntimeSummary: mergedWorkflowRuntimeSummary,
          ...(shouldDropPersistedNodeResponses
            ? {
                [DispatchNodeResponseKeyEnum.nodeResponse]: undefined
              }
            : {
                [DispatchNodeResponseKeyEnum.nodeResponse]: formatResponseDataForQueue
              })
        }
      };
    };

    if (shouldTraceWorkflowStep(node.flowNodeType)) {
      return observeWorkflowStep({
        attributes: stepMetricAttributes,
        fn: () => {
          onWorkflowNodeStart({
            isRootRuntime: this.isRootRuntime,
            mode,
            appId: String(this.data.runningAppInfo.sourceId),
            nodeId: node.nodeId,
            nodeName: node.name
          });
          return withActiveSpan(
            {
              name: 'workflow.step',
              tracerName: 'fastgpt.workflow',
              attributes: {
                'fastgpt.workflow.node.type': node.flowNodeType,
                'fastgpt.workflow.mode': mode
              }
            },
            async (stepSpan) => executeNode(stepSpan)
          );
        },
        options: {
          getStatus: () => stepStatus
        }
      });
    }

    return observeWorkflowStep({
      attributes: stepMetricAttributes,
      fn: async () => {
        const stepStartedAt = Date.now();
        addWorkflowStepEvent({
          eventName: 'workflow.step.start',
          nodeType: node.flowNodeType,
          mode
        });

        try {
          const result = await executeNode();

          addWorkflowStepEvent({
            eventName: 'workflow.step.end',
            nodeType: node.flowNodeType,
            mode,
            status: stepStatus,
            durationMs: Date.now() - stepStartedAt
          });

          return result;
        } catch (error) {
          addWorkflowStepEvent({
            eventName: 'workflow.step.end',
            nodeType: node.flowNodeType,
            mode,
            status: isUserConfigError(error) ? 'user_error' : 'error',
            durationMs: Date.now() - stepStartedAt
          });
          throw error;
        }
      },
      options: {
        getStatus: () => stepStatus
      }
    });
  }
  private nodeRunWithSkip(node: RuntimeNodeItemType): {
    node: RuntimeNodeItemType;
    runStatus: 'skip';
    result: NodeResponseCompleteType;
  } {
    // Set target edges status to skipped
    const targetEdges = this.data.runtimeEdges.filter((item) => item.source === node.nodeId);

    return {
      node,
      runStatus: 'skip',
      result: {
        [DispatchNodeResponseKeyEnum.skipHandleId]: targetEdges.map((item) => item.sourceHandle)
      }
    };
  }
  private async checkTeamBlance(): Promise<NodeResponseCompleteType | undefined> {
    try {
      await checkTeamAIPoints(this.data.runningUserInfo.teamId);
    } catch (error) {
      // Next time you enter the system, you will still start from the current node(Current check team blance node).
      if (error === TeamErrEnum.aiPointsNotEnough) {
        return {
          [DispatchNodeResponseKeyEnum.interactive]: {
            type: 'paymentPause',
            params: {
              description: i18nT('chat:balance_not_enough_pause')
            }
          }
        };
      }
    }
  }
  /* Check node run/skip or wait */
  private async checkNodeCanRun(node: RuntimeNodeItemType, skippedNodeIdList = new Set<string>()) {
    /* Store special response field  */
    const pushStore = ({
      answerText,
      reasoningText,
      workflowRuntimeSummary,
      toolResponse,
      assistantResponses,
      rewriteHistories,
      runTimes = 1,
      system_memories: newMemories,
      customFeedbacks
    }: NodeResponseCompleteType) => {
      // Add run times
      this.workflowRunTimes += runTimes;

      if (newMemories) {
        this.memoryContext.merge(newMemories);
      }

      if (workflowRuntimeSummary) {
        Object.assign(
          this.workflowRuntimeSummary,
          mergeWorkflowRuntimeSummary({
            currentSummary: this.workflowRuntimeSummary,
            workflowRuntimeSummary
          })
        );
      }

      // Collect custom feedbacks
      if (customFeedbacks && Array.isArray(customFeedbacks)) {
        this.customFeedbackList = this.customFeedbackList.concat(customFeedbacks);
      }

      if (
        (toolResponse !== undefined && toolResponse !== null) ||
        (Array.isArray(toolResponse) && toolResponse.length > 0) ||
        (!Array.isArray(toolResponse) &&
          typeof toolResponse === 'object' &&
          toolResponse !== null &&
          Object.keys(toolResponse).length > 0)
      ) {
        this.toolRunResponse = toolResponse;
      }

      // Histories store
      if (assistantResponses) {
        this.chatAssistantResponse = this.chatAssistantResponse.concat(assistantResponses);
      } else {
        // 用户可能在正文开始前停止工作流；reasoning-only 也要落历史，避免刷新后丢失。
        if (answerText || reasoningText) {
          this.chatAssistantResponse.push({
            ...(reasoningText
              ? {
                  reasoning: {
                    content: reasoningText
                  }
                }
              : {}),
            ...(answerText
              ? {
                  text: {
                    content: answerText
                  }
                }
              : {})
          });
        }
      }

      if (rewriteHistories) {
        this.data.histories = rewriteHistories;
      }
    };
    /* Pass the output of the node, to get next nodes and update edge status */
    const nodeOutput = (
      node: RuntimeNodeItemType,
      result: NodeResponseCompleteType
    ): {
      nextStepActiveNodes: RuntimeNodeItemType[];
      nextStepSkipNodes: RuntimeNodeItemType[];
    } => {
      const concatData: Record<string, any> = {
        ...(result.data ?? {}),
        ...(result.error ?? {})
      };

      // Assign the output value to the next node
      node.outputs.forEach((outputItem) => {
        // 每次完成执行都以本次 data/error 为准；缺失输出清为 undefined，避免循环/恢复读取旧值。
        outputItem.value = concatData[outputItem.key];
      });

      // Get next source edges and update status
      const skipHandleId = result[DispatchNodeResponseKeyEnum.skipHandleId] || [];

      const targetEdges = this.edgeIndex.bySource.get(node.nodeId) || [];

      // update edge status
      targetEdges.forEach((edge) => {
        if (skipHandleId.includes(edge.sourceHandle)) {
          edge.status = 'skipped';
        } else {
          edge.status = 'active';
        }
      });

      // 同时可以去重
      const nextStepActiveNodesMap = new Map<string, RuntimeNodeItemType>();
      const nextStepSkipNodesMap = new Map<string, RuntimeNodeItemType>();
      targetEdges.forEach((edge) => {
        const targetNode = this.runtimeNodesMap.get(edge.target);
        if (!targetNode) return;

        if (edge.status === 'active') {
          nextStepActiveNodesMap.set(targetNode.nodeId, targetNode);
        } else if (edge.status === 'skipped') {
          nextStepSkipNodesMap.set(targetNode.nodeId, targetNode);
        }
      });

      return {
        nextStepActiveNodes: Array.from(nextStepActiveNodesMap.values()),
        nextStepSkipNodes: Array.from(nextStepSkipNodesMap.values())
      };
    };

    // 已处于挂起或兄弟 carryover 态的节点本轮不再重复调度。
    if (this.carryoverPausedNodes.has(node.nodeId) || this.suspendedPausedNodes.has(node.nodeId)) {
      return;
    }

    if (this.isStopping()) {
      logger.warn('Workflow stopped', {
        ...getWorkflowSource(this.data.runningAppInfo),
        nodeId: node.nodeId,
        nodeName: node.name
      });
      return;
    }

    /** 在确定执行或跳过时同步校验并按实际成本扣减一次共享预算，阻断并发分支共享最后一步或跳过节点双扣。 */
    const tryConsumeStep = (cost: number): boolean => {
      if (consumeWorkflowBudgetStep(this.runtimeControl, cost)) return true;
      logger.error('Workflow max run times reached', {
        ...getWorkflowSource(this.data.runningAppInfo)
      });
      this.workflowRuntimeSummary.errorCount += 1;
      if (!this.workflowRuntimeSummary.errorText) {
        this.workflowRuntimeSummary.errorText = 'Workflow execution step budget exhausted';
      }
      return false;
    };

    // 恢复派发或调试续跑节点已在暂停时就绪；并行回路更新的边不应阻止这一次续跑。
    const isResumedNode = this.resumedNodeIds.delete(node.nodeId);
    const isDebugResumedNode = Boolean(this.debugResumeNodeIds?.delete(node.nodeId));
    const status =
      isResumedNode || isDebugResumedNode
        ? 'run'
        : WorkflowQueue.getNodeRunStatus({ node, nodeEdgeGroupsMap: this.nodeEdgeGroupsMap });

    const priorPaused = this.dispatchedPausedNodes.get(node.nodeId);
    const isPreExecuteResume = priorPaused?.entryMode === 'pre_execute';
    const allowResumeScope =
      !isPreExecuteResume &&
      (isResumedNode ||
        isDebugResumedNode ||
        (this.isDebugMode &&
          !this.consumedDebugResumeNodes.has(node.nodeId) &&
          this.checkpointContext.forkScope(node.nodeId).isOnResumePath()));
    if (allowResumeScope && this.isDebugMode) {
      this.consumedDebugResumeNodes.add(node.nodeId);
    }

    const incomingEdges = this.edgeIndex.byTarget.get(node.nodeId) ?? [];
    const preRunIncomingEdgeStates: SparseEdgeStateMap = {};
    const debugIncomingStates =
      this.isDebugMode && status === 'run'
        ? incomingEdges.map((edge) => ({ edge, status: edge.status }))
        : undefined;
    if (status === 'run') {
      for (const edge of incomingEdges) {
        if (edge.status === 'active' || edge.status === 'skipped') {
          preRunIncomingEdgeStates[encodeEdgeStateKey(edge)] = edge.status;
        }
      }
      if (
        Object.keys(preRunIncomingEdgeStates).length === 0 &&
        priorPaused &&
        Object.keys(priorPaused.consumedIncomingEdges).length > 0
      ) {
        Object.assign(preRunIncomingEdgeStates, priorPaused.consumedIncomingEdges);
      }
    }

    const nodeRunResult = await (async () => {
      if (status === 'run') {
        if (!tryConsumeStep(1)) return;
        // All source edges status to waiting
        this.data.runtimeEdges.forEach((item) => {
          if (item.target === node.nodeId) {
            item.status = 'waiting';
          }
        });

        const blanceCheckResult = await this.checkTeamBlance();
        if (blanceCheckResult) {
          return {
            node,
            runStatus: 'pause' as const,
            result: blanceCheckResult
          };
        }

        logger.debug('dispatchWorkFlow node run with active', { nodeName: node.name });
        return this.nodeRunWithActive(node, { allowResumeScope });
      }
      if (status === 'skip' && !skippedNodeIdList.has(node.nodeId)) {
        if (!tryConsumeStep(0.1)) return;
        // All skip source edges status to waiting
        this.data.runtimeEdges.forEach((item) => {
          if (item.target === node.nodeId) {
            item.status = 'waiting';
          }
        });

        skippedNodeIdList.add(node.nodeId);
        logger.debug('dispatchWorkFlow node run with skip', { nodeName: node.name });
        return this.nodeRunWithSkip(node);
      }
    })();

    if (!nodeRunResult || this.closed) return;

    // 停止信号生效后，仅保留已完成/截断节点产生的对话输出与统计，不再激活任何后续连线、交互或跳过分支。
    if (this.isStopping()) {
      pushStore(nodeRunResult.result);
      return;
    }

    // Store debug data（interactiveResponse 在下方转为扁平 ClientInteractiveCard 后填充）
    if (this.isDebugMode) {
      const currentDebugResponse = this.debugNodeResponses[node.nodeId];
      if (status === 'run') {
        const response = nodeRunResult.result[DispatchNodeResponseKeyEnum.nodeResponse];
        this.debugNodeResponses[node.nodeId] = {
          ...currentDebugResponse,
          nodeId: node.nodeId,
          type: 'run',
          ...(response ? { response } : {})
        };
      } else if (status === 'skip') {
        const response = nodeRunResult.result[DispatchNodeResponseKeyEnum.nodeResponse];
        this.debugNodeResponses[node.nodeId] = {
          ...currentDebugResponse,
          nodeId: node.nodeId,
          type: 'skip',
          ...(response ? { response } : {})
        };
      }
    }
    // 如果一个节点 active 运行了，则需要把它从 skip queue 里删除
    if (status === 'run') {
      this.skipNodeQueue.delete(node.nodeId);
    }

    // 先累计本节点执行产生的对话回复、运行次数、记忆与摘要；暂停节点不激活下游出边，防止并行合流提前触发。
    pushStore(nodeRunResult.result);

    const interactiveResponse = nodeRunResult.result[DispatchNodeResponseKeyEnum.interactive];
    if (interactiveResponse) {
      const nodeResponseId =
        nodeRunResult.runStatus === 'run'
          ? nodeRunResult.nodeResponseId
          : nodeRunResult.result[DispatchNodeResponseKeyEnum.nodeResponse]?.id;

      let nodeInterrupts: PendingInterruptEntry[];

      if (interactiveResponse.type === 'paymentPause' && nodeRunResult.runStatus === 'pause') {
        // 节点执行前欠费暂停：
        // - 若当前节点正处于 mid_node 续跑入口（尚未进入 nodeRunWithActive），保留 mid_node 游标及子树原中断，
        //   充值恢复后接回原迭代/子流程位置而不从头重跑；若子树本身已在等更深层 paymentPause 则直接沿用避免双弹；
        // - 否则记为 pre_execute；本层多节点欠费统一在收尾时合并为单条 priority=0 中断并共用同一 interruptId。
        this.suspendedPausedNodes.set(node.nodeId, {
          entryMode: allowResumeScope ? 'mid_node' : 'pre_execute',
          consumedIncomingEdges: preRunIncomingEdgeStates,
          ...(allowResumeScope && priorPaused?.nodeResponseId
            ? { nodeResponseId: priorPaused.nodeResponseId }
            : {})
        });
        const nodeScope = `${this.checkpointContext.scopePath}/${encodeScopeSegment(node.nodeId)}`;
        const subtreeInterrupts = allowResumeScope
          ? this.checkpointContext.initialPendingInterrupts.filter(
              (entry) =>
                entry.scopePath === nodeScope || entry.scopePath.startsWith(`${nodeScope}/`)
            )
          : [];
        const hasSubtreePaymentPause = subtreeInterrupts.some((entry) => entry.priority === 0);

        if (hasSubtreePaymentPause) {
          this.suspendedInterrupts.push(...subtreeInterrupts);
          nodeInterrupts = subtreeInterrupts;
        } else {
          if (!this.preExecutePaymentNodeIds.includes(node.nodeId)) {
            this.preExecutePaymentNodeIds.push(node.nodeId);
          }
          const paymentInterrupt: PendingInterruptEntry = {
            interruptId: this.getPreExecutePaymentInterruptId(),
            scopePath: this.checkpointContext.scopePath,
            priority: 0,
            rootEntryNodeId: node.nodeId,
            sourceNodeId: node.nodeId,
            prompt: interactiveResponse
          };
          const answeringId = this.checkpointContext.answeringInterrupt?.interruptId;
          for (const entry of subtreeInterrupts) {
            this.suspendedInterrupts.push(
              entry.interruptId === answeringId ? { ...entry, interruptId: getNanoid() } : entry
            );
          }
          nodeInterrupts = [paymentInterrupt];
        }
      } else if (interactiveResponse.type === 'suspended') {
        // 容器节点已完成其自身及子作用域的 scopes 写入，直接收集轻量中断列表。
        this.suspendedPausedNodes.set(node.nodeId, {
          entryMode: 'mid_node',
          consumedIncomingEdges: preRunIncomingEdgeStates,
          ...(nodeResponseId ? { nodeResponseId } : {})
        });
        nodeInterrupts = interactiveResponse.pendingInterrupts.map((entry) =>
          this.isRootRuntime ? { ...entry, rootEntryNodeId: node.nodeId } : entry
        );
        this.suspendedInterrupts.push(...nodeInterrupts);
      } else {
        // 叶子交互节点（userSelect / userInput / paymentPause / agentAsk / workflowBuilderPreview）。
        this.suspendedPausedNodes.set(node.nodeId, {
          entryMode: 'mid_node',
          consumedIncomingEdges: preRunIncomingEdgeStates,
          ...(nodeResponseId ? { nodeResponseId } : {})
        });
        const entry: PendingInterruptEntry = {
          interruptId: getNanoid(),
          scopePath: `${this.checkpointContext.scopePath}/${encodeScopeSegment(node.nodeId)}`,
          priority: interactiveResponse.type === 'paymentPause' ? 0 : 1,
          rootEntryNodeId: node.nodeId,
          sourceNodeId: node.nodeId,
          prompt: interactiveResponse
        };
        nodeInterrupts = [entry];
        this.suspendedInterrupts.push(entry);
      }

      if (this.isDebugMode) {
        (this.debugPausedNodeIds ??= new Set()).add(node.nodeId);
        for (const { edge, status: edgeStatus } of debugIncomingStates ?? []) {
          this.debugPausedEdgeStatuses.set(edge, edgeStatus);
        }
        const sortedNodeInterrupts = sortPendingInterrupts(nodeInterrupts);
        if (sortedNodeInterrupts[0] && this.debugNodeResponses[node.nodeId]) {
          this.debugNodeResponses[node.nodeId].interactiveResponse =
            buildClientInteractiveCardFromInterrupt({
              entry: sortedNodeInterrupts[0]
            });
        }
      }
      return;
    }

    if (nodeRunResult.runStatus === 'run') {
      this.executedNodeIds.add(node.nodeId);
      // 本轮恢复的节点已正常完成（返回 0 中断）：精准清理其子作用域，并在入队下游节点前立即裁剪未完成交互历史。
      if (allowResumeScope || isPreExecuteResume) {
        this.dispatchedPausedNodes.delete(node.nodeId);
        if (allowResumeScope) {
          this.checkpointContext.clearScope(
            `${this.checkpointContext.scopePath}/${encodeScopeSegment(node.nodeId)}`
          );
          this.data.histories = removeUnfinishedInteractiveHistories(this.data.histories);
        }
      }
    }

    /*
      特殊情况：
      通过 skipEdges 可以判断是运行了分支节点。
      由于分支节点，可能会实现递归调用（skip 连线往前递归）
      需要把分支节点也加入到已跳过的记录里，可以保证递归 skip 运行时，至多只会传递到当前分支节点，不会影响分支后的内容。
    */
    const skipEdges = (nodeRunResult.result[DispatchNodeResponseKeyEnum.skipHandleId] ||
      []) as string[];
    if (skipEdges && skipEdges?.length > 0) {
      skippedNodeIdList.add(node.nodeId);
    }

    // Update the node output at the end of the run and get the next nodes
    const { nextStepActiveNodes, nextStepSkipNodes } = nodeOutput(
      nodeRunResult.node,
      nodeRunResult.result
    );

    nextStepSkipNodes.forEach((nextNode) => {
      this.addSkipNode(nextNode, skippedNodeIdList);
    });

    if (this.isDebugMode) {
      // 汇合最后一条入边也可能被跳过，此时仍要检查其余已激活的入边。
      for (const nextNode of [...nextStepActiveNodes, ...nextStepSkipNodes]) {
        this.debugNextStepCandidates.add(nextNode);
      }
    } else {
      nextStepActiveNodes.forEach((nextNode) => {
        this.addActiveNode(nextNode.nodeId);
      });
    }
  }

  /**
   * 队列结束后的断点收口：
   * - 无未决中断：如本层曾从断点恢复则精准清理本层作用域并返回 undefined；
   * - 有未决中断：合并 carryover 与本轮新中断、写入 1× 增量 DagCursor（根无出边简单 Agent 轻量化跳过 root.dag），
   *   仅在根运行时向客户端发射扁平 ClientInteractiveCard SSE 并经 attachClientInteractiveCard 挂载到回复列表。
   */
  finalizeSuspension(): WorkflowSuspendResult | undefined {
    const finalPausedNodes: Record<string, PausedNodeCursor> = {
      ...Object.fromEntries(this.carryoverPausedNodes),
      ...Object.fromEntries(this.suspendedPausedNodes)
    };

    const currentScope = this.checkpointContext.scopePath;
    const nonSelfPaymentCarryover = this.carryoverInterrupts.filter(
      (entry) => !(entry.priority === 0 && entry.scopePath === currentScope)
    );
    const existingSelfPaymentCarryover = this.carryoverInterrupts.find(
      (entry) => entry.priority === 0 && entry.scopePath === currentScope
    );

    const combinedInterrupts: PendingInterruptEntry[] = [
      ...nonSelfPaymentCarryover,
      ...this.suspendedInterrupts
    ];

    const preExecutePausedNodeIds = Object.entries(finalPausedNodes)
      .filter(([, cursor]) => cursor.entryMode === 'pre_execute')
      .map(([nodeId]) => nodeId);

    if (preExecutePausedNodeIds.length > 0 || this.preExecutePaymentNodeIds.length > 0) {
      const primaryNodeId = this.preExecutePaymentNodeIds[0] ?? preExecutePausedNodeIds[0];
      combinedInterrupts.push(
        existingSelfPaymentCarryover ?? {
          interruptId: this.getPreExecutePaymentInterruptId(),
          scopePath: currentScope,
          priority: 0,
          rootEntryNodeId: primaryNodeId,
          sourceNodeId: primaryNodeId,
          prompt: {
            type: 'paymentPause',
            params: {
              description: i18nT('chat:balance_not_enough_pause')
            }
          }
        }
      );
    }

    const finalInterrupts = sortPendingInterrupts(combinedInterrupts);

    if (finalInterrupts.length === 0) {
      if (this.hadPriorDagCursor) {
        this.checkpointContext.clearScope();
      }
      return undefined;
    }

    const pausedNodeIds = Object.keys(finalPausedNodes);
    const singlePausedNode =
      pausedNodeIds.length === 1 ? this.runtimeNodesMap.get(pausedNodeIds[0]) : undefined;
    const isWorkflowStartOnlyNode = (nodeId: string) =>
      this.runtimeNodesMap.get(nodeId)?.flowNodeType === FlowNodeTypeEnum.workflowStart;
    const hasOnlyWorkflowStartOutputs =
      Array.from(this.executedNodeIds).every(isWorkflowStartOnlyNode) &&
      this.priorNodeOutputs.every((item) => isWorkflowStartOnlyNode(item.nodeId));
    const isLightweightRootAgentAsk =
      this.isRootRuntime &&
      !this.isDebugMode &&
      finalInterrupts.length === 1 &&
      finalInterrupts[0].prompt.type === 'agentAsk' &&
      !finalInterrupts[0].parentToolCallId &&
      singlePausedNode?.flowNodeType === FlowNodeTypeEnum.agent &&
      (this.edgeIndex.bySource.get(singlePausedNode.nodeId)?.length ?? 0) === 0 &&
      this.skipNodeQueue.size === 0 &&
      this.carryoverPausedNodes.size === 0 &&
      hasOnlyWorkflowStartOutputs;

    if (!this.isDebugMode && !isLightweightRootAgentAsk) {
      const edgeStates: SparseEdgeStateMap = {};
      for (const edge of filterWorkflowEdges(this.data.runtimeEdges)) {
        if (edge.status === 'active' || edge.status === 'skipped') {
          edgeStates[encodeEdgeStateKey(edge)] = edge.status;
        }
      }

      const nodeOutputs = mergeNodeOutputs({
        priorOutputs: this.priorNodeOutputs,
        executedNodeIds: this.executedNodeIds,
        runtimeNodesMap: this.runtimeNodesMap
      });

      const skipNodeQueue = Array.from(this.skipNodeQueue.values()).map((item) => ({
        id: item.node.nodeId,
        skippedNodeIdList: Array.from(item.skippedNodeIdList)
      }));

      this.checkpointContext.writeDagCursor({
        pausedNodes: finalPausedNodes,
        edgeStates,
        nodeOutputs,
        skipNodeQueue
      });
    }

    const clientCard: ClientInteractiveCard = buildClientInteractiveCardFromInterrupt({
      entry: finalInterrupts[0]
    });
    const persistedCard: PersistedInteractiveCard = buildPersistedInteractiveCardFromInterrupt({
      entry: finalInterrupts[0]
    });

    if (this.isRootRuntime) {
      this.stripProvisionalInteractiveCards(persistedCard);
      if (!isInsideToolCall(this.runtimeControl)) {
        getWorkflowContext().workflowStreamResponse?.(workflowSseEvent.interactive(clientCard));
      }
      attachClientInteractiveCard(this.chatAssistantResponse, persistedCard);
    }

    return {
      pendingInterrupts: finalInterrupts,
      clientCard,
      scopes: this.checkpointContext.snapshotScopes()
    };
  }

  /**
   * 根层挂起收口前剥离 Agent 等子组件写入的临时 interactive 卡片：
   * - 若当前胜出头卡片是直调（无 parentToolCallId）的 agentAsk/workflowBuilderPreview，
   *   保留匹配 toolCallId 的分组壳（含 modelResponseId/toolCallIds），供 attachClientInteractiveCard 原位挂载正式卡片；
   * - 其余未胜出的临时卡片连同其悬挂 toolCallId 一并剔除，若分组已无有效载荷则整条移除；
   * - 全程浅拷贝不原地修改对象，避免污染已写入 checkpoint nodeState 的 Agent transcript 引用。
   */
  private stripProvisionalInteractiveCards(persistedCard: PersistedInteractiveCard) {
    const hasAssistantValuePayload = (value: AIChatItemValueItemType): boolean =>
      Boolean(
        value.text ||
        value.reasoning ||
        value.tools?.length ||
        value.tool ||
        value.toolResponses?.length ||
        value.skills?.length ||
        value.interactive ||
        value.plan ||
        value.agentPlanUpdate ||
        value.agentAsk ||
        value.contextCheckpoint ||
        value.userMessage ||
        value.inputContext ||
        value.workflowBuilderVersion ||
        value.chatAgentBuilderVersion
      );
    const winningDirectAskToolCallId =
      !persistedCard.parentToolCallId &&
      (persistedCard.type === 'agentAsk' || persistedCard.type === 'workflowBuilderPreview')
        ? persistedCard.params.toolCallId
        : undefined;

    const cleaned: AIChatItemValueItemType[] = [];
    for (const value of this.chatAssistantResponse) {
      if (!value.interactive) {
        cleaned.push(value);
        continue;
      }

      const { interactive: provisional, ...rest } = value;
      const matchesWinningAsk = Boolean(
        winningDirectAskToolCallId &&
        !rest.displayOnly &&
        rest.toolCallIds?.includes(winningDirectAskToolCallId)
      );
      if (matchesWinningAsk) {
        cleaned.push(rest);
        continue;
      }

      const provisionalToolCallId =
        provisional.type === 'agentAsk' || provisional.type === 'workflowBuilderPreview'
          ? provisional.params.toolCallId
          : undefined;
      if (provisionalToolCallId && rest.toolCallIds?.length) {
        const remainingToolCallIds = rest.toolCallIds.filter((id) => id !== provisionalToolCallId);
        if (remainingToolCallIds.length > 0) {
          rest.toolCallIds = remainingToolCallIds;
        } else {
          delete rest.toolCallIds;
        }
      }

      if (!hasAssistantValuePayload(rest)) {
        continue;
      }
      if (rest.hideInUI !== undefined || rest.tools?.length) {
        rest.hideInUI = Boolean(!hasVisibleAIChatValueContent(rest) && rest.tools?.length);
      }
      cleaned.push(rest);
    }

    this.chatAssistantResponse = cleaned;
  }

  /** 调试复用正常调度的汇合判定，已暂停的交互节点保留为续跑入口。 */
  private getDebugEntryNodeIds(): string[] {
    const entryNodeIds = new Set(this.debugPausedNodeIds);
    for (const node of this.debugNextStepCandidates) {
      if (
        WorkflowQueue.getNodeRunStatus({ node, nodeEdgeGroupsMap: this.nodeEdgeGroupsMap }) ===
        'run'
      ) {
        entryNodeIds.add(node.nodeId);
      }
    }
    return [...entryNodeIds];
  }

  /** 调试模式只回填暂停节点已消费的入边；同一步新产生的边状态优先。 */
  private getMemoryEdgesForResume(entryNodeIds?: Iterable<string>): RuntimeEdgeItemType[] {
    const resumeNodeIds = new Set(entryNodeIds);
    return this.data.runtimeEdges.map((edge) => {
      const status = (() => {
        if (!resumeNodeIds.has(edge.target)) return edge.status;
        if (edge.status !== 'waiting') return edge.status;
        return this.debugPausedEdgeStatuses.get(edge) ?? edge.status;
      })();
      return { ...edge, status };
    });
  }

  getDebugResponse(): WorkflowDebugResponse {
    const entryNodeIds = this.isDebugMode ? this.getDebugEntryNodeIds() : [];

    return {
      memoryEdges: this.getMemoryEdgesForResume(this.debugPausedNodeIds),
      memoryNodes: Array.from(this.runtimeNodesMap.values()),
      entryNodeIds,
      nodeResponses: this.debugNodeResponses,
      skipNodeQueue: Array.from(this.skipNodeQueue.values()).map((item) => ({
        id: item.node.nodeId,
        skippedNodeIdList: Array.from(item.skippedNodeIdList)
      }))
    };
  }
}
