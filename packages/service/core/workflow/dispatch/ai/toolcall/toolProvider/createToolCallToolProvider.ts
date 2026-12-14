import { createWorkflowRuntimeSummary } from '../../../utils/summary';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import type { AgentLoopInteractiveToolExecuteParams } from '../../../../../ai/llm/agentLoop/interface';
import type { DispatchToolModuleProps } from '../type';
import { useToolCatalog } from '../hooks/useToolCatalog';
import type { ToolCallToolProvider } from './type';
import {
  createAgentLoopCoreReadFileExecutor,
  createAgentLoopCoreWorkflowSystemToolExecutor,
  createAgentLoopCoreWorkflowToolRunner,
  type CreateAgentLoopCoreWorkflowToolRunnerParams
} from '../../agentLoopCore/interface';
import { runWorkflow } from '../../../index';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  DispatchNodeResponseKeyEnum,
  SseResponseEventEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import type { WorkflowResponseType } from '@fastgpt/global/core/workflow/runtime/sse';
import { dispatchWorkflowReadFiles } from '../../readFiles';
import {
  getWorkflowContext,
  isWorkflowStopping,
  pushWorkflowCallFrame,
  runWithContext,
  WorkflowContext
} from '../../../context';
import type { DispatchFlowResponse } from '../../../type';
import { WorkflowRunStateSnapshot } from '../../../utils/containerRunState';

/**
 * 创建 ToolCall 节点的工具 provider。
 *
 * ToolCall 的工具来源是 workflow runtimeNodes/runtimeEdges；这里把工具目录、workflow tool runner
 * 和 readFile/datasetSearch system tool executor 组装成统一协议。
 * 后续 runAgentLoopCore 只需要消费 ToolProvider，不再关心工具来自 ToolCall 还是 Workflow Agent。
 */
