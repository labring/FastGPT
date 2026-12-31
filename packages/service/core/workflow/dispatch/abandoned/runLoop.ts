import { PendingUsageSchema, workflowSummary } from '../utils/usage';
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
  iterationCharge,
  pushSubWorkflowUsage,
  removeUnfinishedInteractiveHistories
} from '../utils';
import { createWorkflowRuntimeSummary, getWorkflowRuntimeSummary } from '../utils/summary';
import { WorkflowRunStateSnapshot } from '../utils/containerRunState';
import {
  getWorkflowContext,
  isWorkflowStopping,
  pushWorkflowCallFrame,
  runWithContext
} from '../context';

type Props = ModuleDispatchProps<{
  [NodeInputKeyEnum.nestedInputArray]: Array<any>;
  [NodeInputKeyEnum.childrenNodeIdList]: string[];
}>;
type Response = DispatchNodeResultType<{
  [NodeOutputKeyEnum.nestedArrayResult]: Array<any>;
}>;

const LegacyLoopCheckpointStateSchema = z.object({
  pendingUsage: PendingUsageSchema,
  currentIndex: z.number().int().nonnegative(),
  loopResult: z.array(z.any()),
  loopMemories: z.record(z.string(), z.unknown()).optional()
});

/** 旧循环在私有图上顺序执行，逐轮提交状态，按原输入顺序收集 nestedEnd 输出。 */
export const dispatchLoop = async (props: Props): Promise<Response> => {
  const parentContext = getWorkflowContext();
  const { checkpointContext } = parentContext;
  const { params, runtimeEdges, runtimeNodes } = props;
  const { loopInputArray = [], childrenNodeIdList = [] } = params;

  if (!Array.isArray(loopInputArray)) {
    return Promise.reject('Input value is not an array');
  }

  // Max loop times：与 loopRun/parallelRun 共用实例配置 getter
  const maxLength = getWorkflowMaxLoopTimes();
  if (loopInputArray.length > maxLength) {
    return Promise.reject(`Input array length cannot be greater than ${maxLength}`);
  }

  // 子队列会消费并清空 isEntry，并发的旧循环不能共用父图上的入口。
  let isolatedNodes = cloneDeep(runtimeNodes);
  const isolatedEdges = cloneDeep(runtimeEdges);
  const childIds = new Set(childrenNodeIdList);
  const restoredState = checkpointContext?.readNodeState(LegacyLoopCheckpointStateSchema);
  const resumeIndex = restoredState?.currentIndex;
  const loopMemory = parentContext.memoryContext.fork();
  loopMemory.merge(restoredState?.loopMemories);

  const outputValueArr = restoredState ? [...restoredState.loopResult] : [];
  const assistantResponses: AIChatItemValueItemType[] = [];
  const customFeedbacks: string[] = [];
  let pendingInterrupts: PendingInterruptEntry[] | undefined;
  let hasCompletedResumeIteration = false;
  let iterationHistories = props.histories;
  let index = 0;

  for await (const item of loopInputArray) {
    if (isWorkflowStopping(parentContext)) {
      break;
    }
    // Skip already looped
    if (resumeIndex !== undefined && !hasCompletedResumeIteration && index < resumeIndex) {
      index++;
      continue;
    }

    const isResumeIteration =
      Boolean(restoredState) && !hasCompletedResumeIteration && index === resumeIndex;

    // 外部输出和变量都以本轮开始时的父状态为准，循环体仍使用私有节点。
    isolatedNodes.forEach((node) => {
      node.isEntry = false;
      if (childIds.has(node.nodeId)) return;
      const parentNode = props.runtimeNodesMap.get(node.nodeId);
      if (parentNode) node.outputs = cloneDeep(parentNode.outputs);
    });
    // 恢复轮由 body 的 DagCursor 指定入口，不能重跑开始节点。
    if (!isResumeIteration) {
      injectNestedStartInputs({ nodes: isolatedNodes, childrenNodeIdList, item, index });
    }

    const currentIterationIndex = index;
    index++;

    const bodyCheckpointContext = checkpointContext?.forkScope('body', {
      bypass: !isResumeIteration
    });
    const snapshot = new WorkflowRunStateSnapshot({
      variableContext: parentContext.variableContext,
      workflowStreamResponse: parentContext.workflowStreamResponse,
      nodeOutputs: { sourceNodes: isolatedNodes, targetNodes: runtimeNodes, childrenNodeIdList }
    });
    const summary = workflowSummary({
      usageId: props.usageId,
      scopePath: checkpointContext?.scopePath,
      call: { kind: 'legacyLoop', nodeId: props.node.nodeId, iteration: index },
      pending: isResumeIteration ? restoredState?.pendingUsage : undefined
    });
    const charge = iterationCharge({
      name: props.node.name,
      iteration: index,
      summaryId: summary.summaryId
    });
    const iterationContext = parentContext.getChildContext({
      parentCharge: parentContext.parentCharge ?? charge,
      variableContext: snapshot.variableContext,
      workflowStreamResponse: snapshot.workflowStreamResponse,
      memoryContext: loopMemory.fork(),
      checkpointContext: bodyCheckpointContext,
      stepMemoContext: parentContext.stepMemoContext?.forkScope(`iter:${currentIterationIndex}`),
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
        checkpointContext: bodyCheckpointContext,
        runtimeNodes: isolatedNodes,
        runtimeEdges: cloneDeep(storeEdges2RuntimeEdges(isolatedEdges))
      })
    ).catch((error) => {
      snapshot.discard();
      throw error;
    });
    const childSummary = getWorkflowRuntimeSummary(response);

    // Concat runtime response
    if (!response.workflowSuspendResult) {
      outputValueArr.push(getNestedEndOutputValue(response));
    }
    assistantResponses.push(...response.assistantResponses);
    const iterationPoints = pushSubWorkflowUsage({ charge, usagePush: props.usagePush, response });
    props.nodeSummary.mergeNodeSummary({
      llmInputTokens: childSummary.llmInputTokens,
      llmOutputTokens: childSummary.llmOutputTokens,
      totalPoints: Math.max(childSummary.totalPoints ?? 0, iterationPoints),
      citeCollectionIds: childSummary.citeCollectionIds
    });

    collectResponseFeedbacks(response, customFeedbacks);

    // 暂停前的写入随断点保留。失败轮仍按旧协议收集结果，但后续轮不能读到未提交的输出。
    if (
      response.workflowSuspendResult ||
      (!childSummary.errorCount && !isWorkflowStopping(parentContext))
    ) {
      await snapshot.commit();
      loopMemory.merge(response[DispatchNodeResponseKeyEnum.memories]);
    } else {
      snapshot.discard();
      if (childSummary.errorCount && index < loopInputArray.length) {
        isolatedNodes = cloneDeep(runtimeNodes);
      }
    }

    if (response.workflowSuspendResult) {
      pendingInterrupts = response.workflowSuspendResult.pendingInterrupts;
      const loopMemories = loopMemory.getDelta();
      checkpointContext?.writeNodeState({
        ...summary.checkpoint(),
        currentIndex: currentIterationIndex,
        loopResult: outputValueArr,
        ...(Object.keys(loopMemories).length ? { loopMemories } : {})
      });
      break;
    }

    if (isResumeIteration) {
      bodyCheckpointContext?.clearScope();
      hasCompletedResumeIteration = true;
      iterationHistories = removeUnfinishedInteractiveHistories(iterationHistories);
    }
  }

  if (!pendingInterrupts && !isWorkflowStopping(parentContext)) {
    checkpointContext?.clearScope();
  }

  const memories = loopMemory.getDelta();
  return {
    [DispatchNodeResponseKeyEnum.memories]: Object.keys(memories).length ? memories : undefined,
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
