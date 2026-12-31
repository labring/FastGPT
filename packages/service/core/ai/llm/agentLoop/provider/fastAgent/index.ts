import { runFastAgentMainLoop } from './loop';
import type {
  AgentLoopInput,
  AgentLoopProvider,
  AgentLoopResult,
  AgentLoopRuntime,
  AgentLoopUsage
} from '../../domain';
import type { AgentLoopRuntime as FastAgentInternalRuntime } from './loop/type';
import { createAskUserAgentTool } from '../../domain/systemTool/ask';
import { createSetPlanAgentTool, createUpdatePlanAgentTool } from '../../domain/systemTool/plan';
import { createReadFilesTool } from '../../domain/systemTool/readFile';
import { createAgentLoopSandboxTools } from '../../domain/systemTool/sandbox';
import { SANDBOX_GET_FILE_URL_TOOL_NAME } from '@fastgpt/global/core/ai/sandbox/tools/getFileUrl';
import { getCurrentSandboxPreviewMode } from '../../../../sandbox/application/preview';
import { createDatasetSearchTool } from '../../domain/systemTool/datasetSearch';
import { createReadToolOutputTool } from '../../domain/systemTool/toolOutput';
import { AgentUsageModuleName } from '../../domain/usage';

const SANDBOX_DOWNLOAD_URL_TOOL_DESC =
  '为虚拟机 workspace 中的指定文件返回 2 小时有效期的附件下载链接（强制下载，不可用于网页在线预览或 Markdown 图片内嵌）';

const resolveAgentLoopSandboxTools = () => {
  const mode = getCurrentSandboxPreviewMode();
  const tools = createAgentLoopSandboxTools();
  if (mode === 'disabled') {
    return tools.filter((tool) => tool.function.name !== SANDBOX_GET_FILE_URL_TOOL_NAME);
  }
  if (mode !== 'download') return tools;
  return tools.map((tool) =>
    tool.function.name === SANDBOX_GET_FILE_URL_TOOL_NAME
      ? { ...tool, function: { ...tool.function, description: SANDBOX_DOWNLOAD_URL_TOOL_DESC } }
      : tool
  );
};

/**
 * result.usages 是只读观测汇总，供 workflow 节点输出 token/points 摘要。
 * 真实账单仍由 loop 运行过程中逐次 usagePush，不在 result 层重复推送。
 */
const buildFastAgentResultUsages = ({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheCreationTokens,
  llmTotalPoints,
  modelId
}: {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  llmTotalPoints?: number;
  modelId?: string;
}): AgentLoopUsage[] => {
  if (inputTokens === undefined && outputTokens === undefined && llmTotalPoints === undefined) {
    return [];
  }

  return [
    {
      moduleName: AgentUsageModuleName.agentCall,
      modelId,
      inputTokens: inputTokens ?? 0,
      outputTokens: outputTokens ?? 0,
      cacheReadTokens: cacheReadTokens ?? 0,
      cacheCreationTokens: cacheCreationTokens ?? 0,
      totalPoints: llmTotalPoints ?? 0
    }
  ];
};

/**
 * 将 fastAgent 主循环适配为新的 provider contract。
 * 这里保留原 LLM/tool 循环行为，避免迁移 provider 架构时重写已验证的执行逻辑。
 */
