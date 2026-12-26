import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { SubAppIds } from '@fastgpt/global/core/workflow/node/agent/constants';
import { getChatItemTextContent } from '@fastgpt/global/core/chat/utils';
import type { AgentLoopDatasetSearchExecutor } from '../../../../../ai/llm/agentLoop/interface';
import type { AgentLoopCoreToolRunResult } from '../../agentLoopCore/interface';
import {
  createAgentLoopCoreReadFileExecutor,
  normalizeAgentLoopCoreDatasetSearchResult
} from '../../agentLoopCore/interface';
import { createDatasetSandboxExport, datasetSandboxExportTool } from '../sub/dataset/sandboxExport';
import { dispatchAgentDatasetSearch } from '../sub/dataset';
import { dispatchWorkflowReadFiles } from '../../readFiles';
import { getAgentDatasetParams, getExecuteTool } from '../sub/utils';
import type { WorkflowAgentToolProvider, WorkflowAgentToolProviderContext } from './type';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import {
  getWorkflowContext,
  isWorkflowStopping,
  runWithContext,
  WorkflowContext
} from '../../../context';

/**
 * 创建 Workflow Agent 节点的工具 provider。
 *
 * Workflow Agent 的工具来源是 selectedTools 解析出来的 subApp/runtime tool。
 * provider 负责包装业务 runtime tools，并准备 readFile/datasetSearch system tool executor。
 * plan/ask/sandbox 仍由 runtime 配置决定是否注入，不混入业务 runtime tools。
 */
export const createWorkflowAgentToolProvider = ({
  context,
  onToolResult,
  executeToolFactory = getExecuteTool
}: {
  context: WorkflowAgentToolProviderContext;
  executeToolFactory?: typeof getExecuteTool;
  onToolResult?: (result: AgentLoopCoreToolRunResult<PendingInterruptEntry[]>) => void;
}): WorkflowAgentToolProvider => {
  const executeTool = executeToolFactory(context);
  // 工具可能在创建 provider 的 ALS 回调结束后才执行，显式绑定当时的完整作用域。
  const workflowContext = getWorkflowContext();
  const datasetParams = getAgentDatasetParams(context.params);
  const exporter = createDatasetSandboxExport({
    context,
    datasetParams,
    signal: workflowContext.stopSignal
  });
  // 用户原始问题（文本部分）。Agent 生成的检索词往往已把别名改写成标准词
  // （例：问题「枕瓜排骨汤」→ 检索词「冬瓜排骨汤的做法」），同义词映射装饰需要
  // 原始问题才能把「问题原词 → 标准词」对齐到命中分块。
  // 来源取节点输入 userChatInput（ask 恢复时它仍是原始问题，context.query 则是
  // 用户对交互的回答），并并入当前 query 文本覆盖聊天入口的整条消息；两者相同则去重。
  const userRawQuery = [context.params.userChatInput, getChatItemTextContent(context.query)]
    .map((text) => text?.trim())
    .filter((text): text is string => !!text)
    .filter((text, index, list) => list.indexOf(text) === index)
    .join('\n');
  const datasetSearchExecutor: AgentLoopDatasetSearchExecutor | undefined = datasetParams?.datasets
    ?.length
    ? async ({ call }) => {
        const startTime = Date.now();
        const result = await dispatchAgentDatasetSearch({
          args: call.function.arguments,
          datasetParams,
          appTeamId: context.runningAppInfo?.teamId,
          teamId: context.runningUserInfo.teamId,
          tmbId: context.runningUserInfo.tmbId,
          ...(context.runningUserInfo.isAnonymousVisitor ? { isAnonymousVisitor: true } : {}),
          llmModel: context.modelData,
          userKey: context.externalProvider.openaiAccount,
          userQuery: userRawQuery,
          stopSignal: workflowContext.stopSignal
        });
        if (!result.errorMessage && result.nodeResponse?.quoteList) {
          exporter?.record(call.id, result.response, result.nodeResponse.quoteList);
        }
        onToolResult?.({ response: result.response, nodeSummary: result.nodeSummary });
        const usages = result.usages ?? [];
        const datasetSearchInfo = context.getSubAppInfo(SubAppIds.datasetSearch);

        return normalizeAgentLoopCoreDatasetSearchResult({
          callId: call.id,
          startTime,
          response: result.response,
          usages,
          nodeResponse: result.nodeResponse,
          fallback: {
            moduleType: FlowNodeTypeEnum.tool,
            moduleName: datasetSearchInfo.name || SubAppIds.datasetSearch,
            moduleLogo: datasetSearchInfo.avatar
          }
        });
      }
    : undefined;
  const readFileMaxFileAmount = workflowContext.fileContext.limits.maxFileAmount;
  const readFileExecutor = createAgentLoopCoreReadFileExecutor({
    enabled: true,
    execute: async ({ files, attachedMediaUrls }) =>
      dispatchWorkflowReadFiles({
        files,
        teamId: context.runningUserInfo.teamId,
        tmbId: context.runningUserInfo.tmbId,
        customPdfParse: context.chatConfig?.fileSelectConfig?.customPdfParse,
        usageId: context.usageId,
        maxFileAmount: readFileMaxFileAmount,
        attachedMediaUrls,
        signal: workflowContext.stopSignal
      })
  });

  const runExecuteToolWithCurrentScope = async (
    params: Parameters<typeof executeTool>[0] & { isInteractiveResume?: boolean }
  ): Promise<AgentLoopCoreToolRunResult<PendingInterruptEntry[]>> => {
    const { isInteractiveResume = false, ...executeParams } = params;
    const currentChildTracker = WorkflowContext.getStore()?.childSchedulerTracker;
    const toolCheckpointContext = workflowContext.checkpointContext?.forkScope(
      executeParams.callId,
      {
        bypass: !isInteractiveResume
      }
    );
    const executionContext = workflowContext.getChildContext({
      ...(currentChildTracker ? { childSchedulerTracker: currentChildTracker } : {}),
      checkpointContext: toolCheckpointContext
    });
    const result = await runWithContext(executionContext, () => executeTool(executeParams));
    const pendingInterrupts = result.interactive?.length
      ? result.interactive.map((entry) => ({
          ...entry,
          parentToolCallId: executeParams.callId
        }))
      : undefined;

    if (!pendingInterrupts && !isWorkflowStopping(workflowContext)) {
      toolCheckpointContext?.clearScope();
    }

    return {
      ...result,
      interactive: pendingInterrupts
    };
  };

  return {
    buildRuntimeTools: () =>
      exporter ? [...context.completionTools, datasetSandboxExportTool] : context.completionTools,
    getToolInfo: (name) => {
      const subApp = context.getSubApp(name);
      if (!subApp) return undefined;

      return {
        type: 'user',
        name: subApp.name,
        avatar: subApp.avatar,
        rawData: subApp
      };
    },
    executeTool: ({ call, messages }) =>
      exporter && call.function.name === datasetSandboxExportTool.function.name
        ? exporter.execute(call.function.arguments, messages)
        : runExecuteToolWithCurrentScope({
            callId: call.id,
            toolId: call.function.name,
            args: call.function.arguments ?? '',
            isInteractiveResume: false
          }),
    executeInteractiveTool: ({ call, toolCallId }) =>
      runExecuteToolWithCurrentScope({
        callId: toolCallId,
        toolId: call.function.name,
        args: call.function.arguments ?? '',
        isInteractiveResume: true
      }),
    readFileExecutor,
    readFileMaxFileAmount,
    datasetSearchExecutor,
    currentInputFiles: context.currentFiles.map((file) => file.url)
  };
};
