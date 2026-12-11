import type { AgentLoopRuntime } from '../../../../../../ai/llm/agentLoop/interface';
import type {
  AgentLoopCoreToolProvider,
  AgentLoopCoreToolRunResult
} from '../../domain/toolProvider';
import { normalizeAgentLoopCoreToolRunResult } from '../../domain/toolProvider';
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

export type CreateAgentLoopCoreToolRuntimeParams<TChildrenResponse = unknown> = {
  toolProvider: AgentLoopCoreToolProvider<unknown, TChildrenResponse>;
  batchToolSize?: number;
  context?: CheckContentByPolicyParams['context'];
  onToolResult?: (args: {
    callId: string;
    result: AgentLoopCoreToolRunResult<TChildrenResponse>;
  }) => void;
  normalizeInteractiveUsages?: (
    usages: AgentLoopCoreToolRunResult<TChildrenResponse>['usages']
  ) => AgentLoopCoreToolRunResult<TChildrenResponse>['usages'];
};

/**
 * 将 workflow 侧 ToolProvider 适配成 agent-loop runtime 的工具字段。
 *
 * 这里只生成 toolCatalog、executeTool、executeInteractiveTool 三个字段；
 * LLM 参数、systemTools、usagePush、emitEvent 仍由调用方按节点语义组装。
 */
export const createAgentLoopCoreToolRuntime = <TChildrenResponse = unknown>({
  toolProvider,
  batchToolSize,
  context,
  onToolResult,
  normalizeInteractiveUsages
}: CreateAgentLoopCoreToolRuntimeParams<TChildrenResponse>): Pick<
  AgentLoopRuntime<TChildrenResponse>,
  'toolCatalog' | 'executeTool' | 'executeInteractiveTool'
> => {
  // 统一普通工具与交互工具的结果审核、持久化收口及敏感字段脱敏，确保落库与续跑锁释放在成功/阻断/停止/异常出口完全闭环
  const moderateToolRunResult = async (result: AgentLoopCoreToolRunResult<TChildrenResponse>) => {
    const settle = result.settleAfterModeration;
    const moderationText = result.moderationText;
    result.settleAfterModeration = undefined;
    result.moderationText = undefined;

    const clearSubAgentRef = () => {
      result.subAgentRef = undefined;
      result.formatModelResponse = undefined;
    };
    const commitIfAny = async () => {
      if (!settle) return;
      const override = await settle(true);
      if (!override) return;
      result.response = override.response;
      result.errorMessage = override.errorMessage;
      clearSubAgentRef();
      if (override.nodeResponse && result.nodeResponse) {
        result.nodeResponse = { ...result.nodeResponse, ...override.nodeResponse };
      }
    };
    const applyModerationBlock = () => {
      result.response = MODERATION_BLOCKED_REPLACE_TEXT;
      result.content = undefined;
      result.errorMessage = undefined;
      result.assistantMessages = [];
      result.assistantResponses = undefined;
      clearSubAgentRef();
      if (result.nodeResponse) {
        result.nodeResponse = sanitizeModeratedToolNodeResponse(result.nodeResponse);
      }
    };
    const applyStopped = (preserveModeratedSubAgent = false) => {
      // 保留已展示的流式 assistantResponses，工具结果统一标记为停止，避免续聊将未完成工具误读为 none。
      result.response = STOPPED_TOOL_RESPONSE_TEXT;
      result.content = undefined;
      result.errorMessage = undefined;
      if (!preserveModeratedSubAgent) {
        clearSubAgentRef();
        if (result.nodeResponse?.toolRes !== undefined) {
          result.nodeResponse = { ...result.nodeResponse, toolRes: STOPPED_TOOL_RESPONSE_TEXT };
        }
      }
    };

    try {
      if (isToolResultModerated(result) || result.nodeSummary?.hasToolResultModerated) {
        if (!isModerationBlockErrorMessage(result.errorMessage)) {
          await commitIfAny();
        } else {
          clearSubAgentRef();
        }
        return;
      }

      if (isModerationBlockErrorMessage(result.errorMessage)) {
        applyModerationBlock();
        markToolResultModerated(result);
        return;
      }

      const workflowStore = WorkflowContext.getStore();
      const wasStoppingBeforeModeration = isWorkflowStopping(workflowStore);
      if (wasStoppingBeforeModeration && !settle) {
        applyStopped();
        return;
      }

      const candidateText = moderationText ?? result.response;
      // 停止态下的子 Agent 轨迹同样必须先经父层审核才能落库：使用受限于叶子宽限期的独立超时信号获取审核结论。
      const moderationSignal = wasStoppingBeforeModeration
        ? AbortSignal.timeout(workflowStore?.runtimeControl.leafStopGraceMs ?? 1000)
        : workflowStore?.stopSignal;
      const moderatedResponse = candidateText
        ? await checkToolResultModeration({
            response: candidateText,
            context,
            signal: moderationSignal
          })
        : candidateText;

      if (wasStoppingBeforeModeration || isWorkflowStopping(workflowStore)) {
        if (
          moderatedResponse === MODERATION_BLOCKED_REPLACE_TEXT &&
          candidateText !== MODERATION_BLOCKED_REPLACE_TEXT
        ) {
          applyModerationBlock();
          markToolResultModerated(result);
          return;
        }
        const canCommitStoppedSubAgent =
          (!candidateText?.trim() || moderatedResponse === candidateText) &&
          result.subAgentRef?.status === 'stopped';
        applyStopped(canCommitStoppedSubAgent);
        if (canCommitStoppedSubAgent) {
          await commitIfAny();
          markToolResultModerated(result);
        }
        return;
      }

      if (moderatedResponse !== candidateText) {
        applyModerationBlock();
      } else {
        await commitIfAny();
      }
      markToolResultModerated(result);
    } finally {
      await settle?.(false);
    }
  };

  const finalizeToolResult = async (
    callId: string,
    result: AgentLoopCoreToolRunResult<TChildrenResponse>,
    usages = result.usages
  ) => {
    await moderateToolRunResult(result);
    onToolResult?.({ callId, result });
    return markToolResultModerated(normalizeAgentLoopCoreToolRunResult({ ...result, usages }));
  };

  return {
    toolCatalog: {
      runtimeTools: toolProvider.buildRuntimeTools(),
      batchToolSize
    },
    executeTool: async ({ call, messages }) =>
      finalizeToolResult(call.id, await toolProvider.executeTool({ call, messages })),
    ...(toolProvider.executeInteractiveTool
      ? {
          executeInteractiveTool: async (params) => {
            const result = await toolProvider.executeInteractiveTool!(params);
            return finalizeToolResult(
              params.call.id,
              result,
              normalizeInteractiveUsages ? normalizeInteractiveUsages(result.usages) : result.usages
            );
          }
        }
      : {})
  };
};
