import { WorkflowRunStateSnapshot } from './utils/containerRunState';
import { WorkflowSchedule, type ScheduledNode } from './schedule/signals';
import { compileSchedule } from './schedule/plan';
import { workflowScheduleMessages } from './schedule/messages';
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
import { filterWorkflowEdges, valueTypeFormat } from '@fastgpt/global/core/workflow/runtime/utils';
import { getReferenceVariableValue } from '@fastgpt/global/common/workflow/runtime';
import type { WorkflowInteractiveResponseType } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import type { RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import { getLogger, LogCategories } from '../../../common/logger';
import { surrenderProcess } from '../../../common/system/tools';
import type { WorkflowRuntimeSummaryType, WorkflowDebugResponse, RunWorkflowProps } from './type';
import { createNodeSummary, mergeWorkflowRuntimeSummary } from './utils/summary';
import { getHandleId } from '@fastgpt/global/common/workflow/reference';
import { callbackMap } from './constants';
import { checkTeamAIPoints } from '../../../support/permission/teamLimit';
import { pushChatItemUsage } from '../../../support/wallet/usage/controller';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { observeWorkflowStep } from '../metrics';
import { withActiveSpan } from '../../../common/tracing';
import { onWorkflowNodeEnd, onWorkflowNodeStart } from '../../../common/langfuse/workflow';
import {
  consumeWorkflowBudgetStep,
  getWorkflowContext,
  runWithContext,
  getWorkflowBudget,
  getWorkflowLeafConcurrencyLimiter
} from './context';
import type { WorkflowRuntimeControl } from './context';
import {
  DEFAULT_WORKFLOW_MAX_CONCURRENCY,
  runWithWorkflowLeafConcurrency
} from './context/concurrency';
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
import { filterToolNodeIdByEdges, getInlineMcpToolSetRuntimeNodes } from './utils/index';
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
  failed?: boolean;
  [DispatchNodeResponseKeyEnum.nodeResponse]?: ChatHistoryItemResType;
  workflowRuntimeSummary?: WorkflowRuntimeSummaryType;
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
  private pending = new Map<
    string,
    NonNullable<WorkflowInteractiveResponseType['pending']>[number]
  >();
  memoryContext: WorkflowMemoryContext;
  customFeedbackList: string[] = []; // Custom feedbacks collected from nodes

  // Debug
  private isDebugMode: boolean;
  private debugNextStepCandidates = new Set<string>();
  private debugPausedNodeIds?: Set<string>;
  private debugPausedEdgeStatuses = new Map<RuntimeEdgeItemType, RuntimeEdgeItemType['status']>();
  private resumedNodeIds = new Set<string>();
  private debugNodeResponses: WorkflowDebugResponse['nodeResponses'] = {};

  private schedule?: WorkflowSchedule;
  private halted = false;
  scheduleError?: UserError;
  private readonly edgeIndex: ReturnType<typeof WorkflowQueue.buildEdgeIndex>;
  private maxConcurrency: number;
  private leafStopGraceMs: number;
  private stopSignal?: AbortSignal;
  private closed = false; // 队列收尾后封锁迟到副作用标记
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
    stopSignal
  }: {
    data: RunWorkflowProps;
    maxConcurrency?: number;
    workflowRuntimeSummary: WorkflowRuntimeSummaryType;
    stopSignal?: AbortSignal;
  }) {
    this.data = data;
    const workflowContext = getWorkflowContext();
    this.runtimeControl = workflowContext.runtimeControl;
    this.isRootRuntime = this.runtimeControl.workflowDispatchDeep === 1;
    this.maxConcurrency = maxConcurrency;
    this.leafStopGraceMs = this.runtimeControl.leafStopGraceMs ?? LEAF_STOP_GRACE_MS;
    this.stopSignal = stopSignal ?? workflowContext.stopSignal;
    this.workflowRuntimeSummary = workflowRuntimeSummary;
    this.memoryContext = workflowContext.memoryContext;
    this.runtimeNodesMap = new Map(data.runtimeNodes.map((item) => [item.nodeId, item]));
    this.isDebugMode = this.runtimeControl.mode === 'debug';

    this.edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: data.runtimeEdges });
  }

  private collectOutputs(ids: Iterable<string>) {
    const outputs: NodeOutputItemType[] = [];
    for (const nodeId of ids) {
      for (const { key, value } of this.runtimeNodesMap.get(nodeId)?.outputs ?? []) {
        if (value !== undefined) outputs.push({ nodeId, key, value });
      }
    }
    return outputs;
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

  private usagePush(usages: ChatNodeUsageType[]) {
    if (this.closed) return;
    // 暂时只有 root runtime 需要 push usage，child 的统一给到 root 去推送
    if (this.isRootRuntime) {
      if (this.data.usageId) {
        pushChatItemUsage({
          teamId: this.data.runningUserInfo.teamId,
          usageId: this.data.usageId,
          nodeUsages: usages
        });
      }
      if (this.data.concatUsage) {
        this.data.concatUsage(usages.reduce((sum, item) => sum + (item.totalPoints || 0), 0));
      }
    }

    this.chatNodeUsages = this.chatNodeUsages.concat(usages);
  }
  /** 根图、循环轮次和所有容器都从这里派发。断点只在所有在途回调收敛后生成。 */
  async run(entryIds: string[]) {
    const budget = getWorkflowBudget(this.runtimeControl);
    const running = new Set<Promise<void>>();
    const abort = new AbortController();
    this.stopSignal = this.stopSignal
      ? AbortSignal.any([this.stopSignal, abort.signal])
      : abort.signal;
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

    const hasPending = () => this.pending.size > 0;
    try {
      // 4.18 将调度游标随交互记录一起保存。旧边状态无法还原轮次，禁止从入口重放。
      const cursor = this.data.debugSchedule ?? this.data.lastInteractive?.schedule;
      const resume = this.data.lastInteractive?.entryNodeIds ?? [];
      this.resumedNodeIds = new Set(resume);
      for (const item of this.data.lastInteractive?.pending ?? [])
        this.pending.set(item.nodeId, item);
      if (
        (this.data.lastInteractive && !cursor) ||
        cursor?.entries.some((id) => !this.runtimeNodesMap.has(id))
      ) {
        throw new UserError(workflowScheduleMessages.checkpointPlan);
      }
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
        const inputs = carry?.size ? this.collectOutputs(carry) : undefined;
        for (const id of ids) {
          for (const output of this.runtimeNodesMap.get(id)!.outputs) output.value = undefined;
        }
        return inputs;
      });
      this.schedule = schedule;
      schedule.start(plan, cursor, {
        debug: this.isDebugMode,
        resumed: new Set(resume)
      });
      let iterations = 0;
      while (!this.halted && !this.isStopping() && !budget.exhausted) {
        if (++iterations % 512 === 0) await surrenderProcess();
        const task = running.size < this.maxConcurrency ? schedule.next() : undefined;
        if (!task) {
          if (!running.size) break;
          await Promise.race(running);
          continue;
        }
        const id = task.cell.id;
        if (this.pending.has(id)) continue;
        const node = this.runtimeNodesMap.get(id)!;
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
      fail(error);
      abort.abort();
    } finally {
      await Promise.allSettled(running);
      if (budget.exhausted) fail(new UserError(budget.exhausted));
      this.closed = true;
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
    task: ScheduledNode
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
      const lastInteractive = this.resumedNodeIds.delete(node.nodeId)
        ? this.data.lastInteractive
        : undefined;
      const nodeResponseId = lastInteractive?.nodeResponseId ?? getNanoid();
      // push run status messages
      if (node.showStatus && !this.runtimeControl.isToolCall) {
        getWorkflowContext().workflowStreamResponse?.(workflowSseEvent.flowNodeStatus(node.name));
      }
      let startTime = Date.now();
      // 隔离并行循环未发布的值。上轮回边的值仅覆盖当前消费者的引用视图。
      const hidden = this.schedule!.unpublished(task);
      const feedback = this.schedule!.feedbackInputs(task);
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
      const params = getWorkflowNodeRunParams({
        node,
        runtimeNodesMap: visibleMap,
        variableState: getWorkflowContext().variableContext,
        chatConfig: this.data.chatConfig,
        isDebugMode: this.isDebugMode,
        getReferenceGraph: () =>
          (this.referenceGraph ??= createRuntimeReferenceGraph({
            runtimeEdges: this.data.runtimeEdges,
            runtimeNodesMap: this.runtimeNodesMap
          }))
      });
      const nodeSummary = createNodeSummary();
      const workflowContext = getWorkflowContext();
      // 为当前节点建立独立的子调度器追踪器与脱钩闸门：
      // 仅当本节点无活跃子调度器（即叶子节点）时受 1s 停止兜底保护；超时仅脱钩本节点，不影响其他并发兄弟节点。
      let nodeDetached = false;
      const nodeChildTracker = createStopChildSchedulerTracker();
      const parentStreamResponse = workflowContext.workflowStreamResponse;
      const gatedNodeStreamResponse: WorkflowResponseType | undefined = parentStreamResponse
        ? (eventParams) => {
            if (nodeDetached || this.closed) return;
            parentStreamResponse(eventParams);
          }
        : undefined;
      const gatedNodeResponseSink = workflowContext.nodeResponseSink.getChildContext({
        isBlocked: () => nodeDetached || this.closed
      });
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
        nodeResponseSink: gatedNodeResponseSink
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
        lastInteractive,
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
      const dispatchRes: NodeResponseType = await (async () => {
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
            // 原始异常缺少故障详情时补展示文本；错误分支的数据不参与异常判定。
            if (
              Object.hasOwn(result, 'rawError') &&
              result.responseData?.error === undefined &&
              result.responseData?.errorText === undefined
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
              [DispatchNodeResponseKeyEnum.nodeResponse]: {
                // 列表预览投影与分享树裁剪只保留轻量的 errorText，调度层统一写 errorText，不再写历史兼容字段 error。
                errorText,
                ...(node.catchError ? { errorCaptured: true } : {})
              },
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
      if (this.runtimeControl.isToolCall) {
        const preCheckNodeResponse = dispatchRes[DispatchNodeResponseKeyEnum.nodeResponse];
        const applyModeratedToolResult = () => {
          dispatchRes[DispatchNodeResponseKeyEnum.toolResponse] = MODERATION_BLOCKED_REPLACE_TEXT;
          dispatchRes[DispatchNodeResponseKeyEnum.assistantResponses] = undefined;
          dispatchRes[DispatchNodeResponseKeyEnum.answerText] = undefined;
          dispatchRes[DispatchNodeResponseKeyEnum.reasoningText] = undefined;
          dispatchRes[DispatchNodeResponseKeyEnum.nodeResponse] = sanitizeModeratedToolNodeResponse(
            (preCheckNodeResponse ?? {}) as ChatHistoryItemResType
          );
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
            ? { isToolCall: this.runtimeControl.isToolCall === true }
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
          !getWorkflowBudget(this.runtimeControl).exhausted
        )
          await updates.commit();
        else updates.discard();
      }
      const currentNodeError =
        formatCurrentNodeResponse?.errorText ?? formatCurrentNodeResponse?.error;
      // 仅本轮原始异常参与分类；展示文本不用于重建用户错误身份。
      const isUserConfigFailure = isUserConfigError(dispatchRes.rawError);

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
        currentNodeError === undefined &&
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

      // Error
      if (currentNodeError !== undefined) {
        if (stepSpan && !isUserConfigFailure) {
          stepSpan.setAttribute('fastgpt.workflow.step.error', true);
          stepSpan.setStatus({
            code: SpanStatusCode.ERROR,
            message: String(currentNodeError)
          });
        }
      } else if (stepSpan) {
        stepSpan.setStatus({ code: SpanStatusCode.OK });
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
  /* Check node run/skip or wait */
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

    if (this.isDebugMode) {
      for (const input of task.cell.inputs) {
        const status = task.frame.slots.get(input.id);
        if (input.edge && (status === 'active' || status === 'skipped'))
          this.debugPausedEdgeStatuses.set(input.edge, status);
      }
    }
    const checked = await raceWithAbortSignal(this.checkTeamBlance(), this.stopSignal);
    if (checked.aborted || this.closed || this.isStopping()) return;
    const balance = checked.value;
    const nodeRunResult = balance
      ? { node, runStatus: 'pause' as const, result: balance }
      : await this.nodeRunWithActive(node, task);
    if (this.closed) return;
    if (this.isStopping() || this.halted || getWorkflowBudget(this.runtimeControl).exhausted) {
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
      if (this.isDebugMode) {
        (this.debugPausedNodeIds ??= new Set()).add(node.nodeId);
        this.debugNodeResponses[node.nodeId].interactiveResponse = interactiveResponse;
      }
      const nodeResponseId =
        nodeRunResult.runStatus === 'run'
          ? nodeRunResult.nodeResponseId
          : nodeRunResult.result[DispatchNodeResponseKeyEnum.nodeResponse]?.id;

      this.pending.set(node.nodeId, {
        nodeId: node.nodeId,
        prompt: interactiveResponse,
        nodeResponseId
      });
      return;
    }
    const result = nodeRunResult.result;
    const values: Record<string, unknown> = { ...result.data, ...result.error };
    for (const output of node.outputs) output.value = values[output.key];
    // 主动选择业务错误分支不构成异常。未捕获的真实失败不能被另一条 active 入边覆盖。
    const failed = result.failed === true;
    this.schedule!.complete(task, new Set(result.skipHandleId ?? []), failed);
  }

  /** 欠费优先，其余按节点 ID 稳定出卡，不依赖并发完成顺序。 */
  handleInteractiveResult(): WorkflowInteractiveResponseType | undefined {
    if (!this.pending.size) return;
    const [first, ...pending] = [...this.pending.values()].sort(
      (a, b) =>
        Number(b.prompt.type === 'paymentPause') - Number(a.prompt.type === 'paymentPause') ||
        a.nodeId.localeCompare(b.nodeId)
    );
    const entryNodeIds = [first.nodeId];
    if (first.prompt.type === 'paymentPause') {
      while (pending[0]?.prompt.type === 'paymentPause') entryNodeIds.push(pending.shift()!.nodeId);
    }
    const { nodeResponseId, prompt: interactiveResponse } = first;
    const nodeOutputs = this.collectOutputs(this.runtimeNodesMap.keys());
    const interactiveResult: WorkflowInteractiveResponseType = {
      ...interactiveResponse,
      interactiveId: getNanoid(),
      ...(nodeResponseId ? { nodeResponseId } : {}),
      ...(pending.length ? { pending } : {}),
      schedule: this.schedule?.snapshot(),
      entryNodeIds,
      memoryEdges: this.getMemoryEdgesForResume(entryNodeIds),
      nodeOutputs,
      usageId: this.data.usageId
    };

    // Tool call, not need interactive response
    if (!this.runtimeControl.isToolCall && this.isRootRuntime) {
      getWorkflowContext().workflowStreamResponse?.(
        workflowSseEvent.interactive(interactiveResult)
      );
    }

    return interactiveResult;
  }

  /** 调试只回填暂停节点已消费的入边；同一步新产生的状态优先。普通交互沿用原续跑行为。 */
  private getMemoryEdgesForResume(entryNodeIds?: Iterable<string>): RuntimeEdgeItemType[] {
    const resumeNodeIds = new Set(entryNodeIds);
    return this.data.runtimeEdges.map((edge) => {
      const status = (() => {
        if (!resumeNodeIds.has(edge.target)) return edge.status;
        if (!this.isDebugMode) return 'active';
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
