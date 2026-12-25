import type {
  ChatCompletionMessageParam,
  CompletionFinishReason
} from '@fastgpt/global/core/ai/llm/type';
import type { AgentPlanType, AgentAskInteractive } from '@fastgpt/global/core/ai/agent/type';
import type { AgentLoopUsage } from './usage';

/** 单个触发暂停的工具调用项。 */
export type AgentLoopPausedTool<TInteractive = unknown> = {
  toolCallId: string;
  /** 发起该工具调用的父模型响应分组 ID，供并行同 call_0 恢复与直调卡片挂载精确消歧。 */
  modelResponseId?: string;
  /** 发起该工具调用的函数名，供回填消歧与缺少上下文时补齐。 */
  functionName?: string;
  interactive: AgentAskInteractive | TInteractive;
};

/** 工具暂停只携带原调用关联及业务交互；并发批次多工具暂停时通过 pausedTools 完整保留全部挂起工具。 */
export type AgentLoopPause<TInteractive = unknown> = {
  toolCallId: string;
  modelResponseId?: string;
  functionName?: string;
  interactive: AgentAskInteractive | TInteractive;
  pausedTools?: AgentLoopPausedTool<TInteractive>[];
};

export type AgentLoopResultStatus = 'done' | 'paused' | 'aborted' | 'error';

export type AgentLoopResultBase = {
  activePlan?: AgentPlanType;
  completeMessages: ChatCompletionMessageParam[];
  assistantMessages: ChatCompletionMessageParam[];
  requestIds: string[];
  firstTokenTime?: number;
  contextCheckpoint?: string;
  contextCheckpointTail?: ChatCompletionMessageParam[];
  finishReason: CompletionFinishReason;
  usages: AgentLoopUsage[];
};

/**
 * 底层 agent-loop 只表达模型循环结果，不返回 workflow interactive/schema。
 * 暂停态统一通过 `pause` 承载，再由 workflow adapter/core 转成业务交互结构。
 */
export type AgentLoopResult<TChildrenResponse = unknown> =
  | (AgentLoopResultBase & {
      status: 'done';
      pause?: never;
      error?: never;
    })
  | (AgentLoopResultBase & {
      status: 'paused';
      pause: AgentLoopPause<TChildrenResponse>;
      error?: never;
    })
  | (AgentLoopResultBase & {
      status: 'aborted';
      pause?: never;
      error?: unknown;
    })
  | (AgentLoopResultBase & {
      status: 'error';
      pause?: never;
      error: unknown;
    });
