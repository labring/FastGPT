import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionTool,
  ChatCompletionToolMessageContentPart
} from '@fastgpt/global/core/ai/llm/type';
import { ChatCompletionToolMessageContentPartSchema } from '@fastgpt/global/core/ai/llm/type';
import { maxToolImagePartAmount } from '@fastgpt/global/common/file/constants';
import type { SandboxClient } from '../../../sandbox/application/runtime/client';
import type { SandboxToolCallValidator } from '../../../sandbox/application/toolCall/type';
import type { AgentLoopDatasetSearchExecutor } from './systemTool/datasetSearch';
import type { AgentToolOutputSpillStore } from './systemTool/toolOutput/store';
import type { AgentAskPayload } from '@fastgpt/global/core/ai/agent/type';
import type { LLMAttachedMediaMap } from '../../request/types';
import type { AgentLoopUsage } from './usage';

export type AgentLoopToolCatalog = {
  runtimeTools: ChatCompletionTool[];
  batchToolSize?: number;
};

/** 保留完整模型内容，校验 parts 并限制单次工具返回的图片数量；压缩文本时可仅替换 text part 并保留图片。 */
export const buildToolMessageContent = ({
  content,
  text,
  replaceText = false
}: {
  content?: ChatCompletionToolMessageContentPart[];
  text: string;
  replaceText?: boolean;
}): string | ChatCompletionToolMessageContentPart[] => {
  if (!content?.length) return text;
  let imageCount = 0;
  const parts: ChatCompletionToolMessageContentPart[] = [];
  for (const part of content) {
    const parsed = ChatCompletionToolMessageContentPartSchema.safeParse(part);
    if (!parsed.success) continue;
    if (parsed.data.type === 'image_url') {
      if (++imageCount > maxToolImagePartAmount) continue;
      parts.push(parsed.data);
      continue;
    }
    if (replaceText) continue;
    parts.push(parsed.data);
  }
  if (replaceText) {
    return parts.length > 0 ? [{ type: 'text', text }, ...parts] : text;
  }
  return parts.length ? parts : text;
};

/**
 * 工具内部产生的可持久化 assistant 展示项。
 *
 * agent-loop 不解释这些字段，只负责沿工具执行结果和标准事件链路透传；
 * workflow adapter 负责按顺序合并到最终 assistantResponses。
 */
/**
 * Tool-generated assistant transcript kept opaque to the low-level agent loop.
 *
 * The workflow adapter owns the concrete chat value schema. Keeping this as an
 * object contract avoids coupling the model loop to workflow/chat modules while
 * still documenting that tool responses are structured assistant values.
 */
export type AgentLoopAssistantResponse = Record<string, unknown>;

export type AgentLoopToolExecuteParams = {
  call: ChatCompletionMessageToolCall;
  messages: ChatCompletionMessageParam[];
};

export type AgentLoopReadFileExecuteParams = {
  call: ChatCompletionMessageToolCall;
  messages: ChatCompletionMessageParam[];
  /** 本轮实际归一化并出站送达模型的媒体原始 URL -> 媒体类型映射。 */
  attachedMediaUrls?: LLMAttachedMediaMap;
};

export type AgentLoopToolExecutionResult<TChildrenResponse = unknown> = {
  response: string;
  assistantMessages: ChatCompletionMessageParam[];
  /** 工具结果全部回填后追加的服务端 User 指令；沿用原消息链，不在暂停或停止后续跑。 */
  continuationMessage?: string;
  /** 工具内部产生的展示层 assistant responses，由上层 adapter 解释。 */
  assistantResponses?: AgentLoopAssistantResponse[];
  usages: AgentLoopUsage[];
  interactive?: TChildrenResponse;
  stop?: boolean;
  skipResponseCompress?: boolean;
  errorMessage?: string;
  /** 隐藏工具卡，但调用和结果仍完整进入模型上下文。 */
  hideInUI?: boolean;
  /** 仅内部可读的工具结果（例如回查内部目录快照），对外只公开活动状态，历史记录隐藏参数与响应。 */
  internalOnly?: boolean;
  /** 由调用方透传并在 agent-loop 外部解释的工具运行元数据。 */
  metadata?: unknown;
  /** 由调用方透传并在 agent-loop 外部解释的子 Agent 引用指针。 */
  subAgentRef?: unknown;
  /**
   * 在 compressToolResponse 完成后、构造发给父模型的 tool message 前应用的可选包装函数。
   * 仅作用于模型视角内容，不污染落库与 UI 展示的纯净 response。
   */
  formatModelResponse?: (finalText: string) => string;
  /**
   * 写入 LLM tool message 的结构化 content（text / image_url parts）。
   * 工具取到图片时可返回 image_url part，作为下一轮模型的视觉输入；缺省时按 response 字符串兜底。
   */
  content?: ChatCompletionToolMessageContentPart[];
};

export type AgentLoopReadFileExecutionResult = {
  response: string;
  usages: AgentLoopUsage[];
  metadata?: unknown;
  error?: unknown;
};

export type AgentLoopReadFileExecutor = (
  params: AgentLoopReadFileExecuteParams
) => Promise<AgentLoopReadFileExecutionResult>;

export type AgentLoopAskValidator = (
  ask: AgentAskPayload
) => string | undefined | Promise<string | undefined>;

export type AgentLoopSystemTools = {
  plan?: {
    enabled: boolean;
  };
  ask?: {
    enabled: boolean;
    /** 由具体 Agent 注入交互约束；返回错误时将结果反馈给模型并继续当前 loop。 */
    validate?: AgentLoopAskValidator;
  };
  sandbox?: {
    enabled: boolean;
    client: SandboxClient;
    /** 业务访问限制在执行前校验，所有工具仍统一通过 client 执行。 */
    validate?: SandboxToolCallValidator;
    /** 仅调用方显式配置时，目录内的 sandbox_read_file 只公开活动信息；不限制模型读取和工具执行。 */
    internalReadDirectories?: string[];
  };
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
