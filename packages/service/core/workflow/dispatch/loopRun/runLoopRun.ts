import { createWorkflowRuntimeSummary } from '../utils/summary';
import { cloneDeep } from 'lodash-es';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import type { WorkflowInteractiveResponseType } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import {
  rewriteNodeOutputByHistories,
  storeEdges2RuntimeEdges
} from '@fastgpt/global/core/workflow/runtime/utils';
import { LoopRunModeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { runWorkflow } from '..';
import { getWorkflowMaxLoopTimes } from '../../constants';
import type { DispatchFlowResponse } from '../type';
import {
  collectResponseFeedbacks,
  getNodeErrResponse,
  pushSubWorkflowUsage,
  removeUnfinishedInteractiveHistories
} from '../utils';
import {
  getWorkflowRuntimeSummary,
  mergeWorkflowRuntimeSummary,
  stripNodeSummaryErrorFields
} from '../utils/summary';
import {
  hasLoopRunBreakChild,
  injectLoopRunStart,
  type LoopRunHistoryItem,
  pickCustomOutputInputs,
  readCustomOutputSnapshot
} from './service';
import { WorkflowRunStateSnapshot } from '../utils/containerRunState';
import { getWorkflowContext, isWorkflowStopping, runWithContext } from '../context';
import { createRuntimeReferenceGraph } from '../utils/runtime';

type Props = ModuleDispatchProps<{
  [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum;
  [NodeInputKeyEnum.loopRunInputArray]?: Array<any>;
  [NodeInputKeyEnum.childrenNodeIdList]: string[];
}>;

type Response = DispatchNodeResultType<Record<string, any>>;

/**
 * 逐轮执行子流程并保留输出快照；本轮未捕获的失败停止迭代，子节点异常在其调度层记录。
 * 恢复时累计历史统计，但失败判断只读取本轮结果，避免旧错误污染后续运行。
 */
export const dispatchLoopRun = async (props: Props): Promise<Response> => {
  const workflowContext = getWorkflowContext();
  const {
    variableContext: parentVariableContext,
    workflowStreamResponse,
    nodeResponseSink
  } = workflowContext;
  const { params, runtimeNodes, runtimeEdges, node, lastInteractive } = props;
  const { name } = node;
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
  let isolatedNodes = cloneDeep(runtimeNodes);
  const isolatedEdges = cloneDeep(runtimeEdges);

  const customOutputInputs = pickCustomOutputInputs(node.inputs, node.outputs);
  const referenceGraph = createRuntimeReferenceGraph({
    runtimeEdges,
    runtimeNodesMap: props.runtimeNodesMap
  });

  let interactiveData =
    lastInteractive?.type === 'loopRunInteractive' ? lastInteractive.params : undefined;

  // On resume, the inner loop-body outputs (e.g. loopRunStart.currentIteration) were
  // captured into childrenResponse.nodeOutputs by the inner handleInteractiveResult.
  // The top-level restore in chat/completions only reads the outer nodeOutputs, which
  // doesn't cover the loop body — apply the inner snapshot here so downstream refs
  // in the resumed iteration resolve correctly.
  if (interactiveData?.childrenResponse) {
    isolatedNodes = rewriteNodeOutputByHistories(isolatedNodes, interactiveData.childrenResponse);
  }

  const loopHistory: LoopRunHistoryItem[] = interactiveData
    ? ((interactiveData.loopHistory as LoopRunHistoryItem[]) ?? [])
    : [];
  const assistantResponses: AIChatItemValueItemType[] = [];
  const customFeedbacks: string[] = [];
  let childResponseCount = 0;
  let interactiveResponse: WorkflowInteractiveResponseType | undefined;
  // Pre-interrupt runtime summary survives across resume here, so loopRun can still
  // calculate finished nodes, child stats and wall time without retaining full child details.
  let pendingIterationSummary = interactiveData?.pendingIterationSummary;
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

  const resumeIteration = interactiveData?.iteration;
  let iteration = resumeIteration ?? 1;
  let iterationHistories = props.histories;
  const loopMemoryContext = getWorkflowContext().memoryContext.fork();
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

    const isResumeIteration = !!interactiveData && iteration === resumeIteration;
    const loopRunNodeResponseId = props.nodeResponseParentId || node.nodeId;
    const iterationResponseId = `${loopRunNodeResponseId}:iter:${iteration}`;
    const iterationStartTime = Date.now();

    if (isResumeIteration) {
      isolatedNodes.forEach((n) => {
        if (interactiveData?.childrenResponse?.entryNodeIds.includes(n.nodeId)) {
          n.isEntry = true;
        }
      });
    } else {
      injectLoopRunStart({
        nodes: isolatedNodes,
        childrenNodeIdList,
        mode,
        item: currentItem,
        index: currentIndex,
        iteration
      });
    }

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
    const iterationContext = getWorkflowContext().getChildContext({
      workflowStreamResponse: iterationStateSnapshot.workflowStreamResponse,
      memoryContext: iterationMemoryContext,
      variableContext: iterationVariableState,
      nodeResponseSink: getWorkflowContext().nodeResponseSink.getChildContext({
        workflowRuntimeSummary: createWorkflowRuntimeSummary(),
        defaultParentId: iterationResponseId
      })
    });
    const response = await runWithContext(iterationContext, () =>
      runWorkflow({
        ...props,
        histories: iterationHistories,
        lastInteractive: interactiveData?.childrenResponse,
        nodeResponseParentId: iterationResponseId,
        runtimeNodes: isolatedNodes,
        runtimeEdges: cloneDeep(
          storeEdges2RuntimeEdges(isolatedEdges, interactiveData?.childrenResponse)
        )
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
      usagePush: props.usagePush,
      response,
      name,
      iteration
    });
    props.nodeSummary.mergeNodeSummary({
      llmInputTokens: childRuntimeSummary.llmInputTokens,
      llmOutputTokens: childRuntimeSummary.llmOutputTokens,
      totalPoints: iterationTotalPoints,
      citeCollectionIds: childRuntimeSummary.citeCollectionIds,
      hasAgentSandbox: iterationSummary.hasAgentSandbox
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
    if (response.workflowInteractiveResponse) {
      interactiveResponse = response.workflowInteractiveResponse;
      pendingIterationSummary = iterationSummary;
      loopMemoryContext.merge(response[DispatchNodeResponseKeyEnum.memories]);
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

    if (iterationSummary.hasLoopRunBreak) break;

    // Resume state is one-shot; clear so subsequent iterations enter clean.
    // injectLoopRunStart only re-sets loopRunStart, so explicitly drop stale
    // isEntry flags the resume branch set on other children (e.g. formInput).
    if (isResumeIteration) {
      isolatedNodes.forEach((n) => {
        if (n.flowNodeType !== FlowNodeTypeEnum.loopRunStart) {
          n.isEntry = false;
        }
      });
      iterationHistories = removeUnfinishedInteractiveHistories(iterationHistories);
    }
    interactiveData = undefined;
    pendingIterationSummary = undefined;

    iteration++;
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
    [DispatchNodeResponseKeyEnum.interactive]: interactiveResponse
      ? {
          type: 'loopRunInteractive' as const,
          params: {
            loopHistory,
            childrenResponse: interactiveResponse,
            iteration,
            pendingIterationSummary
          }
        }
      : undefined,
    ...(!interactiveResponse && lastInteractive
      ? {
          [DispatchNodeResponseKeyEnum.rewriteHistories]:
            removeUnfinishedInteractiveHistories(iterationHistories)
        }
      : {}),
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
