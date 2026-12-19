/* Abandoned */
import type { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import { runWorkflow } from '..';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { type AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import { cloneDeep } from 'lodash-es';
import { type WorkflowInteractiveResponseType } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import {
  rewriteNodeOutputByHistories,
  storeEdges2RuntimeEdges
} from '@fastgpt/global/core/workflow/runtime/utils';
import { getNestedEndOutputValue } from '../loop/service';
import { getWorkflowMaxLoopTimes } from '../../constants';
import { collectResponseFeedbacks, injectNestedStartInputs, pushSubWorkflowUsage } from '../utils';
import { createWorkflowRuntimeSummary, getWorkflowRuntimeSummary } from '../utils/summary';
import { WorkflowRunStateSnapshot } from '../utils/containerRunState';
import { getWorkflowContext, isWorkflowStopping, runWithContext } from '../context';

type Props = ModuleDispatchProps<{
  [NodeInputKeyEnum.nestedInputArray]: Array<any>;
  [NodeInputKeyEnum.childrenNodeIdList]: string[];
}>;
type Response = DispatchNodeResultType<{
  [NodeOutputKeyEnum.nestedArrayResult]: Array<any>;
}>;

/** 旧循环在私有图上顺序执行，逐轮提交状态，按原输入顺序收集 nestedEnd 输出。 */
export const dispatchLoop = async (props: Props): Promise<Response> => {
  const parentContext = getWorkflowContext();
  const {
    params,
    runtimeEdges,
    lastInteractive,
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

  // 子队列会消费并清空 isEntry，并发的旧循环不能共用父图上的入口。
  let isolatedNodes = cloneDeep(runtimeNodes);
  const isolatedEdges = cloneDeep(runtimeEdges);
  const childIds = new Set(childrenNodeIdList);
  const loopMemory = parentContext.memoryContext.fork();

  let interactiveData =
    lastInteractive?.type === 'loopInteractive' ? lastInteractive?.params : undefined;
  let lastIndex = interactiveData?.currentIndex;

  // 父图只保存容器输出。恢复当前轮时，交互前的节点值来自循环体自己的断点。
  if (interactiveData?.childrenResponse) {
    isolatedNodes = rewriteNodeOutputByHistories(isolatedNodes, interactiveData.childrenResponse);
  }
  const outputValueArr = [...(interactiveData?.loopResult ?? [])];
  const assistantResponses: AIChatItemValueItemType[] = [];
  const customFeedbacks: string[] = [];
  let interactiveResponse: WorkflowInteractiveResponseType | undefined = undefined;
  let index = 0;

  for await (const item of loopInputArray) {
    if (isWorkflowStopping(parentContext)) {
      break;
    }
    // Skip already looped
    if (lastIndex && index < lastIndex) {
      index++;
      continue;
    }

    // It takes effect only once in current loop
    const isInteractiveResponseIndex = !!interactiveData && index === interactiveData?.currentIndex;

    // 外部输出和变量都以本轮开始时的父状态为准，循环体仍使用私有节点。
    isolatedNodes.forEach((node) => {
      node.isEntry = false;
      if (childIds.has(node.nodeId)) return;
      const parentNode = props.runtimeNodesMap.get(node.nodeId);
      if (parentNode) node.outputs = cloneDeep(parentNode.outputs);
    });

    // Init entry
    if (isInteractiveResponseIndex) {
      isolatedNodes.forEach((node) => {
        if (interactiveData?.childrenResponse?.entryNodeIds.includes(node.nodeId)) {
          node.isEntry = true;
        }
      });
    } else {
      injectNestedStartInputs({ nodes: isolatedNodes, childrenNodeIdList, item, index });
    }

    index++;

    const snapshot = new WorkflowRunStateSnapshot({
      variableContext: parentContext.variableContext,
      workflowStreamResponse: parentContext.workflowStreamResponse,
      nodeOutputs: { sourceNodes: isolatedNodes, targetNodes: runtimeNodes, childrenNodeIdList }
    });
    const iterationContext = parentContext.getChildContext({
      variableContext: snapshot.variableContext,
      workflowStreamResponse: snapshot.workflowStreamResponse,
      memoryContext: loopMemory.fork(),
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
        lastInteractive: interactiveData?.childrenResponse,
        runtimeNodes: isolatedNodes,
        runtimeEdges: cloneDeep(
          storeEdges2RuntimeEdges(isolatedEdges, interactiveData?.childrenResponse)
        )
      })
    ).catch((error) => {
      snapshot.discard();
      throw error;
    });
    const childSummary = getWorkflowRuntimeSummary(response);

    // Concat runtime response
    if (!response.workflowInteractiveResponse) {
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
      citeCollectionIds: childSummary.citeCollectionIds,
      hasAgentSandbox: childSummary.hasAgentSandbox
    });

    collectResponseFeedbacks(response, customFeedbacks);

    // 暂停前的写入随交互状态保留。失败轮仍按旧协议收集结果，但后续轮不能读到未提交的输出。
    if (
      response.workflowInteractiveResponse ||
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

    // handle interactive response
    if (response.workflowInteractiveResponse) {
      interactiveResponse = response.workflowInteractiveResponse;
      break;
    }

    // Clear last interactive data, avoid being influenced by the previous round of interaction
    interactiveData = undefined;
    lastIndex = undefined;
  }

  const memories = loopMemory.getDelta();
  return {
    [DispatchNodeResponseKeyEnum.memories]: Object.keys(memories).length ? memories : undefined,
    data: {
      [NodeOutputKeyEnum.nestedArrayResult]: outputValueArr
    },
    [DispatchNodeResponseKeyEnum.interactive]: interactiveResponse
      ? {
          type: 'loopInteractive',
          params: {
            currentIndex: index - 1,
            childrenResponse: interactiveResponse,
            loopResult: outputValueArr
          }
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
