import { createWorkflowRuntimeSummary } from '../utils/summary';
import { batchRun } from '@fastgpt/global/common/system/utils';
import type { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';

import { runWorkflow } from '..';
import { getWorkflowMaxLoopTimes, getWorkflowParallelMaxConcurrency } from '../../constants';
import {
  getNodeResponseChildResponseCount,
  isUnrecoverableWorkflowPersistenceError
} from '../../../chat/nodeResponseStorage';
import {
  clampParallelConcurrency,
  clampParallelRetryTimes,
  buildTaskRuntimeContext,
  parseTaskResponse,
  parseTaskError,
  aggregateParallelResults,
  type ParallelTaskResult,
  type ParallelFullResultItem
} from './service';
import { iterationCharge, pushSubWorkflowUsage } from '../utils';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { WorkflowRunStateSnapshot } from '../utils/containerRunState';
import {
  getWorkflowContext,
  isWorkflowStopping,
  pushWorkflowCallFrame,
  runWithContext
} from '../context';
import { createWorkflowCheckpointContext } from '../../checkpoint/context';

type Props = ModuleDispatchProps<{
  [NodeInputKeyEnum.nestedInputArray]: Array<any>;
  [NodeInputKeyEnum.childrenNodeIdList]: string[];
  [NodeInputKeyEnum.parallelRunMaxConcurrency]?: number;
  [NodeInputKeyEnum.parallelRunMaxRetryTimes]?: number;
}>;

type Response = DispatchNodeResultType<{
  [NodeOutputKeyEnum.parallelSuccessResults]: Array<any>;
  [NodeOutputKeyEnum.parallelFullResults]: ParallelFullResultItem[];
  [NodeOutputKeyEnum.parallelStatus]: string;
}>;

export const dispatchParallelRun = async (props: Props): Promise<Response> => {
  const workflowContext = getWorkflowContext();
  const {
    variableContext: parentVariableContext,
    workflowStreamResponse,
    nodeResponseSink
  } = workflowContext;
  const { params, runtimeNodes, runtimeEdges, node } = props;
  const {
    loopInputArray = [],
    childrenNodeIdList = [],
    parallelRunMaxConcurrency: userConcurrency,
    parallelRunMaxRetryTimes: userRetryTimes
  } = params;

  // Input validation
  if (!Array.isArray(loopInputArray)) {
    return Promise.reject('Input value is not an array');
  }

  // 循环上限与并发上限由统一 getter 从实例配置读取，ENV 只在迁移时 seed
  const maxLength = getWorkflowMaxLoopTimes();
  const maxConcurrency = getWorkflowParallelMaxConcurrency();
  if (loopInputArray.length > maxLength) {
    return Promise.reject(`Input array length cannot be greater than ${maxLength}`);
  }

  const concurrency = clampParallelConcurrency(userConcurrency, maxConcurrency);

  const maxRetryAttempts = clampParallelRetryTimes(userRetryTimes);
  const attemptResults: ParallelTaskResult[] = [];
  const parentMemoryContext = getWorkflowContext().memoryContext;
  const successfulTaskMemories: Array<Record<string, any> | undefined> = [];
  // 仅保留并行节点自身未恢复的异常；子流程失败只参与任务结果汇总。
  let parallelFailure: { rawError: unknown } | undefined;
  const taskResponseIdPrefix = props.nodeResponseParentId || node.nodeId;

  const taskResults = await batchRun({
    arr: loopInputArray,
    fn: async (item: any, index: number) => {
      let lastResult: Awaited<ReturnType<typeof parseTaskResponse>> | undefined;
      // 业务汇总仍需要保留每次 retry 的积分，nodeResponse 本身不再缓存 child points。
      let accumulatedPoints = 0;

      for (let attempt = 0; attempt < maxRetryAttempts + 1; attempt++) {
        if (isWorkflowStopping(workflowContext)) {
          // 停止不能丢弃输入位置，也不能丢失上次尝试的失败信息和已累计积分。
          return lastResult ?? parseTaskError(index, i18nT('workflow:parallel_task_not_reach_end'));
        }
        const { taskRuntimeNodes, taskRuntimeEdges } = buildTaskRuntimeContext({
          runtimeNodes,
          runtimeEdges,
          childrenNodeIdList,
          item,
          index
        });
        const taskResponseId =
          maxRetryAttempts > 0
            ? `${taskResponseIdPrefix}_task_${index}_attempt_${attempt}`
            : `${taskResponseIdPrefix}_task_${index}`;
        const startTime = Date.now();
        const getRunningTime = () => +((Date.now() - startTime) / 1000).toFixed(2);

        try {
          const taskMemoryContext = parentMemoryContext.fork();
          const taskStateSnapshot = new WorkflowRunStateSnapshot({
            variableContext: parentVariableContext,
            workflowStreamResponse,
            nodeOutputs: {
              sourceNodes: taskRuntimeNodes,
              targetNodes: runtimeNodes,
              childrenNodeIdList
            }
          });
          const taskCheckpointContext = createWorkflowCheckpointContext();
          const currentWorkflowContext = getWorkflowContext();
          const charge = iterationCharge({ name: props.node.name, iteration: index });
          const taskContext = currentWorkflowContext.getChildContext({
            parentCharge: currentWorkflowContext.parentCharge ?? charge,
            workflowStreamResponse: taskStateSnapshot.workflowStreamResponse,
            memoryContext: taskMemoryContext,
            variableContext: taskStateSnapshot.variableContext,
            checkpointContext: taskCheckpointContext,
            stepMemoContext: currentWorkflowContext.stepMemoContext?.forkScope(
              maxRetryAttempts > 0 ? `task:${index}:attempt:${attempt}` : `task:${index}`
            ),
            runtimeControl: {
              callStack: pushWorkflowCallFrame(currentWorkflowContext.runtimeControl, {
                kind: 'container'
              })
            },
            nodeResponseSink: currentWorkflowContext.nodeResponseSink.getChildContext({
              workflowRuntimeSummary: createWorkflowRuntimeSummary(),
              defaultParentId: taskResponseId
            })
          });
          const response = await runWithContext(taskContext, () =>
            runWorkflow({
              ...props,
              checkpointContext: taskCheckpointContext,
              nodeResponseParentId: taskResponseId,
              runtimeNodes: taskRuntimeNodes,
              runtimeEdges: taskRuntimeEdges
            })
          );
          const runningTime = getRunningTime();

          // Push usage per attempt (resources were consumed regardless of success)
          const attemptPoints = pushSubWorkflowUsage({
            charge,
            usagePush: props.usagePush,
            response
          });
          const attemptSummaryPoints = Math.max(
            response.workflowRuntimeSummary.totalPoints ?? 0,
            attemptPoints
          );
          accumulatedPoints += attemptSummaryPoints;
          props.nodeSummary.mergeNodeSummary({
            llmInputTokens: response.workflowRuntimeSummary.llmInputTokens,
            llmOutputTokens: response.workflowRuntimeSummary.llmOutputTokens,
            totalPoints: attemptSummaryPoints,
            citeCollectionIds: response.workflowRuntimeSummary.citeCollectionIds
          });

          const result = parseTaskResponse({ index, response });
          const attemptResult = {
            ...result,
            taskResponseId,
            runningTime,
            totalPoints: attemptSummaryPoints
          };
          const taskResult = {
            ...attemptResult,
            totalPoints: accumulatedPoints
          };
          if (isWorkflowStopping(workflowContext)) {
            taskStateSnapshot.discard();
            attemptResults.push(attemptResult);
            return taskResult;
          }
          if (result.success) {
            successfulTaskMemories[index] = response[DispatchNodeResponseKeyEnum.memories];
            await taskStateSnapshot.commit();
          } else {
            taskStateSnapshot.discard();
          }
          attemptResults.push(attemptResult);
          if (result.success) {
            return taskResult;
          }

          // Non-retryable: interactive / payment pause response will never succeed on retry
          if (response.workflowSuspendResult || response.workflowInteractiveResponse) {
            return taskResult;
          }

          lastResult = taskResult;
        } catch (err) {
          // 不可恢复持久化异常（含 DAL I3 / 6225 与权威响应 503）严禁重试，避免新 attempt / memoKey 下重复执行外部写操作。
          if (isUnrecoverableWorkflowPersistenceError(err)) throw err;
          if (isWorkflowStopping(workflowContext)) {
            return (
              lastResult ?? parseTaskError(index, i18nT('workflow:parallel_task_not_reach_end'))
            );
          }
          // 重试成功不遗留本节点的失败状态；最终异常由外层调度统一记录。
          if (attempt === maxRetryAttempts) parallelFailure = { rawError: err };
          const attemptResult = {
            ...parseTaskError(index, err),
            taskResponseId,
            runningTime: getRunningTime(),
            totalPoints: 0
          };
          attemptResults.push(attemptResult);
          lastResult = { ...attemptResult, totalPoints: accumulatedPoints };
        }
        // taskRuntimeNodes / taskRuntimeEdges go out of scope → GC
      }

      return lastResult;
    },
    batchSize: concurrency
  });

  const {
    filteredArray,
    fullResultsArray,
    fullDetail,
    status,
    attemptResponseDetails,
    assistantResponses,
    customFeedbacks
  } = aggregateParallelResults(
    taskResults.filter((item) => item !== undefined),
    {
      taskInputs: loopInputArray,
      parentNodeId: node.nodeId,
      attemptResults
    }
  );
  // 任务包装节点只通过 sink 输出；父 parallelRun 只保留轻量统计和业务摘要。
  const rootChildResponseCount = getNodeResponseChildResponseCount(attemptResponseDetails);
  for (const detail of attemptResponseDetails) {
    await nodeResponseSink.publish([
      {
        response: {
          ...detail,
          childrenResponses: undefined
        },
        parentId: props.nodeResponseParentId
      }
    ]);
  }

  const parallelMemories: Record<string, any> = {};
  for (const memories of successfulTaskMemories) {
    if (memories) {
      Object.assign(parallelMemories, memories);
    }
  }

  const data = {
    [NodeOutputKeyEnum.parallelSuccessResults]: filteredArray,
    [NodeOutputKeyEnum.parallelFullResults]: fullResultsArray,
    [NodeOutputKeyEnum.parallelStatus]: status
  };
  const result = {
    data,
    [DispatchNodeResponseKeyEnum.toolResponse]: fullResultsArray,
    [DispatchNodeResponseKeyEnum.assistantResponses]: assistantResponses,
    [DispatchNodeResponseKeyEnum.memories]:
      Object.keys(parallelMemories).length > 0 ? parallelMemories : undefined,
    [DispatchNodeResponseKeyEnum.nodeResponse]: {
      parallelInput: loopInputArray,
      parallelResult: filteredArray,
      parallelRunDetail: fullDetail,
      childResponseCount: rootChildResponseCount
    },
    [DispatchNodeResponseKeyEnum.customFeedbacks]:
      customFeedbacks.length > 0 ? customFeedbacks : undefined
  };
  return parallelFailure
    ? {
        ...result,
        ...parallelFailure,
        error: { [NodeOutputKeyEnum.errorText]: getErrText(parallelFailure.rawError) }
      }
    : result;
};
