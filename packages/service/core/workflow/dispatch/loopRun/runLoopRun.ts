import { PendingUsageSchema, workflowSummary } from '../utils/usage';
import z from 'zod';
import {
  createWorkflowRuntimeSummary,
  getWorkflowRuntimeSummary,
  mergeWorkflowRuntimeSummary,
  stripNodeSummaryErrorFields
} from '../utils/summary';
import { cloneDeep } from 'lodash-es';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { FlowNodeTypeEnum, LoopRunModeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import { storeEdges2RuntimeEdges } from '@fastgpt/global/core/workflow/runtime/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { runWorkflow } from '..';
import { getWorkflowMaxLoopTimes } from '../../constants';
import type { DispatchFlowResponse, WorkflowRuntimeSummaryType } from '../type';
import {
  collectResponseFeedbacks,
  getNodeErrResponse,
  iterationCharge,
  pushSubWorkflowUsage,
  removeUnfinishedInteractiveHistories
} from '../utils';
import {
  hasLoopRunBreakChild,
  injectLoopRunStart,
  type LoopRunHistoryItem,
  pickCustomOutputInputs,
  readCustomOutputSnapshot
} from './service';
import { WorkflowRunStateSnapshot } from '../utils/containerRunState';
import {
  getWorkflowContext,
  isWorkflowStopping,
  pushWorkflowCallFrame,
  runWithContext
} from '../context';
import { createRuntimeReferenceGraph } from '../utils/runtime';

type Props = ModuleDispatchProps<{
  [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum;
  [NodeInputKeyEnum.loopRunInputArray]?: Array<any>;
  [NodeInputKeyEnum.childrenNodeIdList]: string[];
}>;

type Response = DispatchNodeResultType<Record<string, any>>;

const LoopRunHistoryItemSchema = z.object({
  iteration: z.number().int().positive(),
  customOutputs: z.record(z.string(), z.any()),
  success: z.boolean(),
  error: z.string().optional()
});

const LoopRunPendingSummarySchema = z.object({
  responseIds: z.array(z.string()),
  finishedNodeIds: z.array(z.string()),
  errorText: z.string().optional(),
  errorCount: z.number(),
  hasLoopRunBreak: z.boolean(),
  hasToolStop: z.boolean(),
  hasNestedEnd: z.boolean(),
  nestedEndOutput: z.any().optional(),
  pluginOutput: z.record(z.string(), z.any()).optional(),
  citeCollectionIds: z.array(z.string()),
  totalPoints: z.number().optional(),
  childResponseCount: z.number().optional(),
  hasModerationBlock: z.boolean().optional(),
  hasToolResultModerated: z.boolean().optional(),
  llmInputTokens: z.number(),
  llmOutputTokens: z.number()
});

const LoopRunCheckpointStateSchema = z.object({
  pendingUsage: PendingUsageSchema,
  iteration: z.number().int().positive(),
  loopHistory: z.array(LoopRunHistoryItemSchema),
  pendingIterationSummary: LoopRunPendingSummarySchema.optional(),
  loopMemories: z.record(z.string(), z.any()).optional()
});

/**
 * 逐轮执行子流程并保留输出快照；本轮未捕获的失败停止迭代，子节点异常在其调度层记录。
 * 恢复时累计历史统计，但失败判断只读取本轮结果，避免旧错误污染后续运行。
 */
export const dispatchLoopRun = async (props: Props): Promise<Response> => {
  const workflowContext = getWorkflowContext();
  const {
    variableContext: parentVariableContext,
    workflowStreamResponse,
    nodeResponseSink,
    checkpointContext
  } = workflowContext;
  const { params, runtimeNodes, runtimeEdges, node } = props;
  const mode = params[NodeInputKeyEnum.loopRunMode] ?? LoopRunModeEnum.array;
  const childrenNodeIdList = params[NodeInputKeyEnum.childrenNodeIdList] ?? [];
  const inputArray = params[NodeInputKeyEnum.loopRunInputArray] ?? [];

  // 最大循环次数由统一 getter 从实例配置读取，ENV 只在迁移时 seed
  const maxLength = getWorkflowMaxLoopTimes();
  const maxIterationsMessage = i18nT('workflow:loop_run_max_iterations_exceeded');

  // Surface precheck failures through `errorText` to match the max-iterations
  // protocol, so `catchError` and downstream error-handle routing see them.
  const preCheckError = (() => {
    if (mode === LoopRunModeEnum.array && !Array.isArray(inputArray)) {
      return i18nT('workflow:loop_run_input_not_array');
    }
    if (mode === LoopRunModeEnum.array && inputArray.length > maxLength) {
      return maxIterationsMessage;
    }
    // Without a break node, conditional mode can only stop at WORKFLOW_MAX_LOOP_TIMES.
    if (
      mode === LoopRunModeEnum.conditional &&
      !hasLoopRunBreakChild(runtimeNodes, childrenNodeIdList)
    ) {
      return i18nT('workflow:loop_run_conditional_requires_break');
    }
    return undefined;
  })();

  if (preCheckError) {
    return getNodeErrResponse({
      error: preCheckError,
      responseData: {
        ...(mode === LoopRunModeEnum.array ? { loopRunInput: inputArray } : {})
      }
    });
  }

  // Isolate from parent so concurrent siblings don't mutate our view.
  const isolatedNodes = cloneDeep(runtimeNodes);
  const isolatedEdges = cloneDeep(runtimeEdges);

  const customOutputInputs = pickCustomOutputInputs(node.inputs, node.outputs);
  const referenceGraph = createRuntimeReferenceGraph({
    runtimeEdges,
    runtimeNodesMap: props.runtimeNodesMap
  });

  const restoredState = checkpointContext?.readNodeState(LoopRunCheckpointStateSchema);
  const loopHistory: LoopRunHistoryItem[] = restoredState ? [...restoredState.loopHistory] : [];
  const assistantResponses: AIChatItemValueItemType[] = [];
  const customFeedbacks: string[] = [];
  let childResponseCount = 0;
  let pendingInterrupts: PendingInterruptEntry[] | undefined;
  // Pre-interrupt runtime summary survives across resume here, so loopRun can still
  // calculate finished nodes, child stats and wall time without retaining full child details.
  let pendingIterationSummary: WorkflowRuntimeSummaryType | undefined =
    restoredState?.pendingIterationSummary;
  // 本次调用的失败文本与可选原始异常不进入 checkpoint；业务失败不伪造 Error。
  let loopFailure: { text: string; rawError?: Error } | undefined;
  const getWrapperSummary = ({
    isResumeIteration,
    response
  }: {
    isResumeIteration: boolean;
    response: DispatchFlowResponse;
  }) => {
    const currentSummary = getWorkflowRuntimeSummary(response);
    const fullSummary = isResumeIteration
      ? mergeWorkflowRuntimeSummary({
          // 恢复只累计历史统计和完成节点；本轮错误状态从当前 child workflow 重新计算。
          nodeSummary: stripNodeSummaryErrorFields(pendingIterationSummary),
          workflowRuntimeSummary: currentSummary
        })
      : currentSummary;

    // 同一个 iterationResponseId 会在暂停和恢复后各写一条 wrapper row；读取时数值字段按
    // id/parentId 累加，所以恢复后的 wrapper 必须只写本次 resume 产生的增量统计。
    return {
      fullSummary,
      wrapperSummary: isResumeIteration ? currentSummary : fullSummary
    };
  };

  const resumeIteration = restoredState?.iteration;
  let iteration = resumeIteration ?? 1;
  let hasCompletedResumeIteration = false;
  let iterationHistories = props.histories;
  const loopMemoryContext = getWorkflowContext().memoryContext.fork();
  if (restoredState?.loopMemories) {
    loopMemoryContext.merge(restoredState.loopMemories);
  }
  while (true) {
    if (isWorkflowStopping(workflowContext)) {
      break;
    }
    // Check exhaustion before maxLength so `inputArray.length === maxLength` runs cleanly.
    const arrayItem = (() => {
      if (mode !== LoopRunModeEnum.array) {
        return { exhausted: false as const, index: undefined, item: undefined };
      }
      const index = iteration - 1;
      if (index >= inputArray.length) return { exhausted: true as const };
      return { exhausted: false as const, index, item: inputArray[index] };
    })();
    if (arrayItem.exhausted) break;
    const currentIndex = arrayItem.index;
    const currentItem = arrayItem.item;

    if (iteration > maxLength) {
      // 预算耗尽属于循环自身异常，返回原始 Error，同时保留此前的输出快照和历史。
      loopFailure = { text: maxIterationsMessage, rawError: new Error(maxIterationsMessage) };
      break;
    }

    const isResumeIteration =
      Boolean(restoredState) && !hasCompletedResumeIteration && iteration === resumeIteration;
    const loopRunNodeResponseId = props.nodeResponseParentId || node.nodeId;
    const iterationResponseId = `${loopRunNodeResponseId}:iter:${iteration}`;
    const iterationStartTime = Date.now();

    if (isResumeIteration) {
      // 恢复迭代清空全部 isEntry，由内层 WorkflowQueue 依据 body 作用域的 DagCursor 精确派发暂停节点。
      isolatedNodes.forEach((n) => {
        n.isEntry = false;
      });
    } else {
      isolatedNodes.forEach((n) => {
        n.isEntry = false;
      });
      injectLoopRunStart({
        nodes: isolatedNodes,
        childrenNodeIdList,
        mode,
        item: currentItem,
        index: currentIndex,
        iteration
      });
    }

    // 仅恢复迭代允许读取 body 作用域断点；后续迭代一律 bypass: true 彻底隔离旧断点。
    const bodyCheckpointContext = checkpointContext?.forkScope('body', {
      bypass: !isResumeIteration
    });
    const iterationMemoryContext = loopMemoryContext.fork();
    const iterationStateSnapshot = new WorkflowRunStateSnapshot({
      variableContext: parentVariableContext,
      workflowStreamResponse,
      nodeOutputs: {
        sourceNodes: isolatedNodes,
        targetNodes: runtimeNodes,
        childrenNodeIdList
      }
    });
    const iterationVariableState = iterationStateSnapshot.variableContext;
    const currentWorkflowContext = getWorkflowContext();
    const summary = workflowSummary({
      usageId: props.usageId,
      scopePath: checkpointContext?.scopePath,
      call: { kind: 'loop', nodeId: props.node.nodeId, iteration },
      pending: isResumeIteration ? restoredState?.pendingUsage : undefined
    });
    const charge = iterationCharge({
      name: props.node.name,
      iteration: iteration,
      summaryId: summary.summaryId
    });
    const iterationContext = currentWorkflowContext.getChildContext({
      parentCharge: currentWorkflowContext.parentCharge ?? charge,
      workflowStreamResponse: iterationStateSnapshot.workflowStreamResponse,
      memoryContext: iterationMemoryContext,
      variableContext: iterationVariableState,
      checkpointContext: bodyCheckpointContext,
      stepMemoContext: currentWorkflowContext.stepMemoContext?.forkScope(`iter:${iteration}`),
      runtimeControl: {
        callStack: pushWorkflowCallFrame(currentWorkflowContext.runtimeControl, {
          kind: 'container'
        })
      },
      nodeResponseSink: currentWorkflowContext.nodeResponseSink.getChildContext({
        workflowRuntimeSummary: createWorkflowRuntimeSummary(),
        defaultParentId: iterationResponseId
      })
    });
    const response = await runWithContext(iterationContext, () =>
      runWorkflow({
        ...props,
        histories: iterationHistories,
        checkpointContext: bodyCheckpointContext,
        nodeResponseParentId: iterationResponseId,
        runtimeNodes: isolatedNodes,
        runtimeEdges: cloneDeep(storeEdges2RuntimeEdges(isolatedEdges))
      })
    );
    // Merge pre-interrupt runtime summary so resumed iteration still sees the full
    // set of finished nodes and stats without keeping full child nodeResponse data.
    const { fullSummary: iterationSummary, wrapperSummary } = getWrapperSummary({
      isResumeIteration,
      response
    });
    const childRuntimeSummary = getWorkflowRuntimeSummary(response);
    const iterationChildResponseCount = wrapperSummary.childResponseCount;
    const iterationRunningTime = +((Date.now() - iterationStartTime) / 1000).toFixed(2);
    assistantResponses.push(...response.assistantResponses);
    const iterationTotalPoints = pushSubWorkflowUsage({
      charge,
      usagePush: props.usagePush,
      response
    });
    props.nodeSummary.mergeNodeSummary({
      llmInputTokens: childRuntimeSummary.llmInputTokens,
      llmOutputTokens: childRuntimeSummary.llmOutputTokens,
      totalPoints: Math.max(childRuntimeSummary.totalPoints ?? 0, iterationTotalPoints),
      citeCollectionIds: childRuntimeSummary.citeCollectionIds
    });
    collectResponseFeedbacks(response, customFeedbacks);

    // Apply `finishedNodeIds` over the merged children so pre-interrupt nodes count
    // as finished for the customOutputs snapshot.
    const finishedNodeIds = new Set(iterationSummary.finishedNodeIds);
    const customOutputs = readCustomOutputSnapshot({
      customOutputInputs,
      runtimeNodes: isolatedNodes,
      variableState: iterationVariableState,
      finishedNodeIds,
      childrenNodeIdList,
      referenceScope: { node, chatConfig: props.chatConfig, ...referenceGraph },
      isDebugMode: props.isDebugMode
    });

    // Wrap this iteration as a virtual task node so the whole-response tree
    // shows a per-iteration layer through sink. Parent loopRun only keeps
    // summary stats and business history.
    const pushIterationDetail = async (opts: { error?: string }) => {
      const wrapper = {
        id: iterationResponseId,
        nodeId: iterationResponseId,
        moduleType: FlowNodeTypeEnum.loopRun,
        moduleName: i18nT('workflow:parallel_task'),
        moduleNameArgs: { index: iteration },
        runningTime: Math.round(iterationRunningTime * 100) / 100,
        loopInputValue: mode === LoopRunModeEnum.array ? currentItem : undefined,
        loopOutputValue: customOutputs,
        // 迭代错误只是详情；循环节点自身响应负责上报或被 catch 分支捕获，避免父级重复计数。
        ...(opts.error !== undefined ? { errorText: opts.error, errorCaptured: true } : {}),
        childResponseCount: iterationChildResponseCount
      };
      childResponseCount += 1 + (wrapper.childResponseCount || 0);
      await nodeResponseSink.publish([
        {
          response: wrapper,
          parentId: props.nodeResponseParentId
        }
      ]);
    };

    // Pause: stash accumulated children so the next resume still sees pre-interrupt
    // nodes (supports multiple interrupts in the same iteration). 暂停时也写一次 wrapper，
    // 作为本轮 child nodeResponses 的 parent；恢复完成后会用同一个 iterationResponseId
    // 再写增量 wrapper，读取时按 id/parentId 累加统计并合并 children。
    if (response.workflowSuspendResult) {
      pendingInterrupts = response.workflowSuspendResult.pendingInterrupts;
      pendingIterationSummary = iterationSummary;
      loopMemoryContext.merge(response[DispatchNodeResponseKeyEnum.memories]);
      const pausedLoopMemories = loopMemoryContext.getDelta();
      checkpointContext?.writeNodeState({
        ...summary.checkpoint(),
        iteration,
        loopHistory,
        pendingIterationSummary,
        ...(Object.keys(pausedLoopMemories).length > 0 ? { loopMemories: pausedLoopMemories } : {})
      });
      // 交互暂停是可恢复 checkpoint，需要保留暂停前已完成节点的变量和外部 output 变更。
      await iterationStateSnapshot.commit();
      await pushIterationDetail({});
      break;
    }

    // 子流程仅透传失败状态，保留原始节点的错误上报归属。
    if (childRuntimeSummary.errorCount) {
      iterationStateSnapshot.discard();
      const errText = getErrText(childRuntimeSummary.errorText);
      loopFailure = { text: errText };
      await pushIterationDetail({ error: errText });
      loopHistory.push({
        iteration,
        customOutputs,
        success: false,
        error: errText
      });
      break;
    }

    // 停止信号生效时保留本轮已收集的部分对话输出与子响应包装，不再写回父状态或进入下一轮。
    if (isWorkflowStopping(workflowContext)) {
      iterationStateSnapshot.discard();
      if ((iterationChildResponseCount ?? 0) > 0 || response.assistantResponses.length > 0) {
        await pushIterationDetail({});
      }
      break;
    }

    await pushIterationDetail({});
    loopHistory.push({ iteration, customOutputs, success: true });
    loopMemoryContext.merge(response[DispatchNodeResponseKeyEnum.memories]);
    await iterationStateSnapshot.commit();

    if (isResumeIteration) {
      bodyCheckpointContext?.clearScope();
      hasCompletedResumeIteration = true;
      iterationHistories = removeUnfinishedInteractiveHistories(iterationHistories);
    }

    if (iterationSummary.hasLoopRunBreak) break;

    pendingIterationSummary = undefined;
    iteration++;
  }

  // 循环未挂起时清理当前作用域及其全部后代，绝不误删兄弟分支。
  if (!pendingInterrupts && !isWorkflowStopping(workflowContext)) {
    checkpointContext?.clearScope();
  }

  const lastEntry = loopHistory[loopHistory.length - 1];
  const lastSnapshot: Record<string, any> = lastEntry?.customOutputs ?? {};

  const data: Record<string, any> = {
    ...lastSnapshot
  };

  const errorText = loopFailure?.text;
  const loopMemories = loopMemoryContext.getDelta();
  const result = {
    data,
    // 循环失败时不产出 toolResponse，交给工具运行器的 errorMessage 兜底，避免用空快照挡住错误信息
    ...(errorText !== undefined ? {} : { [DispatchNodeResponseKeyEnum.toolResponse]: data }),
    [DispatchNodeResponseKeyEnum.assistantResponses]: assistantResponses,
    [DispatchNodeResponseKeyEnum.memories]:
      Object.keys(loopMemories).length > 0 ? loopMemories : undefined,
    [DispatchNodeResponseKeyEnum.interactive]: pendingInterrupts
      ? {
          type: 'suspended' as const,
          pendingInterrupts
        }
      : undefined,
    [DispatchNodeResponseKeyEnum.nodeResponse]: {
      loopRunInput: mode === LoopRunModeEnum.array ? inputArray : undefined,
      loopRunIterations: loopHistory.length,
      loopRunHistory: loopHistory,
      childResponseCount,
      ...(errorText !== undefined ? { errorText } : {})
    },
    [DispatchNodeResponseKeyEnum.customFeedbacks]:
      customFeedbacks.length > 0 ? customFeedbacks : undefined
  };
  return loopFailure
    ? {
        ...result,
        error: { [NodeOutputKeyEnum.errorText]: loopFailure.text },
        ...(loopFailure.rawError ? { rawError: loopFailure.rawError } : {})
      }
    : result;
};
