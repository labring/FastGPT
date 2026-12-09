import type {
  AgentLoopReadFileExecutor,
  AgentLoopSystemTools
} from '../../../../../../ai/llm/agentLoop/domain/tool';
import type { SandboxClient } from '../../../../../../ai/sandbox/application/runtime/client';
import type { AgentLoopDatasetSearchExecutor } from '../../../../../../ai/llm/agentLoop/domain/systemTool/datasetSearch';
import type { AgentToolOutputSpillStore } from '../../../../../../ai/llm/agentLoop/domain/systemTool/toolOutput/store';
import {
  createScopedToolOutputSpillStore,
  type CreateScopedToolOutputSpillStoreParams
} from '../../../../../../../common/s3/sources/toolOutputSpill';
import { getErrText } from '@fastgpt/global/common/error/utils';
import {
  isModerationBlockErrorMessage,
  MODERATION_BLOCKED_REPLACE_TEXT
} from '@fastgpt/global/core/plugin/moderation/constants';
import {
  checkToolResultModeration,
  isToolResultModerated,
  markToolResultModerated,
  sanitizeModeratedToolNodeResponse
} from '../../../../../../plugin/moderation/modelInput';
import type { CheckContentByPolicyParams } from '@fastgpt/global/core/plugin/moderation/type';
import { isWorkflowStopping, WorkflowContext } from '../../../../context';
import { STOPPED_TOOL_RESPONSE_TEXT } from '../../../../../../../common/system/abort';

export type CreateAgentLoopCoreSystemToolsParams = {
  planEnabled: boolean;
  askEnabled: boolean;
  sandboxClient?: SandboxClient;
  readFile?: {
    enabled: boolean;
    maxFileAmount: number;
    execute: AgentLoopReadFileExecutor;
  };
  datasetSearch?: {
    enabled: boolean;
    execute: AgentLoopDatasetSearchExecutor;
    currentInputFiles?: string[];
  };
  toolOutputSpill?: {
    enabled: boolean;
    store: AgentToolOutputSpillStore;
  };
};

/**
 * 为 agent-loop 调用方统一创建双轨工具输出外置快照配置（有持久化 chatId 走 S3，无 chatId 走内存）。
 */
export const createAgentLoopCoreToolOutputSpill = (
  params: CreateScopedToolOutputSpillStoreParams
): NonNullable<AgentLoopSystemTools['toolOutputSpill']> => ({
  enabled: true,
  store: createScopedToolOutputSpillStore(params)
});

/**
 * 统一拼装 agent-loop systemTools。
 *
 * plan/ask 是控制类 system tool，由节点能力决定是否开启；
 * sandbox 在提供 client 时注入；readFile/datasetSearch 在启用并提供执行器时注入。
 */
export const createAgentLoopCoreSystemTools = (
  {
    planEnabled,
    askEnabled,
    sandboxClient,
    readFile,
    datasetSearch,
    toolOutputSpill
  }: CreateAgentLoopCoreSystemToolsParams,
  context?: CheckContentByPolicyParams['context']
): AgentLoopSystemTools => {
  // 统一内置 read_files 与 dataset_search 工具的结果审核及详情脱敏，避免同模块两处入口规则分叉
  const moderateSystemToolResult = async <
    TResult extends { response: string; error?: unknown; metadata?: unknown }
  >(
    res: TResult
  ): Promise<TResult> => {
    if (isToolResultModerated(res)) return res;

    const applyModerationBlock = () => {
      res.response = MODERATION_BLOCKED_REPLACE_TEXT;
      res.error = undefined;
      res.metadata = sanitizeModeratedToolNodeResponse(res.metadata);
    };
    const applyStopped = () => {
      res.response = STOPPED_TOOL_RESPONSE_TEXT;
      res.error = undefined;
      return res;
    };

    if (res.error !== undefined && isModerationBlockErrorMessage(getErrText(res.error))) {
      applyModerationBlock();
      markToolResultModerated(res);
      return res;
    }

    const workflowStore = WorkflowContext.getStore();
    if (isWorkflowStopping(workflowStore)) {
      return applyStopped();
    }

    const originalResponse = res.response;
    const moderatedResponse = originalResponse
      ? await checkToolResultModeration({
          response: originalResponse,
          context,
          signal: workflowStore?.stopSignal
        })
      : originalResponse;
    if (isWorkflowStopping(workflowStore)) {
      return applyStopped();
    }
    if (moderatedResponse !== originalResponse) {
      applyModerationBlock();
    }
    markToolResultModerated(res);
    return res;
  };

  return {
    plan: {
      enabled: planEnabled
    },
    ask: {
      enabled: askEnabled
    },
    ...(sandboxClient
      ? {
          sandbox: {
            enabled: true,
            client: sandboxClient
          }
        }
      : {}),
    ...(readFile?.enabled
      ? {
          readFile: {
            enabled: true,
            maxFileAmount: readFile.maxFileAmount,
            execute: async (params) => moderateSystemToolResult(await readFile.execute(params))
          }
        }
      : {}),
    ...(datasetSearch?.enabled
      ? {
          datasetSearch: {
            enabled: true,
            currentInputFiles: datasetSearch.currentInputFiles,
            execute: async (params) => moderateSystemToolResult(await datasetSearch.execute(params))
          }
        }
      : {}),
    ...(toolOutputSpill?.enabled
      ? {
          toolOutputSpill: {
            enabled: true,
            store: toolOutputSpill.store
          }
        }
      : {})
  };
};
