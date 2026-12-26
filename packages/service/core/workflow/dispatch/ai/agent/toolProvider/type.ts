import type {
  AgentLoopReadFileExecutor,
  AgentLoopDatasetSearchExecutor
} from '../../../../../ai/llm/agentLoop/interface';
import type { AgentLoopCoreToolProvider } from '../../agentLoopCore/interface';
import type { SandboxClient } from '../../../../../ai/sandbox/application/runtime/client';
import type { UseUserContextResult } from '../adapter/userContext';
import type { ToolDispatchContext } from '../sub/utils';
import type { SubAppRuntimeType } from '../type';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';

export type WorkflowAgentToolProviderContext = ToolDispatchContext & {
  currentFiles: UseUserContextResult['currentFiles'];
  sandboxClient?: SandboxClient;
};

export type WorkflowAgentToolProvider = AgentLoopCoreToolProvider<
  SubAppRuntimeType,
  PendingInterruptEntry[]
> & {
  readFileExecutor?: AgentLoopReadFileExecutor;
  readFileMaxFileAmount: number;
  datasetSearchExecutor?: AgentLoopDatasetSearchExecutor;
  currentInputFiles: string[];
};
