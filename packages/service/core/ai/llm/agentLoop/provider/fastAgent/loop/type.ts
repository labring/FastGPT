import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  CompletionFinishReason
} from '@fastgpt/global/core/ai/llm/type';
import type { AgentPlanType } from '@fastgpt/global/core/ai/agent/type';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import type { FileClassificationContext } from '../../../../../../../common/file/classification';
import type { CreateLLMResponseProps } from '../../../../request';
import type { SandboxClient } from '../../../../../sandbox/application/runtime/client';
import type { SandboxToolCallValidator } from '../../../../../sandbox/application/toolCall/type';
import type { AgentLoopToolCatalog } from '../tools';
import type { AgentLoopDatasetSearchExecutor } from '../../../domain/systemTool/datasetSearch';
import type { AgentToolOutputSpillStore } from '../../../domain/systemTool/toolOutput/store';
import type { AgentLoopSystemTools } from '../../../domain/tool';
import type { StopChildSchedulerTracker } from '../../../../../../../common/system/abort';
import type {
  AgentLoopChildrenInteractiveParams,
  AgentLoopCompletionPolicy,
  AgentLoopEvent,
  AgentLoopInteractiveToolExecuteParams,
  AgentLoopPause,
  AgentLoopReadFileExecutor,
  AgentLoopToolExecutionResult,
  AgentLoopUsage
} from '../../../domain';

export type {
  AgentLoopChildrenInteractiveParams,
  AgentLoopCompletionPolicy,
  AgentLoopEvent,
  AgentLoopInteractiveToolExecuteParams,
  AgentLoopPause,
  AgentLoopToolExecutionResult,
  AgentLoopUsage
};

export type AgentLoopRuntime<TChildrenResponse = unknown> = {
  teamId: string;
  model: LLMModelDataType;
  reasoningEffort?: CreateLLMResponseProps['body']['reasoning_effort'];
  userKey?: CreateLLMResponseProps['userKey'];
  stream?: boolean;
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  stop?: CreateLLMResponseProps['body']['stop'];
  responseFormat?: CreateLLMResponseProps['body']['response_format'];
  retainDatasetCite?: CreateLLMResponseProps['body']['retainDatasetCite'];
  useVision?: boolean;
  useAudio?: boolean;
  useVideo?: boolean;
  extractFiles?: boolean;
  fileContext?: FileClassificationContext;
  lang?: localeType;
  maxRunAgentTimes?: number;
  consumeStep?: () => boolean;
  completionPolicy?: AgentLoopCompletionPolicy;
  /** 真正压缩时读取业务恢复入口，结果随 checkpoint 固化。 */
  getCheckpointContext?: () => Promise<string>;
  batchToolSize?: number;
  checkIsStopping?: () => boolean;
  stopSignal?: AbortSignal;
  leafStopGraceMs?: number;
  enterChildScheduler?: () => () => void;
  runInToolSchedulerScope?: <T>(
    fn: (childTracker: StopChildSchedulerTracker) => Promise<T>
  ) => Promise<T>;
  runWithLeafConcurrency?: <T>(params: {
    task: () => Promise<T>;
    childTracker?: StopChildSchedulerTracker;
  }) => Promise<{ status: 'completed'; value: T } | { status: 'aborted' }>;
  systemTools?: AgentLoopSystemTools;
  toolCatalog: AgentLoopToolCatalog;
  executeTool: (e: {
    call: ChatCompletionMessageToolCall;
    messages: ChatCompletionMessageParam[];
  }) => Promise<AgentLoopToolExecutionResult<TChildrenResponse>>;
  executeInteractiveTool?: (
    e: AgentLoopInteractiveToolExecuteParams
  ) => Promise<AgentLoopToolExecutionResult<TChildrenResponse>>;
  sandboxToolContext?: {
    client: SandboxClient;
    validate?: SandboxToolCallValidator;
  };
  executeReadFileTool?: AgentLoopReadFileExecutor;
  executeDatasetSearchTool?: AgentLoopDatasetSearchExecutor;
  datasetSearchCurrentInputFiles?: string[];
  toolOutputSpillStore?: AgentToolOutputSpillStore;
  getToolVisibility?: (
    call: ChatCompletionMessageToolCall
  ) => { internalOnly?: boolean; hideInUI?: boolean } | undefined;
  usagePush?: (usages: AgentLoopUsage[]) => void;
  emitEvent?: (event: AgentLoopEvent) => void;
};

export type FastAgentLoopInput<_TChildrenResponse = unknown> = {
  messages: ChatCompletionMessageParam[];
  systemPrompt?: string;
  activePlan?: AgentPlanType;
  childrenInteractiveParams?: AgentLoopChildrenInteractiveParams;
};

export type FastAgentLoopResultBase = {
  activePlan?: AgentPlanType;
  completeMessages: ChatCompletionMessageParam[];
  assistantMessages: ChatCompletionMessageParam[];
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  llmTotalPoints?: number;
  finishReason?: CompletionFinishReason;
  requestIds: string[];
  contextCheckpoint?: string;
  contextCheckpointTail?: ChatCompletionMessageParam[];
};

export type FastAgentLoopResult<TChildrenResponse = unknown> =
  | (FastAgentLoopResultBase & {
      status: 'done';
      pause?: never;
      error?: never;
    })
  | (FastAgentLoopResultBase & {
      status: 'paused';
      pause: AgentLoopPause<TChildrenResponse>;
      error?: never;
    })
  | (FastAgentLoopResultBase & {
      status: 'aborted';
      pause?: never;
      error?: unknown;
    })
  | (FastAgentLoopResultBase & {
      status: 'error';
      pause?: never;
      error: unknown;
    });
