import type {
  AgentLoopReadFileExecutor,
  AgentLoopDatasetSearchExecutor
} from '../../../../../ai/llm/agentLoop/interface';
import type { AgentLoopCoreToolProvider } from '../../agentLoopCore/interface';
import type { UseUserContextResult } from '../adapter/userContext';
import type { ToolDispatchContext } from '../sub/utils';
import type { SubAppRuntimeType } from '../type';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';

export type WorkflowAgentToolProviderContext = ToolDispatchContext & {
  currentFiles: UseUserContextResult['currentFiles'];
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
