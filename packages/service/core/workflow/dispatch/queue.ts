import { workflowScheduleMessages } from './schedule/messages';
import { cloneDeep } from 'lodash-es';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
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
import type { DispatchNodeResultType, ModuleDispatchProps } from '../types/runtime';
import { getErrText, isUserConfigError, UserError } from '@fastgpt/global/common/error/utils';
import {
  attachClientInteractiveCard,
  filterWorkflowEdges,
  valueTypeFormat
} from '@fastgpt/global/core/workflow/runtime/utils';
import {
  hasVisibleAIChatValueContent,
  mergeResumedAssistantValues
} from '@fastgpt/global/core/chat/adapt';
import { getReferenceVariableValue } from '@fastgpt/global/common/workflow/runtime';
import type {
  DagCursor,
  ScheduleCursor,
  PausedNodeCursor,
  PendingInterruptEntry,
  SparseEdgeStateMap,
  WorkflowInterruptAnswerItem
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
import type {
  AnsweringInterruptInput,
  WorkflowCheckpointContext,
  WorkflowSuspendResult
} from '../checkpoint/type';
import { sortPendingInterrupts } from '../checkpoint/context';
import type { WorkflowHotInterruptController } from '../interrupt/hotChannel';
import {
  applyInteractiveAnswerToPersistedCard,
  buildClientInteractiveCardFromInterrupt,
  buildPersistedInteractiveCardFromInterrupt,
  toClientInteractiveCard
} from '../../chat/interactiveCard';
import type { RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import { getLogger, LogCategories } from '../../../common/logger';
import { surrenderProcess } from '../../../common/system/tools';
import type { WorkflowRuntimeSummaryType, WorkflowDebugResponse, RunWorkflowProps } from './type';
import {
  createNodeSummary,
  mergeWorkflowRuntimeSummary,
  summarizeRuntimeNodeResponses
} from './utils/summary';
import { getHandleId } from '@fastgpt/global/common/workflow/reference';
import { callbackMap } from './constants';
import { checkTeamAIPoints } from '../../../support/permission/teamLimit';
import { createUsageSink } from '../../../support/wallet/usage/controller';
import {
  buildDeterministicNodeResponseId,
  buildStepMemoKey,
  buildWorkflowIdempotencyKey,
  COMMERCIAL_PLUGIN_OWN_FEE_MEMO_NODE_ID,
  isContainerForwardingMemoNode,
  isVisibleWorkflowSseEvent,
  shouldAttachHttpIdempotencyKey,
  shouldMemoizeNode
} from '../memo/policy';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { WorkflowRunStateSnapshot } from './utils/containerRunState';
import { compileSchedule } from './schedule/plan';
import { WorkflowSchedule, type ScheduledNode } from './schedule/signals';
import { observeWorkflowStep } from '../metrics';
import { withActiveSpan } from '../../../common/tracing';
import { onWorkflowNodeEnd, onWorkflowNodeStart } from '../../../common/langfuse/workflow';
import {
  consumeWorkflowBudgetStep,
  getWorkflowContext,
  getWorkflowLeafConcurrencyLimiter,
  isInsideToolCall,
  isRootWorkflow,
  runWithContext,
  type WorkflowRuntimeControl
} from './context';
import {
  DEFAULT_WORKFLOW_MAX_CONCURRENCY,
  runWithWorkflowLeafConcurrency
} from './context/concurrency';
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
  raceWithAbortSignal,
  raceWithLeafStopGrace
} from '../../../common/system/abort';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH);

type NodeResponseType = DispatchNodeResultType<{
  [key: string]: any;
}>;

type NodeResponseCompleteType = Omit<NodeResponseType, 'responseData'> & {
  [DispatchNodeResponseKeyEnum.nodeResponse]?: ChatHistoryItemResType;
  workflowRuntimeSummary?: WorkflowRuntimeSummaryType;
  failed?: boolean;
};

