/* Abandoned */
import z from 'zod';
import type { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import { runWorkflow } from '..';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { type AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import { cloneDeep } from 'lodash-es';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import { storeEdges2RuntimeEdges } from '@fastgpt/global/core/workflow/runtime/utils';
import { getNestedEndOutputValue } from '../loop/service';
import { getWorkflowMaxLoopTimes } from '../../constants';
import {
  collectResponseFeedbacks,
  injectNestedStartInputs,
  pushSubWorkflowUsage,
  removeUnfinishedInteractiveHistories
} from '../utils';
import { createWorkflowRuntimeSummary, getWorkflowRuntimeSummary } from '../utils/summary';
import { getWorkflowContext, pushWorkflowCallFrame, runWithContext } from '../context';

type Props = ModuleDispatchProps<{
  [NodeInputKeyEnum.nestedInputArray]: Array<any>;
  [NodeInputKeyEnum.childrenNodeIdList]: string[];
}>;
type Response = DispatchNodeResultType<{
  [NodeOutputKeyEnum.nestedArrayResult]: Array<any>;
}>;

const LegacyLoopCheckpointStateSchema = z.object({
  currentIndex: z.number().int().nonnegative(),
  loopResult: z.array(z.any())
});

export const dispatchLoop = async (props: Props): Promise<Response> => {
  const parentContext = getWorkflowContext();
  const { checkIsStopping, checkpointContext } = parentContext;
  const {
    params,
    runtimeEdges,
    runtimeNodes,
    node: { name }
  } = props;
  const { loopInputArray = [], childrenNodeIdList = [] } = params;

  if (!Array.isArray(loopInputArray)) {
    return Promise.reject('Input value is not an array');
  }

  // Max loop times：与 loopRun/parallelRun 共用实例配置 getter
  const maxLength = getWorkflowMaxLoopTimes();
  if (loopInputArray.length > maxLength) {
    return Promise.reject(`Input array length cannot be greater than ${maxLength}`);
  }

  const restoredState = checkpointContext?.readNodeState(LegacyLoopCheckpointStateSchema);
  const resumeIndex = restoredState?.currentIndex;

  const outputValueArr = restoredState ? [...restoredState.loopResult] : [];
  const assistantResponses: AIChatItemValueItemType[] = [];
  const customFeedbacks: string[] = [];
  let pendingInterrupts: PendingInterruptEntry[] | undefined;
  let hasCompletedResumeIteration = false;
  let iterationHistories = props.histories;
  let index = 0;

  for await (const item of loopInputArray) {
    if (checkIsStopping()) {
      break;
    }
    // Skip already looped
    if (resumeIndex !== undefined && !hasCompletedResumeIteration && index < resumeIndex) {
      index++;
      continue;
    }

    const isResumeIteration =
      Boolean(restoredState) && !hasCompletedResumeIteration && index === resumeIndex;

    // Init entry
    if (isResumeIteration) {
      runtimeNodes.forEach((node) => {
        node.isEntry = false;
      });
    } else {
      runtimeNodes.forEach((node) => {
        node.isEntry = false;
      });
      injectNestedStartInputs({ nodes: runtimeNodes, childrenNodeIdList, item, index });
    }

    const currentIterationIndex = index;
    index++;

    const bodyCheckpointContext = checkpointContext?.forkScope('body', {
      bypass: !isResumeIteration
    });
    // 旧 Loop 保留共享变量兼容行为，仅为每轮执行派生独立的响应统计、容器栈帧与断点作用域。
    const iterationContext = parentContext.getChildContext({
      checkpointContext: bodyCheckpointContext,
      runtimeControl: {
        callStack: pushWorkflowCallFrame(parentContext.runtimeControl, { kind: 'container' })
      },
      nodeResponseSink: parentContext.nodeResponseSink.getChildContext({
        workflowRuntimeSummary: createWorkflowRuntimeSummary(),
        ...(props.nodeResponseParentId !== undefined
          ? { defaultParentId: props.nodeResponseParentId }
          : {})
      })
    });
    const response = await runWithContext(iterationContext, () =>
      runWorkflow({
        ...props,
        histories: iterationHistories,
        traceIteration: { name: '循环 ' + (currentIterationIndex + 1), input: item },
        checkpointContext: bodyCheckpointContext,
        runtimeNodes,
        runtimeEdges: cloneDeep(storeEdges2RuntimeEdges(runtimeEdges))
      })
    );
    const childSummary = getWorkflowRuntimeSummary(response);

    // Concat runtime response
    if (!response.workflowSuspendResult) {
      outputValueArr.push(getNestedEndOutputValue(response));
    }
    assistantResponses.push(...response.assistantResponses);
    const iterationPoints = pushSubWorkflowUsage({
      usagePush: props.usagePush,
      response,
      name,
      iteration: index
    });
    props.nodeSummary.mergeNodeSummary({
      llmInputTokens: childSummary.llmInputTokens,
      llmOutputTokens: childSummary.llmOutputTokens,
      totalPoints: iterationPoints,
      citeCollectionIds: childSummary.citeCollectionIds
    });

    collectResponseFeedbacks(response, customFeedbacks);

    // handle interactive response
    if (response.workflowSuspendResult) {
      pendingInterrupts = response.workflowSuspendResult.pendingInterrupts;
      checkpointContext?.writeNodeState({
        currentIndex: currentIterationIndex,
        loopResult: outputValueArr
      });
      break;
    }

    if (isResumeIteration) {
      bodyCheckpointContext?.clearScope();
      hasCompletedResumeIteration = true;
      iterationHistories = removeUnfinishedInteractiveHistories(iterationHistories);
    }
  }

  if (!pendingInterrupts && !checkIsStopping()) {
    checkpointContext?.clearScope();
  }

  return {
    data: {
      [NodeOutputKeyEnum.nestedArrayResult]: outputValueArr
    },
    [DispatchNodeResponseKeyEnum.interactive]: pendingInterrupts
      ? {
          type: 'suspended',
          pendingInterrupts
        }
      : undefined,
    [DispatchNodeResponseKeyEnum.assistantResponses]: assistantResponses,
    [DispatchNodeResponseKeyEnum.nodeResponse]: {
      loopInput: loopInputArray,
      loopResult: outputValueArr
    },
    [DispatchNodeResponseKeyEnum.customFeedbacks]:
      customFeedbacks.length > 0 ? customFeedbacks : undefined
  };
};