export const createToolCallToolProvider = async ({
  messages,
  toolNodes,
  useAgentSandbox,
  lang,
  workflowProps,
  runtimeNodes,
  runtimeEdges,
  onWorkflowRuntimeSummary
}: {
  messages: DispatchToolModuleProps['messages'];
  toolNodes: DispatchToolModuleProps['toolNodes'];
  useAgentSandbox?: boolean;
  lang: DispatchToolModuleProps['lang'];
  workflowProps: Omit<
    DispatchToolModuleProps,
    'messages' | 'toolNodes' | 'toolModel' | 'childrenInteractiveParams' | 'currentInputFiles'
  >;
  runtimeNodes: DispatchToolModuleProps['runtimeNodes'];
  runtimeEdges: DispatchToolModuleProps['runtimeEdges'];
  onWorkflowRuntimeSummary?: (summary?: DispatchFlowResponse['workflowRuntimeSummary']) => void;
}): Promise<ToolCallToolProvider> => {
  const memoryContext = getWorkflowContext().memoryContext;
  const { finalMessages, tools, getToolInfo } = await useToolCatalog({
    messages,
    toolNodes,
    useAgentSandbox,
    lang
  });
  const datasetSearchNodeIds = toolNodes
    .filter((toolNode) => toolNode.flowNodeType === FlowNodeTypeEnum.datasetSearchNode)
    .map((toolNode) => toolNode.nodeId);
  const parentContext = getWorkflowContext();
  const parentVariableContext = parentContext.variableContext;
  // 只统计子流程实际返回的次数；队列用它扣减本层预算，抛错的子流程没有可计数结果。
  let toolRunTimes = 0;

  /**
   * 每次工具调用使用独立变量快照；正常完成或交互暂停时提交已完成节点的变量增量。
   * 暂停快照不包含变量副本，提交后下一轮才能从父级恢复且无需重跑暂停前节点。
   * 完成后立即提交，不等待更早发起的调用；同名变量按实际写回顺序覆盖。
   */
  const runWorkflowTool: CreateAgentLoopCoreWorkflowToolRunnerParams<
    PendingInterruptEntry[]
  >['runWorkflowTool'] = async ({ callId, runtimeNodes, runtimeEdges, isInteractiveResume }) => {
    const stateSnapshot = new WorkflowRunStateSnapshot({
      workflowStreamResponse: parentContext.workflowStreamResponse,
      variableContext: parentVariableContext
    });
    const currentChildTracker =
      WorkflowContext.getStore()?.childSchedulerTracker ?? parentContext.childSchedulerTracker;
    const toolCheckpointContext = parentContext.checkpointContext?.forkScope(callId, {
      bypass: !isInteractiveResume
    });
    const baseStreamResponse = stateSnapshot.workflowStreamResponse;
    // 旧 ToolCall 节点与子流程共享父流；仅在此处显式为子流程 toolCall 补 displayOnly，
    // 保持 #8791 沙盒 UI 隔离，同时避免新子 Agent 独立信封流被误标 displayOnly。
    const toolWorkflowStreamResponse: WorkflowResponseType | undefined = baseStreamResponse
      ? (eventItem) => {
          baseStreamResponse(
            eventItem.event === SseResponseEventEnum.toolCall &&
              typeof eventItem.data !== 'string' &&
              'tool' in eventItem.data
              ? {
                  ...(eventItem.id ? { id: eventItem.id } : {}),
                  event: SseResponseEventEnum.toolCall,
                  data: { ...eventItem.data, displayOnly: true }
                }
              : eventItem
          );
        }
      : undefined;
    const childContext = parentContext.getChildContext({
      workflowStreamResponse: toolWorkflowStreamResponse,
      memoryContext: memoryContext.fork(),
      checkpointContext: toolCheckpointContext,
      childSchedulerTracker: currentChildTracker,
      runtimeControl: {
        callStack: pushWorkflowCallFrame(parentContext.runtimeControl, { kind: 'tool' })
      },
      variableContext: stateSnapshot.variableContext,
      nodeResponseSink: parentContext.nodeResponseSink.getChildContext({
        workflowRuntimeSummary: createWorkflowRuntimeSummary(),
        ...(workflowProps.nodeResponseParentId !== undefined
          ? { defaultParentId: workflowProps.nodeResponseParentId }
          : {})
      })
    });
    const result = await runWithContext(childContext, () =>
      runWorkflow({
        ...workflowProps,
        checkpointContext: toolCheckpointContext,
        runtimeNodes,
        runtimeEdges,
        // 工具调用自身不再生成 wrapper，子工作流节点直接挂到外层 ToolCall 节点。
        nodeResponseParentId: workflowProps.nodeResponseParentId
      })
    );
    memoryContext.merge(result[DispatchNodeResponseKeyEnum.memories]);
    toolRunTimes += result[DispatchNodeResponseKeyEnum.runTimes] ?? 0;
    onWorkflowRuntimeSummary?.(result.workflowRuntimeSummary);

    if (!result.workflowSuspendResult && !isWorkflowStopping(parentContext)) {
      toolCheckpointContext?.clearScope();
    }

    if (!result.workflowRuntimeSummary.errorCount && !isWorkflowStopping(parentContext)) {
      // 在父 Context 中提交变量差量；节点输出仍由 tool runner 独立提交。
      await runWithContext(parentContext, () => stateSnapshot.commit());
    } else {
      stateSnapshot.discard();
    }

    return {
      flowResponses: result.flatNodeResponses ?? [],
      workflowRuntimeSummary: result.workflowRuntimeSummary,
      flowUsages: result.flowUsages,
      assistantResponses: result[DispatchNodeResponseKeyEnum.assistantResponses],
      workflowInteractiveResponse: result.workflowSuspendResult?.pendingInterrupts,
      toolResponses: result[DispatchNodeResponseKeyEnum.toolResponse]
    };
  };
  const { runTool, runInteractiveTool } = createAgentLoopCoreWorkflowToolRunner({
    runtimeNodes,
    runtimeEdges,
    getToolInfo,
    runWorkflowTool
  });
  const { fileContext } = getWorkflowContext();
  const readFileMaxFileAmount = fileContext.limits.maxFileAmount;
  const readFileExecutor = createAgentLoopCoreReadFileExecutor({
    enabled: true,
    execute: async ({ files, attachedMediaUrls }) =>
      dispatchWorkflowReadFiles({
        files,
        teamId: workflowProps.runningUserInfo.teamId,
        tmbId: workflowProps.runningUserInfo.tmbId,
        customPdfParse: workflowProps.chatConfig?.fileSelectConfig?.customPdfParse,
        usageId: workflowProps.usageId,
        maxFileAmount: readFileMaxFileAmount,
        attachedMediaUrls,
        signal: parentContext.stopSignal
      })
  });

  return {
    finalMessages,
    buildRuntimeTools: () => tools,
    getToolInfo,
    executeTool: async (params) => {
      const result = await runTool(params);
      return {
        ...result,
        interactive: result.interactive?.length
          ? result.interactive.map((entry) => ({
              ...entry,
              parentToolCallId: params.call.id
            }))
          : undefined
      };
    },
    executeInteractiveTool: async (params: AgentLoopInteractiveToolExecuteParams) => {
      const result = await runInteractiveTool(params);
      return {
        ...result,
        interactive: result.interactive?.length
          ? result.interactive.map((entry) => ({
              ...entry,
              parentToolCallId: params.toolCallId
            }))
          : undefined
      };
    },
    readFileExecutor,
    readFileMaxFileAmount,
    getToolRunTimes: () => toolRunTimes,
    datasetSearchExecutor:
      datasetSearchNodeIds.length > 0
        ? createAgentLoopCoreWorkflowSystemToolExecutor({
            runtimeNodes,
            runtimeEdges,
            entryNodeIds: datasetSearchNodeIds,
            runWorkflowTool
          })
        : undefined
  };
};