/** 在 `streamReset` 清泡续跑命中已完成节点备忘时，按顺序回放已过审的可见输出到当前 SSE 流。 */
const replayMemoizedVisibleOutput = ({
  assistantResponses,
  answerText,
  reasoningText,
  workflowStreamResponse
}: {
  assistantResponses?: AIChatItemValueItemType[];
  answerText?: string;
  reasoningText?: string;
  workflowStreamResponse?: WorkflowResponseType;
}): void => {
  if (!workflowStreamResponse) return;
  const items: AIChatItemValueItemType[] =
    assistantResponses && assistantResponses.length > 0
      ? assistantResponses
      : reasoningText || answerText
        ? [
            {
              ...(reasoningText ? { reasoning: { content: reasoningText } } : {}),
              ...(answerText ? { text: { content: answerText } } : {})
            }
          ]
        : [];

  for (const item of items) {
    if (item.reasoning?.content) {
      workflowStreamResponse(workflowSseEvent.reasoningDelta(item.reasoning.content));
    }
    if (item.text?.content) {
      workflowStreamResponse(workflowSseEvent.fastAnswerDelta(item.text.content));
    }
    if (item.plan) {
      workflowStreamResponse(
        workflowSseEvent.plan({
          ...item.plan,
          steps: item.plan.steps.map((step) => ({
            ...step,
            status: step.status === 'unknown' ? 'pending' : step.status
          }))
        })
      );
    }
    if (item.skills) {
      for (const skill of item.skills) {
        workflowStreamResponse(workflowSseEvent.skillCall(skill));
      }
    }
    const tools = item.tools ?? (item.tool ? [item.tool] : undefined);
    if (tools) {
      for (const tool of tools) {
        workflowStreamResponse(workflowSseEvent.toolCall(tool));
      }
    }
  }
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

/** 工作流运行队列负责派发、并发和断点。就绪判定与轮次切换统一由 WorkflowSchedule 负责。 */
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
  private preExecutePaymentNodeIds = new Set<string>();
  private preExecutePaymentInterruptId?: string;
  // 热冷双模运行期状态（仅根工作流启用）
  private hotInterruptController?: WorkflowHotInterruptController;
  private hotActiveInterruptIds = new Set<string>();
  private earlyEmittedInterruptIds = new Set<string>();
  /** 已应用至工作流内存的热答卷 ID 集合（防止两阶段重读重复唤醒同一分支）。 */
  private appliedHotInterruptIds = new Set<string>();
  /** 暂存容器节点运行期迟到的同根兄弟热答卷，待该容器重挂起回传时立即消费，绝不静默丢弃。 */
  private bufferedHotAnswers = new Map<string, WorkflowInterruptAnswerItem>();
  hotAnsweredInterrupts: AnsweringInterruptInput[] = [];
  fatalError?: Error;
  memoryContext: WorkflowMemoryContext;
  customFeedbackList: string[] = []; // Custom feedbacks collected from nodes

  // Debug
  private isDebugMode: boolean;
  private debugNextStepCandidates = new Set<string>();
  private debugPausedNodeIds?: Set<string>;
  private debugPausedEdgeStatuses = new Map<RuntimeEdgeItemType, RuntimeEdgeItemType['status']>();
  private debugResumeNodeIds?: Set<string>;
  private debugNodeResponses: WorkflowDebugResponse['nodeResponses'] = {};

  // Queue variables
  private schedule?: WorkflowSchedule;
  private priorSchedule?: ScheduleCursor;
  private held = new Map<string, ScheduledNode>();
  /** 保留暂停/继承节点对应的 ScheduledNode，供热唤醒原地重新派发而不丢失所属轮次帧。 */
  private pausedTasks = new Map<string, ScheduledNode>();
  private hotResumeTasks: ScheduledNode[] = [];
  private halted = false;
  scheduleError?: UserError;
  private maxConcurrency: number;
  private leafStopGraceMs: number;
  private stopSignal?: AbortSignal;
  private readonly rootWorkflowStreamResponse?: WorkflowResponseType;
  private closed = false; // 队列收尾后封锁迟到副作用标记

  private readonly edgeIndex: ReturnType<typeof WorkflowQueue.buildEdgeIndex>;
  // 引用来源需要经过工具挂载边，普通调度索引不包含这些边。
  private referenceGraph?: ReturnType<typeof createRuntimeReferenceGraph>;
  private isStopping(workflowContext = getWorkflowContext()) {
    return isStopRequested({
      stopSignal: this.stopSignal ?? workflowContext.stopSignal,
      checkIsStopping: workflowContext.checkIsStopping
    });
  }

  constructor({
    data,
    maxConcurrency = DEFAULT_WORKFLOW_MAX_CONCURRENCY,
    workflowRuntimeSummary,
    stopSignal,
    checkpointContext,
    priorDagCursor,
    hotInterruptController
  }: {
    data: RunWorkflowProps;
    maxConcurrency?: number;
    workflowRuntimeSummary: WorkflowRuntimeSummaryType;
    stopSignal?: AbortSignal;
    checkpointContext: WorkflowCheckpointContext;
    priorDagCursor?: DagCursor;
    hotInterruptController?: WorkflowHotInterruptController;
  }) {
    this.data = data;
    const workflowContext = getWorkflowContext();
    this.rootWorkflowStreamResponse = workflowContext.workflowStreamResponse;
    this.runtimeControl = workflowContext.runtimeControl;
    this.isRootRuntime = isRootWorkflow(this.runtimeControl);
    this.checkpointContext = checkpointContext;
    this.hotInterruptController =
      this.isRootRuntime && !isInsideToolCall(this.runtimeControl)
        ? hotInterruptController
        : undefined;
    this.maxConcurrency = maxConcurrency;
    this.leafStopGraceMs = this.runtimeControl.leafStopGraceMs ?? LEAF_STOP_GRACE_MS;
    this.stopSignal = stopSignal ?? workflowContext.stopSignal;
    this.workflowRuntimeSummary = workflowRuntimeSummary;
    this.memoryContext = workflowContext.memoryContext;
    this.runtimeNodesMap = new Map(data.runtimeNodes.map((item) => [item.nodeId, item]));
    this.isDebugMode = this.runtimeControl.mode === 'debug';

    this.edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: data.runtimeEdges });
    this.priorSchedule = this.isDebugMode ? data.debugSchedule : priorDagCursor?.schedule;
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
        this.debugResumeNodeIds = new Set(debugResumeNodeIds);
        this.restoreDebugCarryover(debugResumeNodeIds);
      }
    } else if (priorDagCursor) {
      this.hadPriorDagCursor = true;
      if (this.priorSchedule) this.restoreFromDagCursor(priorDagCursor);
    }
  }

  /**
   * 从当前作用域的 DagCursor 恢复输出、稀疏边状态、本次派发节点与未决兄弟 carryover。
   * 仅对未派发的兄弟暂停节点保留 carryover，所有已派发节点全权负责重新上报自身子树中断。
   */
  private restoreFromDagCursor(priorDagCursor: DagCursor) {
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

    // 3. 按未消费的 answeringInterrupts 划分本次并发派发的暂停节点与留作 carryover 的兄弟暂停节点。
    const currentScope = this.checkpointContext.scopePath;
    const answeringEntries = Array.from(this.checkpointContext.answeringInterrupts.values())
      .filter((item) => !item.consumed)
      .map((item) => item.entry);
    const isSelfPaymentPause = answeringEntries.some(
      (entry) => entry.priority === 0 && entry.scopePath === currentScope
    );

    for (const [nodeId, cursor] of Object.entries(priorDagCursor.pausedNodes)) {
      const shouldDispatch = (() => {
        if (answeringEntries.length === 0) return false;
        if (isSelfPaymentPause && cursor.entryMode === 'pre_execute') {
          return true;
        }
        const nodeScope = `${currentScope}/${encodeScopeSegment(nodeId)}`;
        return answeringEntries.some(
          (entry) => entry.scopePath === nodeScope || entry.scopePath.startsWith(`${nodeScope}/`)
        );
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
    const answeringEntries = Array.from(
      this.checkpointContext.answeringInterrupts.values(),
      (item) => item.entry
    );
    const isSelfPaymentPause = answeringEntries.some(
      (entry) => entry.priority === 0 && entry.scopePath === currentScope
    );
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
        if (answeringEntries.length === 0) return false;
        if (isSelfPaymentPause && subtreeInterrupts.length === 0) {
          return true;
        }
        return answeringEntries.some(
          (entry) => entry.scopePath === nodeScope || entry.scopePath.startsWith(`${nodeScope}/`)
        );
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
  private getResumeDispatchNodeIds(): string[] {
    if (this.isDebugMode) return [];
    if (this.dispatchedPausedNodes.size > 0) {
      return Array.from(this.dispatchedPausedNodes.keys());
    }
    if (this.isRootRuntime && this.checkpointContext.isResuming) {
      const dispatchIds: string[] = [];
      const seen = new Set<string>();
      for (const item of this.checkpointContext.answeringInterrupts.values()) {
        const answering = item.entry;
        if (
          answering.scopePath !== this.checkpointContext.scopePath &&
          this.runtimeNodesMap.has(answering.rootEntryNodeId) &&
          !seen.has(answering.rootEntryNodeId)
        ) {
          seen.add(answering.rootEntryNodeId);
          this.resumedNodeIds.add(answering.rootEntryNodeId);
          dispatchIds.push(answering.rootEntryNodeId);
        }
      }
      if (dispatchIds.length > 0) {
        return dispatchIds;
      }
    }
    return [];
  }

  /** 计划、派发和断点共用同一批控制边。工具展开只改变挂载边。 */
  static buildEdgeIndex({ runtimeEdges }: { runtimeEdges: RuntimeEdgeItemType[] }) {
    const edgeIndex = {
      controlEdges: filterWorkflowEdges(runtimeEdges),
      bySource: new Map<string, RuntimeEdgeItemType[]>(),
      byTarget: new Map<string, RuntimeEdgeItemType[]>()
    };
    for (const edge of edgeIndex.controlEdges) {
      if (!edgeIndex.bySource.has(edge.source)) {
        edgeIndex.bySource.set(edge.source, []);
      }
      edgeIndex.bySource.get(edge.source)!.push(edge);

      if (!edgeIndex.byTarget.has(edge.target)) {
        edgeIndex.byTarget.set(edge.target, []);
      }
      edgeIndex.byTarget.get(edge.target)!.push(edge);
    }

    return edgeIndex;
  }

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

  private canUseHotInterruptChannel(): boolean {
    return Boolean(
      this.isRootRuntime &&
      !this.isDebugMode &&
      !isInsideToolCall(this.runtimeControl) &&
      this.hotInterruptController?.enabled
    );
  }

  /** 将热通道到达的答卷路由到对应挂起/继承分支并立即重新入队执行（仅由主循环串行调用）；返回已承接（唤醒或暂存）的 interruptId。 */
  private applyHotInterruptAnswers(answers: readonly WorkflowInterruptAnswerItem[]): string[] {
    if (answers.length === 0) return [];

    const matchedAnswers: AnsweringInterruptInput[] = [];
    const matchedIds = new Set<string>();
    const acceptedForAck: string[] = [];
    const allPending = [...this.suspendedInterrupts, ...this.carryoverInterrupts];
    const pendingById = new Map(allPending.map((entry) => [entry.interruptId, entry]));

    for (const answer of answers) {
      if (this.appliedHotInterruptIds.has(answer.interruptId)) {
        acceptedForAck.push(answer.interruptId);
        continue;
      }
      if (matchedIds.has(answer.interruptId)) continue;
      const entry = pendingById.get(answer.interruptId);
      if (!entry) {
        // 容器节点正在执行另一条子中断时，同根兄弟热答卷可能先于容器重挂起到达；暂存待重挂起即刻消费。
        this.bufferedHotAnswers.set(answer.interruptId, answer);
        acceptedForAck.push(answer.interruptId);
        continue;
      }
      this.bufferedHotAnswers.delete(answer.interruptId);
      matchedIds.add(answer.interruptId);
      this.appliedHotInterruptIds.add(answer.interruptId);
      acceptedForAck.push(answer.interruptId);
      matchedAnswers.push({
        entry,
        ...(answer.payload !== undefined ? { payload: answer.payload } : {}),
        isStructuredAnswer: true
      });
    }

    if (matchedAnswers.length === 0) return acceptedForAck;

    const rootNodeIdsToWake = new Set(matchedAnswers.map((item) => item.entry.rootEntryNodeId));
    // 同根容器节点内尚未作答的兄弟子中断必须同步并入 initialPendingInterrupts，防止容器内层队列重入后误清空兄弟分支。
    const siblingPendingInterrupts = allPending.filter(
      (entry) => rootNodeIdsToWake.has(entry.rootEntryNodeId) && !matchedIds.has(entry.interruptId)
    );

    this.checkpointContext.registerHotResumeAnswers(
      matchedAnswers,
      siblingPendingInterrupts,
      (consumedItem) => this.recordConsumedHotAnswer(consumedItem)
    );

    for (const item of matchedAnswers) {
      this.hotActiveInterruptIds.delete(item.entry.interruptId);
    }

    // 清理即将被唤醒的根入口节点上的全部旧中断记录（容器内未决子中断将由子作用域 DagCursor 自动续存回传，防止重复）。
    this.suspendedInterrupts = this.suspendedInterrupts.filter(
      (entry) => !matchedIds.has(entry.interruptId) && !rootNodeIdsToWake.has(entry.rootEntryNodeId)
    );
    this.carryoverInterrupts = this.carryoverInterrupts.filter(
      (entry) => !matchedIds.has(entry.interruptId) && !rootNodeIdsToWake.has(entry.rootEntryNodeId)
    );

    for (const rootEntryNodeId of rootNodeIdsToWake) {
      const cursor =
        this.suspendedPausedNodes.get(rootEntryNodeId) ??
        this.carryoverPausedNodes.get(rootEntryNodeId);
      this.suspendedPausedNodes.delete(rootEntryNodeId);
      this.carryoverPausedNodes.delete(rootEntryNodeId);
      this.preExecutePaymentNodeIds.delete(rootEntryNodeId);
      if (cursor) {
        this.dispatchedPausedNodes.set(rootEntryNodeId, cursor);
      }
      this.resumedNodeIds.add(rootEntryNodeId);
      const pausedTask = this.pausedTasks.get(rootEntryNodeId);
      if (pausedTask) {
        this.pausedTasks.delete(rootEntryNodeId);
        this.hotResumeTasks.push(pausedTask);
      }
    }

    return acceptedForAck;
  }

  /** 尝试将暂存在 `bufferedHotAnswers` 中、现已重挂起回传的同根兄弟热答卷立即应用唤醒。 */
  private flushBufferedHotAnswers(): boolean {
    if (this.bufferedHotAnswers.size === 0) return false;
    const pendingIds = new Set([
      ...this.suspendedInterrupts.map((entry) => entry.interruptId),
      ...this.carryoverInterrupts.map((entry) => entry.interruptId)
    ]);
    const readyAnswers: WorkflowInterruptAnswerItem[] = [];
    for (const [interruptId, answer] of this.bufferedHotAnswers.entries()) {
      if (pendingIds.has(interruptId)) {
        readyAnswers.push(answer);
      }
    }
    if (readyAnswers.length === 0) return false;
    return this.applyHotInterruptAnswers(readyAnswers).length > 0;
  }

  /** 叶子节点经 consumeLeafInterrupt 真实消费热答卷后，统一落盘 submitted 回执并经根流推送前端（任意嵌套深度欠费均不提前发 SSE）。 */
  private recordConsumedHotAnswer(item: AnsweringInterruptInput) {
    if (this.closed) return;
    this.hotAnsweredInterrupts.push(item);
    const basePersistedCard = buildPersistedInteractiveCardFromInterrupt({
      entry: item.entry,
      status: 'pending'
    });
    const submittedPersistedCard = applyInteractiveAnswerToPersistedCard({
      card: basePersistedCard,
      payload: item.payload
    });
    attachClientInteractiveCard(this.chatAssistantResponse, submittedPersistedCard);
    const submittedClientCard = toClientInteractiveCard(submittedPersistedCard);
    if (submittedClientCard && !isInsideToolCall(this.runtimeControl)) {
      this.rootWorkflowStreamResponse?.(workflowSseEvent.interactive(submittedClientCard));
    }
  }

  /** 对单个新挂起的可原地提交交互项执行热通道登记与即时推卡（不阻塞其他分支继续运行）；含 priority=0 欠费暂停时严禁早推。 */
  private async maybeEarlyPushHotInterrupts(nodeInterrupts: readonly PendingInterruptEntry[]) {
    if (
      !this.canUseHotInterruptChannel() ||
      !this.hotInterruptController ||
      nodeInterrupts.some((entry) => entry.priority === 0)
    ) {
      return;
    }
    const streamResponse = getWorkflowContext().workflowStreamResponse;

    for (const entry of nodeInterrupts) {
      if (entry.priority !== 1 || getInteractiveContinuationMode(entry.prompt.type) !== 'submit') {
        continue;
      }
      // 已被用户抢先热提交并进入本地缓冲池的兄弟中断无需重新登记或推送 pending 卡。
      if (this.bufferedHotAnswers.has(entry.interruptId)) {
        continue;
      }
      if (this.hotActiveInterruptIds.has(entry.interruptId)) {
        continue;
      }
      let registered: boolean;
      try {
        registered = await this.hotInterruptController.registerActiveInterrupt(entry);
      } catch (error) {
        this.fatalError ??= error instanceof Error ? error : new Error(getErrText(error));
        throw error;
      }
      if (!registered || this.closed || this.isStopping()) continue;

      this.hotActiveInterruptIds.add(entry.interruptId);
      this.earlyEmittedInterruptIds.add(entry.interruptId);
      attachClientInteractiveCard(
        this.chatAssistantResponse,
        buildPersistedInteractiveCardFromInterrupt({ entry, status: 'pending' })
      );
      streamResponse?.(
        workflowSseEvent.interactive(
          buildClientInteractiveCardFromInterrupt({ entry, status: 'pending' })
        )
      );
    }
  }

  /** 根图、循环轮次和所有容器都从这里派发。断点只在所有在途回调收敛后生成。 */
  async run(entryIds: string[]) {
    const budget = this.runtimeControl.budget;
    const running = new Set<Promise<void>>();
    const abort = new AbortController();
    let fatalUnknownError: unknown;
    this.stopSignal = this.stopSignal
      ? AbortSignal.any([this.stopSignal, abort.signal])
      : abort.signal;
    const stopSignal = this.stopSignal;
    let cleanupStopListener: (() => void) | undefined;
    const stopAbortPromise = new Promise<'stop_aborted'>((resolveAbort) => {
      if (this.isStopping()) {
        resolveAbort('stop_aborted');
        return;
      }
      const onAbort = () => resolveAbort('stop_aborted');
      stopSignal.addEventListener('abort', onAbort, { once: true });
      cleanupStopListener = () => stopSignal.removeEventListener('abort', onAbort);
    });
    const recordHotFatalError = (error: unknown): never => {
      const normalized = error instanceof Error ? error : new Error(getErrText(error));
      this.fatalError ??= normalized;
      throw normalized;
    };
    const fail = (error: unknown) => {
      if (this.halted) return;
      this.halted = true;
      if (error instanceof UserError) this.scheduleError = error;
      const message = getErrText(error);
      this.workflowRuntimeSummary.errorCount++;
      this.workflowRuntimeSummary.errorText = message;
      logger.warn('Workflow scheduling stopped', {
        ...getWorkflowSource(this.data.runningAppInfo),
        message,
        blocked: this.workflowRuntimeSummary.blocked,
        edgeId: error instanceof Error && 'edgeId' in error ? error.edgeId : undefined
      });
    };
    const hasPending = () =>
      this.carryoverPausedNodes.size > 0 || this.suspendedPausedNodes.size > 0;
    try {
      // 旧断点缺少轮次和已消费的信号，不能从暂停节点重新播种。轻量 Agent 断点本身没有 DAG。
      const cursor = this.priorSchedule;
      if (
        cursor
          ? cursor.entries.some((id) => !this.runtimeNodesMap.has(id))
          : this.hadPriorDagCursor || this.debugResumeNodeIds?.size
      )
        throw new UserError(workflowScheduleMessages.checkpointPlan);
      const resume = this.getResumeDispatchNodeIds();
      const selected = new Set(entryIds);
      const entries = cursor?.entries ?? (resume.length ? resume : entryIds);
      if (!cursor && !entries.length) {
        if (this.isDebugMode) return;
        throw new UserError(workflowScheduleMessages.missingEntry);
      }
      if (
        !this.isDebugMode &&
        !cursor &&
        !resume.length &&
        entries.length > 1 &&
        this.data.runtimeNodes.filter(
          (node) =>
            selected.has(node.nodeId) &&
            (node.flowNodeType === FlowNodeTypeEnum.workflowStart ||
              node.flowNodeType === FlowNodeTypeEnum.pluginInput)
        ).length > 1
      )
        throw new UserError(workflowScheduleMessages.duplicateEntry);
      const plan = compileSchedule({
        nodes: this.data.runtimeNodes,
        edges: this.edgeIndex.controlEdges,
        entries
      });
      const schedule = new WorkflowSchedule(entries, budget, (ids, carry) => {
        const inputs = carry?.size
          ? mergeNodeOutputs({
              priorOutputs: [],
              executedNodeIds: carry,
              runtimeNodesMap: this.runtimeNodesMap
            })
          : undefined;
        for (const id of ids) {
          this.executedNodeIds.add(id);
          for (const output of this.runtimeNodesMap.get(id)!.outputs) output.value = undefined;
        }
        return inputs;
      });
      this.schedule = schedule;
      schedule.start(plan, cursor, {
        debug: this.isDebugMode,
        resumed: new Set(resume)
      });

      // 冷恢复续跑开始时将上一轮遗留的 submit 型兄弟 carryover 中断对齐至热通道（已随 initRun 原子预登记者直接记录）。
      if (this.canUseHotInterruptChannel() && this.hotInterruptController) {
        for (const entry of this.carryoverInterrupts) {
          if (
            entry.priority === 1 &&
            getInteractiveContinuationMode(entry.prompt.type) === 'submit'
          ) {
            if (this.hotInterruptController.initialActiveIds.has(entry.interruptId)) {
              this.hotActiveInterruptIds.add(entry.interruptId);
              continue;
            }
            const registered = await this.hotInterruptController
              .registerActiveInterrupt(entry)
              .catch(recordHotFatalError);
            if (registered) {
              this.hotActiveInterruptIds.add(entry.interruptId);
            }
          }
        }
      }

      let hotWakeSignalPromise: Promise<void> | undefined;
      const ensureHotWakeSignal = () => {
        if (
          !hotWakeSignalPromise &&
          this.canUseHotInterruptChannel() &&
          this.hotInterruptController &&
          this.hotActiveInterruptIds.size > 0
        ) {
          hotWakeSignalPromise = this.hotInterruptController.waitForWakeSignal().finally(() => {
            hotWakeSignalPromise = undefined;
          });
        }
        return hotWakeSignalPromise;
      };

      let iterations = 0;
      while (!this.halted && !this.isStopping() && !budget.exhausted) {
        if (++iterations % 512 === 0) await surrenderProcess();

        // 主循环串行排空已缓冲或已到达的热答卷，避免与 tryBeginClosing 产生微任务竞态。
        if (this.bufferedHotAnswers.size > 0) {
          this.flushBufferedHotAnswers();
        }
        if (this.canUseHotInterruptChannel() && this.hotActiveInterruptIds.size > 0) {
          const drained =
            await this.hotInterruptController!.drainPendingAnswers().catch(recordHotFatalError);
          if (drained.length > 0) {
            const ackIds = this.applyHotInterruptAnswers(drained);
            if (ackIds.length > 0) {
              await this.hotInterruptController!.ackAppliedAnswers(ackIds).catch(
                recordHotFatalError
              );
            }
          }
        }
        if (this.halted || this.isStopping() || budget.exhausted) break;

        const task =
          running.size < this.maxConcurrency
            ? (this.hotResumeTasks.shift() ?? schedule.next())
            : undefined;
        if (!task) {
          if (running.size > 0) {
            const racers: Array<Promise<unknown>> = [Promise.race(running), stopAbortPromise];
            const wakeSignal = ensureHotWakeSignal();
            if (wakeSignal) {
              racers.push(wakeSignal);
            }
            // 当上一个节点运行结束、收到停止信号或收到热答卷唤醒门铃时，立即进入下一轮检查。
            await Promise.race(racers);
            continue;
          }

          // 所有在途任务收敛且本轮已无任何 pending 中断时，释放被冻结的 skip 触发任务。
          if (!hasPending() && this.held.size > 0) {
            const firstHeld = this.held.entries().next().value;
            if (firstHeld) {
              const [heldId, heldTask] = firstHeld;
              this.held.delete(heldId);
              this.hotResumeTasks.push(heldTask);
              continue;
            }
          }

          // 封口前通过 DB 单文档 CAS 探测：若此刻恰好有热答卷写入收件箱则原地拉起继续执行；否则原子移除 activeRun 后安全退出。
          let closeAttempts = 0;
          const MAX_CLOSE_ATTEMPTS = 16;
          while (closeAttempts < MAX_CLOSE_ATTEMPTS && this.canUseHotInterruptChannel()) {
            closeAttempts += 1;
            if (this.bufferedHotAnswers.size > 0) {
              const flushed = this.flushBufferedHotAnswers();
              if (flushed && this.hotResumeTasks.length > 0) {
                break;
              }
            }
            const closeRes =
              await this.hotInterruptController!.tryBeginClosing().catch(recordHotFatalError);
            if (closeRes.status === 'has_pending_cmds') {
              const ackIds =
                closeRes.answers.length > 0 ? this.applyHotInterruptAnswers(closeRes.answers) : [];
              if (ackIds.length > 0) {
                await this.hotInterruptController!.ackAppliedAnswers(ackIds).catch(
                  recordHotFatalError
                );
              }
              if (this.hotResumeTasks.length > 0) {
                break;
              }
              continue;
            }
            break;
          }
          if (this.hotResumeTasks.length > 0) {
            continue;
          }
          if (closeAttempts >= MAX_CLOSE_ATTEMPTS && this.canUseHotInterruptChannel()) {
            recordHotFatalError(
              new Error(
                'Workflow hot interrupt channel could not seal active run; please retry submitting your response'
              )
            );
          }

          break;
        }
        const id = task.cell.id;
        const node = this.runtimeNodesMap.get(id)!;
        if (this.carryoverPausedNodes.has(id)) {
          this.pausedTasks.set(id, task);
          continue;
        }
        if (this.isDebugMode && task.status === 'run' && !selected.delete(id)) {
          this.debugNextStepCandidates.add(id);
          continue;
        }
        // 调度额度先于业务步长检查，未获派发许可的任务不能扣业务步数。
        schedule.countOperation();
        // 根层交互待答时冻结由 skip 唤醒的任务。循环内部仍需完成本轮的信号归并。
        if (
          !this.isDebugMode &&
          !task.frame.parent &&
          task.status !== 'failed' &&
          task.trigger === 'skipped' &&
          hasPending() &&
          !this.resumedNodeIds.has(id)
        ) {
          this.held.set(id, task);
          continue;
        }
        if (task.status !== 'run') {
          schedule.claim(task);
          if (this.isDebugMode) this.debugNodeResponses[id] = { nodeId: id, type: 'skip' };
          schedule.complete(task, new Set(), task.status === 'failed');
          continue;
        }
        if (!consumeWorkflowBudgetStep(this.runtimeControl)) break;
        schedule.claim(task);
        const job = this.dispatch(node, task)
          .catch((error) => {
            if (isDbTransactionOutcomeUnknownError(error)) {
              // DAL I3 提交结果未知异常（如 OB 6225）严禁吞进运行摘要 errorCount，必须立即中止并待在途任务收敛后原样上抛。
              fatalUnknownError ??= error;
              this.halted = true;
              abort.abort();
              return;
            }
            fail(error);
            abort.abort();
          })
          .finally(() => running.delete(job));
        running.add(job);
      }
      // 单步调试可从任意分支开始，未参与本轮的上游不阻止返回已执行节点的结果。
      if (
        !this.isDebugMode &&
        !this.halted &&
        !budget.exhausted &&
        !this.isStopping() &&
        !hasPending()
      ) {
        const blocked = schedule.blocked();
        if (blocked.length) {
          this.workflowRuntimeSummary.blocked = blocked;
          // 旁路节点的失败详情独立保留，不能吞掉另一个汇合点的缺边错误。
          fail(new UserError(workflowScheduleMessages.blocked));
        }
      }
    } catch (error) {
      if (isDbTransactionOutcomeUnknownError(error)) {
        fatalUnknownError ??= error;
        this.halted = true;
        abort.abort();
      } else {
        fail(error);
        abort.abort();
      }
    } finally {
      cleanupStopListener?.();
      await Promise.allSettled(running);
      // 主动停止、异常中断或预算耗尽跳过正常 tryBeginClosing 封口时，必须在 saveChat 与释放租约前立即清理 activeRun，
      // 彻底封死并发热提交先返回 200 后静默丢答案的竞态窗口；若命中 DAL I3 未知提交异常则仅停本地监听，避免篡改共享状态。
      if (fatalUnknownError !== undefined) {
        await this.hotInterruptController?.stopListening().catch(() => undefined);
      } else if (this.isStopping() || this.halted || budget.exhausted || this.fatalError) {
        await this.hotInterruptController?.cleanup().catch(() => undefined);
      } else {
        await this.hotInterruptController?.stopListening().catch(() => undefined);
      }
      if (!fatalUnknownError && budget.exhausted) fail(new UserError(budget.exhausted));
      this.closed = true;
    }
    if (fatalUnknownError !== undefined) {
      throw fatalUnknownError;
    }
  }
  /** 在挂起游标保存完局部值之后，仅将已提交输出留给调用方。 */
  releaseLocalOutputs() {
    if (this.isDebugMode || !this.schedule) return;
    for (const id of this.schedule.unpublished()) {
      for (const output of this.runtimeNodesMap.get(id)!.outputs) output.value = undefined;
    }
  }
  /* ===== runtime ===== */
  /** 内联 MCP 在 ToolCall 可运行时才发现工具；并发入口共享同一次展开。 */
  private async prepareInlineMcpToolSets(
    nodeId: string,
    visibleMap: Map<string, RuntimeNodeItemType>
  ) {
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
                  nodesMap: visibleMap,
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
    options: { allowResumeScope: boolean; task: ScheduledNode }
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
      const nodeScope = `${this.checkpointContext.scopePath}/${encodeScopeSegment(node.nodeId)}`;
      const matchedNodeAnswering = (() => {
        for (const item of this.checkpointContext.answeringInterrupts.values()) {
          if (
            item.entry.scopePath === nodeScope ||
            item.entry.scopePath.startsWith(`${nodeScope}/`)
          ) {
            return item.entry;
          }
        }
        return this.checkpointContext.answeringInterrupt;
      })();
      const answeringPromptType = matchedNodeAnswering?.prompt.type;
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
      let startTime = Date.now();
      // 隔离并行循环未发布的值。上轮回边的值仅覆盖当前消费者的引用视图。
      const hidden = this.schedule!.unpublished(options.task);
      const feedback = this.schedule!.feedbackInputs(options.task);
      const scoped = hidden.size || feedback.size;
      const visibleNodes = scoped
        ? this.data.runtimeNodes.map((n) => {
            const inputs = feedback.get(n.nodeId);
            if (!inputs && !hidden.has(n.nodeId)) return n;
            return { ...n, outputs: n.outputs.map((o) => ({ ...o, value: inputs?.get(o.key) })) };
          })
        : this.data.runtimeNodes;
      const visibleMap = scoped
        ? new Map(visibleNodes.map((n) => [n.nodeId, n]))
        : this.runtimeNodesMap;
      // get node running params
      const params = getWorkflowNodeRunParams({
        node,
        runtimeNodesMap: visibleMap,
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
      const memoLookup =
        nodeMemoEligible && stepMemoContext && memoKey
          ? stepMemoContext.lookupMemo({ memoKey })
          : { status: 'miss' as const };

      // 阶段二备忘命中短路：跳过上游调用、跳过 DB 重复写库与计费推送（首代落备忘前已刷盘 usage 与节点详情）；
      // 若客户端已通过 `streamReset` 清空前端气泡，则按 DAG 拓扑回放已过审可见输出与预加载的 V2 节点卡片。
      if (memoLookup.status === 'hit') {
        const restoredPayload = memoLookup.payload;
        const shouldReplayVisible = Boolean(stepMemoContext?.shouldReplayVisibleOutput);
        if (shouldReplayVisible) {
          replayMemoizedVisibleOutput({
            assistantResponses: restoredPayload.assistantResponses,
            answerText: restoredPayload.answerText,
            reasoningText: restoredPayload.reasoningText,
            workflowStreamResponse: workflowContext.workflowStreamResponse
          });
          if (memoLookup.nodeResponse) {
            workflowContext.nodeResponseSink.emitOnly([
              {
                ...cloneDeep(memoLookup.nodeResponse),
                id: nodeResponseId,
                ...(this.data.nodeResponseParentId
                  ? { parentId: this.data.nodeResponseParentId }
                  : {}),
                nodeId: node.nodeId
              }
            ]);
          }
        }
        const restoredNodeSummary = createNodeSummary();
        restoredNodeSummary.mergeNodeSummary({
          finishedNodeIds: [node.nodeId],
          responseIds: [nodeResponseId],
          ...(restoredPayload.nodeSummary ?? {})
        });
        const shouldDropPersisted = workflowContext.nodeResponseSink.hasOutput;
        const restoredData = restoredPayload.data ? cloneDeep(restoredPayload.data) : undefined;
        if (restoredData) {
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
              : {
                  [DispatchNodeResponseKeyEnum.nodeResponse]: memoLookup.nodeResponse
                    ? cloneDeep(memoLookup.nodeResponse)
                    : undefined
                })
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
      const nodeChildTracker = createStopChildSchedulerTracker();
      const parentStreamResponse = workflowContext.workflowStreamResponse;
      // 追踪本节点是否向客户端吐出了尚未落备忘的可见流：首次吐流前同步置位 Redis，备忘落盘成功后立即清位，
      // 使纯追加 SSE 客户端能精准区分“流式节点中途崩溃（场景 1）”与“流式节点已备忘、下游节点崩溃（场景 2）”。
      // 编排容器（loopRun/parallelRun/appModule/workflow pluginModule/runApp/loop）仅转发子队列流帧且自身不落备忘，
      // 由子作用域实际执行单元单次登记与清除，避免同一帧被父子两层重复计数导致引用计数泄漏。
      let nodeEmittedUnmemoizedVisibleStream = false;
      let pendingVisibleStreamMark: Promise<void> | undefined;
      const shouldTrackOwnVisibleStream = Boolean(
        stepMemoContext && !isContainerForwardingMemoNode(memoPolicyTarget)
      );
      const gatedNodeStreamResponse: WorkflowResponseType | undefined = parentStreamResponse
        ? (eventParams) => {
            if (nodeDetached || this.closed) return;
            if (
              shouldTrackOwnVisibleStream &&
              !nodeEmittedUnmemoizedVisibleStream &&
              isVisibleWorkflowSseEvent(eventParams)
            ) {
              nodeEmittedUnmemoizedVisibleStream = true;
              pendingVisibleStreamMark = Promise.resolve(
                stepMemoContext!.beginInFlightVisibleStream()
              ).catch((err) => {
                logger.warn('Failed to mark in-flight visible stream state', {
                  runId: stepMemoContext!.runId,
                  nodeId: node.nodeId,
                  error: err
                });
              });
            }
            parentStreamResponse(eventParams);
          }
        : undefined;
      const nodeResponseActivity = createWorkflowNodeResponseActivity();
      let nodePublishedSummary: WorkflowRuntimeSummaryType | undefined;
      const gatedNodeResponseSink = workflowContext.nodeResponseSink.getChildContext({
        activity: nodeResponseActivity,
        isBlocked: () => nodeDetached || this.closed,
        ...(nodeMemoEligible
          ? {
              onPublished: (responses) => {
                nodePublishedSummary = summarizeRuntimeNodeResponses(
                  nodePublishedSummary,
                  responses
                );
              }
            }
          : {})
      });
      // 为节点派生独立断点作用域：仅允许本轮显式恢复的 mid_node 节点读取旧断点，
      // pre_execute（paymentPause）、下游新节点及循环回连二次重入均通过 bypass 彻底隔离。
      const nodeCheckpointContext = this.checkpointContext.forkScope(node.nodeId, {
        bypass: this.checkpointContext.isResuming && !options.allowResumeScope
      });
      // agent / toolCall 整节点跨代重跑（内循环断点留独立 PR），严禁向其内部动态子工具继承 stepMemoContext；
      // 同时保留只读 stepExecutionIdentity，使内部子 Agent 仍可按 (runId, epoch, memoKey) 派生确定性会话 ID。
      const isWholeNodeStatefulLoop =
        node.flowNodeType === FlowNodeTypeEnum.agent ||
        node.flowNodeType === FlowNodeTypeEnum.toolCall;
      const nodeStepMemoContext = isWholeNodeStatefulLoop
        ? undefined
        : stepMemoContext?.forkScope(
            activationIdx > 0 ? `${node.nodeId}#${activationIdx}` : node.nodeId
          );
      const stepExecutionIdentity =
        stepMemoContext && memoKey
          ? {
              runId: stepMemoContext.runId,
              epoch: stepMemoContext.epoch,
              memoKey
            }
          : undefined;
      const nodeIdempotencyKey =
        stepMemoContext && memoKey && shouldAttachHttpIdempotencyKey(memoPolicyTarget)
          ? buildWorkflowIdempotencyKey({ runId: stepMemoContext.runId, memoKey })
          : undefined;
      // 旧实现通过节点 props 捕获预算；现在由节点 Context 保留同一时机的快照。
      // Debug 队列只控制当前层，节点启动的子流程仍按 test 模式执行。
      // 变量更新节点先写入副本，成功时只提交实际变化的键。并发写同键由后提交者覆盖。
      const updates =
        node.flowNodeType === FlowNodeTypeEnum.variableUpdate
          ? new WorkflowRunStateSnapshot({
              variableContext: workflowContext.variableContext,
              workflowStreamResponse: gatedNodeStreamResponse
            })
          : undefined;
      const nodeContext = workflowContext.getChildContext({
        runtimeControl: {
          ...this.runtimeControl,
          mode
        },
        stopSignal: this.stopSignal,
        childSchedulerTracker: nodeChildTracker,
        ...(updates ? { variableContext: updates.variableContext } : {}),
        workflowStreamResponse: updates?.workflowStreamResponse ?? gatedNodeStreamResponse,
        nodeResponseSink: gatedNodeResponseSink,
        checkpointContext: nodeCheckpointContext,
        stepMemoContext: nodeStepMemoContext,
        ...(stepExecutionIdentity ? { stepExecutionIdentity } : {}),
        ...(nodeIdempotencyKey ? { nodeIdempotencyKey } : {})
      });
      const nodeUsage = { inputTokens: 0, outputTokens: 0 };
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
          usages.forEach((item) => {
            nodeUsage.inputTokens += item.inputTokens ?? 0;
            nodeUsage.outputTokens += item.outputTokens ?? 0;
          });
          this.usagePush(usages);
        },
        nodeSummary,
        histories: this.data.histories,
        retainDatasetCite: this.data.retainDatasetCite,
        node,
        runtimeNodes: visibleNodes,
        runtimeNodesMap: visibleMap,
        runtimeEdges: this.data.runtimeEdges,
        params,
        ...(this.isDebugMode && { isDebugMode: true }),
        nodeResponseParentId: nodeResponseId
      };

      // run module
      const collectedModerationRecords: NodeModerationRecordType[] = [];
      let detachedByStopGrace = false;
      const dispatchRes: NodeResponseType = await (async (): Promise<NodeResponseType> => {
        if (callbackMap[node.flowNodeType]) {
          const targetEdges = this.edgeIndex.bySource.get(node.nodeId) || [];
          const errorHandleId = getHandleId({
            nodeId: node.nodeId,
            type: 'source_catch',
            key: 'right'
          });

          try {
            const concurrencyResult = await runWithWorkflowLeafConcurrency({
              limiter: getWorkflowLeafConcurrencyLimiter(this.runtimeControl),
              stopSignal: this.stopSignal,
              checkIsStopping: workflowContext.checkIsStopping,
              childTracker: nodeChildTracker,
              task: () => {
                startTime = Date.now();
                return raceWithLeafStopGrace({
                  task: async () => {
                    if (node.flowNodeType === FlowNodeTypeEnum.toolCall) {
                      await this.prepareInlineMcpToolSets(node.nodeId, visibleMap);
                      if (this.isStopping()) return {};
                      // 隔离视图在工具发现前生成，展开后同步替换工具节点并保留已屏蔽的局部值。
                      if (scoped) {
                        dispatchData.runtimeNodes = this.data.runtimeNodes.map(
                          (n) => visibleMap.get(n.nodeId) ?? n
                        );
                        dispatchData.runtimeNodesMap = new Map(
                          dispatchData.runtimeNodes.map((n) => [n.nodeId, n])
                        );
                      }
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
              }
            });
            if (concurrencyResult.status === 'aborted') {
              return {};
            }
            const raceResult = concurrencyResult.value;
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
            // 兜底防御：任何节点即使将 DAL I3（6225）返回为 rawError，父队列也必须立即原样上抛，严禁按普通错误或 catchError 吞掉。
            if (
              Object.hasOwn(result, 'rawError') &&
              isDbTransactionOutcomeUnknownError(result.rawError)
            ) {
              throw result.rawError;
            }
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
            if (isDbTransactionOutcomeUnknownError(error)) {
              throw error;
            }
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
      if (updates) {
        if (
          stepStatus === 'ok' &&
          !dispatchRes.error &&
          !this.isStopping() &&
          !this.runtimeControl.budget.exhausted
        )
          await updates.commit();
        else updates.discard();
      }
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
      const failedFlushCountBeforePublish = nodeResponseSink.getFailedFlushCount();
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

      // 阶段二节点备忘追加：所有未停止、未挂起且执行成功的应备忘节点（含已完成流式节点）均持久化至 `chat_step_memos`。
      // 落备忘前先刷盘本节点响应与根层用量，保证 `chat_item_responses` 与 `usage_items` 先于备忘落库，
      // 从而在跨代续跑命中备忘时跳过重复扣费与重复写详情，并支持 streamReset 回放卡片。
      const isMemoSavableSuccess = Boolean(
        !this.closed &&
        !detachedByStopGrace &&
        !isStoppingNow &&
        !this.isStopping(workflowContext) &&
        !dispatchRes[DispatchNodeResponseKeyEnum.interactive] &&
        !dispatchRes.rawError &&
        !dispatchRes.error &&
        stepStatus === 'ok'
      );
      const canSaveMemo = Boolean(
        isMemoSavableSuccess && nodeMemoEligible && stepMemoContext && memoKey
      );
      if (canSaveMemo) {
        if (pendingVisibleStreamMark) {
          await pendingVisibleStreamMark;
        }
        await nodeResponseSink.flush();
        // 详情落库降级（非 6225 失败）时绝不放弃业务备忘（避免非幂等 HTTP 节点重跑），
        // 仅将 nodeResponseId 置空，防止 streamReset 指向未落盘的详情卡片。
        const detailFlushFailed =
          nodeResponseSink.getFailedFlushCount() > failedFlushCountBeforePublish;
        if (detailFlushFailed) {
          logger.warn(
            'Workflow node response flush degraded; persisting business step memo without nodeResponseId',
            {
              runId: stepMemoContext!.runId,
              epoch: stepMemoContext!.epoch,
              nodeId: node.nodeId,
              memoKey: memoKey!,
              nodeResponseId
            }
          );
        }
        // 子容器按维护者既定决策（#8025599800 / 设计 §4.2.2）保持返回父层统一汇总，极端崩溃窗口宁漏不重，不做子队列直推 root usage 重构。
        if (this.isRootRuntime) {
          await this.flushUsage();
        }
        const responseSummary = formatCurrentNodeResponse
          ? summarizeRuntimeNodeResponses(nodePublishedSummary, [formatCurrentNodeResponse])
          : nodePublishedSummary;
        const combinedSummary = mergeWorkflowRuntimeSummary({
          nodeSummary,
          workflowRuntimeSummary: responseSummary
        });
        const memoSaved = await stepMemoContext!.saveMemo({
          memoKey: memoKey!,
          ...(detailFlushFailed ? {} : { nodeResponseId }),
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
            nodeSummary: {
              ...(combinedSummary.llmInputTokens
                ? { llmInputTokens: combinedSummary.llmInputTokens }
                : {}),
              ...(combinedSummary.llmOutputTokens
                ? { llmOutputTokens: combinedSummary.llmOutputTokens }
                : {}),
              ...(combinedSummary.totalPoints ? { totalPoints: combinedSummary.totalPoints } : {}),
              ...(combinedSummary.childResponseCount
                ? { childResponseCount: combinedSummary.childResponseCount }
                : {}),
              ...(combinedSummary.citeCollectionIds && combinedSummary.citeCollectionIds.length > 0
                ? { citeCollectionIds: combinedSummary.citeCollectionIds }
                : {}),
              ...(combinedSummary.hasModerationBlock ? { hasModerationBlock: true } : {}),
              ...(combinedSummary.hasToolResultModerated ? { hasToolResultModerated: true } : {}),
              ...(combinedSummary.hasToolStop ? { hasToolStop: true } : {})
            }
          }
        });
        // 仅当备忘成功落库时清回在途未备忘可见流标记（若超大载荷跳过持久化，保留标记以防纯追加流二次吐字）。
        if (memoSaved && nodeEmittedUnmemoizedVisibleStream) {
          await stepMemoContext!.endInFlightVisibleStream();
        }
      } else if (
        isMemoSavableSuccess &&
        node.flowNodeType === FlowNodeTypeEnum.pluginModule &&
        nodeStepMemoContext &&
        (formatCurrentNodeResponse?.totalPoints ?? 0) > 0
      ) {
        // 商业工作流插件成功结算固定调用费后先刷盘根层用量再落轻量标记备忘，防跨代重入重复扣费。
        const ownFeeMemoKey = buildStepMemoKey({
          scopePath: nodeStepMemoContext.scopePath,
          nodeId: COMMERCIAL_PLUGIN_OWN_FEE_MEMO_NODE_ID,
          activationIdx: 0
        });
        if (nodeStepMemoContext.lookupMemo({ memoKey: ownFeeMemoKey }).status === 'miss') {
          if (this.isRootRuntime) {
            await this.flushUsage();
          }
          await nodeStepMemoContext.saveMemo({ memoKey: ownFeeMemoKey, payload: {} });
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
          // 容器可以只回传子图失败详情，不重复上报原始异常。在 sink 移除详情前固定调度结果。
          failed: !node.catchError && stepStatus !== 'ok',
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
  private async dispatch(node: RuntimeNodeItemType, task: ScheduledNode) {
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
        // 仅在包含工具回执或交互卡片时按恢复语义合并，避免跨节点/跨步复用同 tool.id（如 call_0）的新 tools[] 误覆盖既有工具。
        const shouldMergeResumed =
          this.chatAssistantResponse.length > 0 &&
          assistantResponses.some(
            (item) => Boolean(item.toolResponses?.length) || Boolean(item.interactive?.interruptId)
          );
        this.chatAssistantResponse = shouldMergeResumed
          ? mergeResumedAssistantValues({
              existing: this.chatAssistantResponse,
              incoming: assistantResponses
            })
          : this.chatAssistantResponse.concat(assistantResponses);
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
    const isResumedNode = this.resumedNodeIds.delete(node.nodeId);
    const isDebugResumedNode = Boolean(this.debugResumeNodeIds?.delete(node.nodeId));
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

    const preRunIncomingEdgeStates: SparseEdgeStateMap = {};
    for (const input of task.cell.inputs) {
      const status = task.frame.slots.get(input.id);
      if (input.edge && (status === 'active' || status === 'skipped')) {
        preRunIncomingEdgeStates[encodeEdgeStateKey(input.edge)] = status;
        if (this.isDebugMode) this.debugPausedEdgeStatuses.set(input.edge, status);
      }
    }
    if (!Object.keys(preRunIncomingEdgeStates).length && priorPaused)
      Object.assign(preRunIncomingEdgeStates, priorPaused.consumedIncomingEdges);
    const checked = await raceWithAbortSignal(this.checkTeamBlance(), this.stopSignal);
    if (checked.aborted || this.closed || this.isStopping()) return;
    const balance = checked.value;
    if (!balance) {
      this.preExecutePaymentNodeIds.delete(node.nodeId);
    }
    const nodeRunResult = balance
      ? { node, runStatus: 'pause' as const, result: balance }
      : await this.nodeRunWithActive(node, { allowResumeScope, task });
    if (this.closed) return;
    if (this.isStopping() || this.halted || this.runtimeControl.budget.exhausted) {
      pushStore(nodeRunResult.result);
      return;
    }
    if (this.isDebugMode) {
      const response = nodeRunResult.result[DispatchNodeResponseKeyEnum.nodeResponse];
      this.debugNodeResponses[node.nodeId] = {
        nodeId: node.nodeId,
        type: 'run',
        ...(response ? { response } : {})
      };
    }

    // 先累计本节点执行产生的对话回复、运行次数、记忆与摘要；暂停节点不激活下游出边，防止并行合流提前触发。
    pushStore(nodeRunResult.result);

    const interactiveResponse = nodeRunResult.result[DispatchNodeResponseKeyEnum.interactive];
    if (interactiveResponse) {
      this.pausedTasks.set(node.nodeId, task);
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
        const matchesNodeScope = (scopePath: string) =>
          scopePath === nodeScope || scopePath.startsWith(`${nodeScope}/`);
        const subtreeInterrupts: PendingInterruptEntry[] = [];
        const seenSubtreeIds = new Set<string>();
        if (allowResumeScope) {
          for (const entry of this.checkpointContext.initialPendingInterrupts) {
            if (matchesNodeScope(entry.scopePath) && !seenSubtreeIds.has(entry.interruptId)) {
              seenSubtreeIds.add(entry.interruptId);
              subtreeInterrupts.push(entry);
            }
          }
          // 热唤醒节点在首轮运行或跨波次时，原待办位于 answeringInterrupts（consumed=false）而不在 initialPendingInterrupts，
          // 欠费拦截未进入节点执行时必须同步并入并重签 interruptId，避免充值续跑后分支静默丢失。
          for (const item of this.checkpointContext.answeringInterrupts.values()) {
            if (
              !item.consumed &&
              matchesNodeScope(item.entry.scopePath) &&
              !seenSubtreeIds.has(item.entry.interruptId)
            ) {
              seenSubtreeIds.add(item.entry.interruptId);
              subtreeInterrupts.push(item.entry);
              this.appliedHotInterruptIds.delete(item.entry.interruptId);
            }
          }
        }
        const answeringIds = new Set(this.checkpointContext.answeringInterrupts.keys());
        const resignedSubtreeInterrupts = subtreeInterrupts.map((entry) =>
          answeringIds.has(entry.interruptId) ? { ...entry, interruptId: getNanoid() } : entry
        );
        const hasSubtreePaymentPause = resignedSubtreeInterrupts.some(
          (entry) => entry.priority === 0
        );

        if (hasSubtreePaymentPause) {
          this.suspendedInterrupts.push(...resignedSubtreeInterrupts);
          nodeInterrupts = resignedSubtreeInterrupts;
        } else {
          this.preExecutePaymentNodeIds.add(node.nodeId);
          const paymentInterrupt: PendingInterruptEntry = {
            interruptId: this.getPreExecutePaymentInterruptId(),
            scopePath: this.checkpointContext.scopePath,
            priority: 0,
            rootEntryNodeId: node.nodeId,
            sourceNodeId: node.nodeId,
            nodeName: node.name,
            prompt: interactiveResponse
          };
          this.suspendedInterrupts.push(...resignedSubtreeInterrupts);
          nodeInterrupts = [paymentInterrupt];
        }
      } else if (interactiveResponse.type === 'suspended') {
        // 容器节点已完成其自身及子作用域的 scopes 写入，直接收集轻量中断列表。
        this.suspendedPausedNodes.set(node.nodeId, {
          entryMode: 'mid_node',
          consumedIncomingEdges: preRunIncomingEdgeStates,
          ...(nodeResponseId ? { nodeResponseId } : {})
        });
        nodeInterrupts = interactiveResponse.pendingInterrupts.map((entry) => ({
          ...entry,
          ...(this.isRootRuntime ? { rootEntryNodeId: node.nodeId } : {}),
          ...(!entry.nodeName && node.name ? { nodeName: node.name } : {})
        }));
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
          nodeName: node.name,
          prompt: interactiveResponse
        };
        nodeInterrupts = [entry];
        this.suspendedInterrupts.push(entry);
      }

      if (this.isDebugMode) {
        (this.debugPausedNodeIds ??= new Set()).add(node.nodeId);
        const sortedNodeInterrupts = sortPendingInterrupts(nodeInterrupts);
        if (sortedNodeInterrupts[0] && this.debugNodeResponses[node.nodeId]) {
          this.debugNodeResponses[node.nodeId].interactiveResponse =
            buildClientInteractiveCardFromInterrupt({
              entry: sortedNodeInterrupts[0]
            });
        }
      } else {
        await this.maybeEarlyPushHotInterrupts(nodeInterrupts);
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

    this.pausedTasks.delete(node.nodeId);
    const result = nodeRunResult.result;
    const values: Record<string, unknown> = { ...result.data, ...result.error };
    for (const output of node.outputs) output.value = values[output.key];
    // 主动选择业务错误分支不构成异常。未捕获的真实失败不能被另一条 active 入边覆盖。
    const failed = result.failed === true;
    this.schedule!.complete(task, new Set(result.skipHandleId ?? []), failed);
  }

  /**
   * 队列结束后的断点收口：
   * - 无未决中断：如本层曾从断点恢复则精准清理本层作用域并返回 undefined；
   * - 有未决中断：合并 carryover 与本轮新中断、写入 1× 增量 DagCursor（根无出边简单 Agent 轻量化跳过 root.dag），
   *   仅在根运行时向客户端发射扁平 ClientInteractiveCard SSE 并经 attachClientInteractiveCard 挂载到回复列表。
   */
  finalizeSuspension(): WorkflowSuspendResult | undefined {
    if (this.halted) return;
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

    if (preExecutePausedNodeIds.length > 0 || this.preExecutePaymentNodeIds.size > 0) {
      const primaryNodeId =
        this.preExecutePaymentNodeIds.values().next().value ?? preExecutePausedNodeIds[0];
      const primaryNodeName = this.runtimeNodesMap.get(primaryNodeId)?.name;
      combinedInterrupts.push(
        existingSelfPaymentCarryover ?? {
          interruptId: this.getPreExecutePaymentInterruptId(),
          scopePath: currentScope,
          priority: 0,
          rootEntryNodeId: primaryNodeId,
          sourceNodeId: primaryNodeId,
          ...(primaryNodeName ? { nodeName: primaryNodeName } : {}),
          prompt: {
            type: 'paymentPause',
            params: {
              description: i18nT('chat:balance_not_enough_pause')
            }
          }
        }
      );
    }

    // 同优先级并行入口按节点 ID 决定首卡，避免回调完成时序影响用户看到的问题。
    // 相同入口内保留子图或 Agent 的既定顺序，欠费卡仍由公共排序优先处理。
    combinedInterrupts.sort((a, b) => a.rootEntryNodeId.localeCompare(b.rootEntryNodeId, 'en'));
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
      this.held.size === 0 &&
      this.carryoverPausedNodes.size === 0 &&
      hasOnlyWorkflowStartOutputs;

    if (!this.isDebugMode && !isLightweightRootAgentAsk) {
      const edgeStates: SparseEdgeStateMap = {};
      for (const edge of this.edgeIndex.controlEdges) {
        if (edge.status === 'active' || edge.status === 'skipped') {
          edgeStates[encodeEdgeStateKey(edge)] = edge.status;
        }
      }

      const nodeOutputs = mergeNodeOutputs({
        priorOutputs: this.priorNodeOutputs,
        executedNodeIds: this.executedNodeIds,
        runtimeNodesMap: this.runtimeNodesMap
      });

      this.checkpointContext.writeDagCursor({
        pausedNodes: finalPausedNodes,
        edgeStates,
        nodeOutputs,
        skipNodeQueue: [...this.held.keys()].map((id) => ({ id, skippedNodeIdList: [] })),
        schedule: this.schedule?.snapshot()
      });
    }

    // 存在 priority=0 欠费暂停时 SSE 仅优先推送欠费卡；但持久化历史需保留已早推且仍在断点中原 ID 挂起的兄弟卡，
    // 避免欠费结束自动回读历史时卸载前端未提交表单草稿，同时绝不提前暴露未早推的新 ID 重签卡。
    const hasPaymentPause = finalInterrupts[0]?.priority === 0;
    const visibleInterrupts = hasPaymentPause
      ? finalInterrupts.filter((entry) => entry.priority === 0)
      : finalInterrupts;
    const persistedInterrupts = hasPaymentPause
      ? finalInterrupts.filter(
          (entry) => entry.priority === 0 || this.earlyEmittedInterruptIds.has(entry.interruptId)
        )
      : finalInterrupts;
    const clientCards: ClientInteractiveCard[] = visibleInterrupts.map((entry) =>
      buildClientInteractiveCardFromInterrupt({ entry })
    );
    const persistedCards: PersistedInteractiveCard[] = persistedInterrupts.map((entry) =>
      buildPersistedInteractiveCardFromInterrupt({ entry })
    );
    const clientCard = clientCards[0];

    if (this.isRootRuntime) {
      this.stripProvisionalInteractiveCards(persistedCards);
      if (!isInsideToolCall(this.runtimeControl)) {
        const streamResponse = getWorkflowContext().workflowStreamResponse;
        for (const card of clientCards) {
          if (!this.earlyEmittedInterruptIds.has(card.interruptId)) {
            streamResponse?.(workflowSseEvent.interactive(card));
          }
        }
      }
      // 优先挂载带 parentModelResponseId 的新卡，再挂载无 parentModelResponseId 的旧卡，防止滚动升级遗留旧卡抢占新卡分组壳。
      const orderedPersistedCards = [
        ...persistedCards.filter((card) => Boolean(card.parentModelResponseId)),
        ...persistedCards.filter((card) => !card.parentModelResponseId)
      ];
      for (const persistedCard of orderedPersistedCards) {
        attachClientInteractiveCard(this.chatAssistantResponse, persistedCard);
      }
    }

    return {
      pendingInterrupts: finalInterrupts,
      clientCard,
      scopes: this.checkpointContext.snapshotScopes()
    };
  }

  /**
   * 根层挂起收口前剥离 Agent 等子组件写入的临时 interactive 卡片：
   * - 若当前胜出卡片中存在直调（无 parentToolCallId）的 agentAsk/workflowBuilderPreview，
   *   保留匹配 toolCallId 的分组壳（含 modelResponseId/toolCallIds），供 attachClientInteractiveCard 原位挂载正式卡片；
   * - 已进入 submitted/expired 终态的卡片（如热唤醒已提交卡）原样保留；
   * - 其余未胜出的临时卡片连同其悬挂 toolCallId 一并剔除，若分组已无有效载荷则整条移除；
   * - 全程浅拷贝不原地修改对象，避免污染已写入 checkpoint nodeState 的 Agent transcript 引用。
   */
  private stripProvisionalInteractiveCards(persistedCards: readonly PersistedInteractiveCard[]) {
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
    const winningDirectAskByResponse = new Map<string, Set<string>>();
    const winningDirectAskFallbackToolCallIds = new Set<string>();
    for (const persistedCard of persistedCards) {
      if (
        !persistedCard.parentToolCallId &&
        (persistedCard.type === 'agentAsk' || persistedCard.type === 'workflowBuilderPreview') &&
        persistedCard.params.toolCallId
      ) {
        if (persistedCard.parentModelResponseId) {
          const idSet =
            winningDirectAskByResponse.get(persistedCard.parentModelResponseId) ??
            new Set<string>();
          idSet.add(persistedCard.params.toolCallId);
          winningDirectAskByResponse.set(persistedCard.parentModelResponseId, idSet);
        } else {
          winningDirectAskFallbackToolCallIds.add(persistedCard.params.toolCallId);
        }
      }
    }

    const cleaned: AIChatItemValueItemType[] = [];
    for (const value of this.chatAssistantResponse) {
      if (!value.interactive || value.interactive.status !== 'pending') {
        cleaned.push(value);
        continue;
      }

      const { interactive: provisional, ...rest } = value;
      const scopedWinningIds = rest.modelResponseId
        ? winningDirectAskByResponse.get(rest.modelResponseId)
        : undefined;
      const matchesFallbackAsk =
        !scopedWinningIds &&
        winningDirectAskFallbackToolCallIds.size > 0 &&
        Boolean(
          rest.toolCallIds?.some(
            (id) =>
              winningDirectAskFallbackToolCallIds.has(id) &&
              !rest.tools?.some((tool) => tool.id === id) &&
              rest.tool?.id !== id
          )
        );
      const matchesWinningAsk = Boolean(
        !rest.displayOnly &&
        ((scopedWinningIds && rest.toolCallIds?.some((id) => scopedWinningIds.has(id))) ||
          matchesFallbackAsk)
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
    const entryNodeIds =
      this.isDebugMode && !this.halted
        ? [...new Set([...(this.debugPausedNodeIds ?? []), ...this.debugNextStepCandidates])]
        : [];

    return {
      ...(this.isDebugMode && this.halted
        ? { scheduleError: this.workflowRuntimeSummary.errorText }
        : {}),
      memoryEdges: this.getMemoryEdgesForResume(this.debugPausedNodeIds),
      memoryNodes: Array.from(this.runtimeNodesMap.values()),
      entryNodeIds,
      nodeResponses: this.debugNodeResponses,
      ...(entryNodeIds.length ? { schedule: this.schedule?.snapshot() } : {})
    };
  }
}