export const runFastAgentLoop = async <TChildrenResponse = unknown>({
  input,
  runtime
}: {
  input: AgentLoopInput<TChildrenResponse>;
  runtime: AgentLoopRuntime<TChildrenResponse>;
}): Promise<AgentLoopResult<TChildrenResponse>> => {
  const hasSpillableTools =
    runtime.toolCatalog.runtimeTools.length > 0 ||
    Boolean(runtime.systemTools?.readFile?.enabled) ||
    Boolean(runtime.systemTools?.datasetSearch?.enabled) ||
    Boolean(runtime.systemTools?.sandbox?.enabled);

  const fastAgentRuntime: FastAgentInternalRuntime<TChildrenResponse> = {
    teamId: runtime.teamId,
    model: runtime.llmParams.model,
    reasoningEffort: runtime.llmParams.reasoningEffort,
    userKey: runtime.llmParams.userKey,
    stream: runtime.llmParams.stream,
    temperature: runtime.llmParams.temperature,
    maxTokens: runtime.llmParams.maxTokens,
    topP: runtime.llmParams.topP,
    stop: runtime.llmParams.stop,
    responseFormat: runtime.llmParams.responseFormat,
    retainDatasetCite: runtime.responseParams?.retainDatasetCite,
    useVision: runtime.llmParams.useVision,
    useAudio: runtime.llmParams.useAudio,
    useVideo: runtime.llmParams.useVideo,
    extractFiles: runtime.llmParams.extractFiles,
    fileContext: runtime.fileContext,
    lang: runtime.lang,
    maxRunAgentTimes: runtime.maxRunAgentTimes,
    consumeStep: runtime.consumeStep,
    completionPolicy: runtime.completionPolicy,
    getCheckpointContext: runtime.getCheckpointContext,
    batchToolSize: runtime.toolCatalog.batchToolSize,
    checkIsStopping: runtime.checkIsStopping,
    stopSignal: runtime.stopSignal,
    leafStopGraceMs: runtime.leafStopGraceMs,
    enterChildScheduler: runtime.enterChildScheduler,
    runInToolSchedulerScope: runtime.runInToolSchedulerScope,
    runWithLeafConcurrency: runtime.runWithLeafConcurrency,
    systemTools: runtime.systemTools,
    toolCatalog: {
      runtimeTools: runtime.toolCatalog.runtimeTools,
      ...(runtime.systemTools?.ask?.enabled ? { askTool: createAskUserAgentTool() } : {}),
      ...(runtime.systemTools?.plan?.enabled
        ? {
            setPlanTool: createSetPlanAgentTool(),
            updatePlanTool: createUpdatePlanAgentTool()
          }
        : {}),
      ...(runtime.systemTools?.sandbox?.enabled
        ? { sandboxTools: resolveAgentLoopSandboxTools() }
        : {}),
      ...(runtime.systemTools?.readFile?.enabled
        ? {
            readFileTool: createReadFilesTool({
              maxFileAmount: runtime.systemTools.readFile.maxFileAmount
            })
          }
        : {}),
      ...(runtime.systemTools?.datasetSearch?.enabled
        ? { datasetSearchTool: createDatasetSearchTool() }
        : {}),
      ...(runtime.systemTools?.toolOutputSpill?.enabled && hasSpillableTools
        ? { readToolOutputTool: createReadToolOutputTool() }
        : {})
    },
    executeTool: runtime.executeTool,
    executeInteractiveTool: runtime.executeInteractiveTool,
    sandboxToolContext: runtime.systemTools?.sandbox?.enabled
      ? runtime.systemTools.sandbox
      : undefined,
    executeReadFileTool: runtime.systemTools?.readFile?.execute,
    executeDatasetSearchTool: runtime.systemTools?.datasetSearch?.execute,
    datasetSearchCurrentInputFiles: runtime.systemTools?.datasetSearch?.currentInputFiles,
    toolOutputSpillStore: runtime.systemTools?.toolOutputSpill?.enabled
      ? runtime.systemTools.toolOutputSpill.store
      : undefined,
    getToolVisibility: runtime.getToolVisibility,
    usagePush: runtime.usagePush,
    emitEvent: runtime.emitEvent
  };

  const result = await runFastAgentMainLoop({
    runtime: fastAgentRuntime,
    input: {
      messages: input.messages,
      systemPrompt: input.systemPrompt,
      activePlan: input.activePlan,
      childrenInteractiveParams: input.childrenInteractiveParams
    }
  });

  const commonResult = {
    activePlan: result.activePlan,
    completeMessages: result.completeMessages,
    assistantMessages: result.assistantMessages,
    requestIds: result.requestIds,
    contextCheckpoint: result.contextCheckpoint,
    contextCheckpointTail: result.contextCheckpointTail,
    finishReason: result.finishReason ?? 'stop',
    usages: buildFastAgentResultUsages({
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      cacheReadTokens: result.cacheReadTokens,
      cacheCreationTokens: result.cacheCreationTokens,
      llmTotalPoints: result.llmTotalPoints,
      modelId: fastAgentRuntime.model.modelId
    })
  };

  if (result.status === 'paused') {
    return {
      ...commonResult,
      status: 'paused',
      pause: result.pause
    };
  }

  if (result.status === 'error') {
    return {
      ...commonResult,
      status: 'error',
      error: result.error ?? new Error('FastAgent loop failed')
    };
  }

  if (result.status === 'aborted') {
    return {
      ...commonResult,
      status: 'aborted',
      error: result.error
    };
  }

  return {
    ...commonResult,
    status: 'done'
  };
};

export const fastAgentProvider: AgentLoopProvider = {
  name: 'fastAgent',
  run: runFastAgentLoop
};
