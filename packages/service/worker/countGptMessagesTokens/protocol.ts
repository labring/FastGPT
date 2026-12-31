import type { ChatCompletionCreateParams } from 'openai/resources';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool
} from '@fastgpt/global/core/ai/llm/type';

/** 仅允许固定业务来源作为指标标签，不携带请求、租户或模型标识。 */
export const tokenCountSources = [
  'preload',
  'rerank_query',
  'rerank_document',
  'dataset_recall',
  'dataset_index',
  'embedding',
  'chat_context',
  'agent_context',
  'agent_compression',
  'rerank_usage_fallback',
  'embedding_usage_fallback',
  'llm_usage_fallback',
  'metadata_filter',
  'invoke_usage_fallback',
  'other'
] as const;
export type TokenCountSource = (typeof tokenCountSources)[number];

export type CountGptMessagesTokensWorkerPayload = {
  workerId?: string;
  source?: TokenCountSource;
  messages?: ChatCompletionMessageParam[];
  messageGroups?: ChatCompletionMessageParam[][];
  prompts?: (string | null | undefined)[];
  tools?: ChatCompletionTool[];
  functionCall?: ChatCompletionCreateParams.Function[];
};

/** 只回传计数结果和归一化文本体积，避免 API 线程为统计字节数重复拼接和序列化。 */
export type CountGptMessagesTokensWorkerResult<T extends number | number[] = number | number[]> = {
  tokens: T;
  inputBytes: number;
  engine: 'wasm' | 'js';
};
