import type { ChatCompletionCreateParams } from 'openai/resources';
import {
  type ChatCompletionContentPart,
  type ChatCompletionMessageParam,
  type ChatCompletionTool
} from '@fastgpt/global/core/ai/llm/type';
import { chats2GPTMessages } from '@fastgpt/global/core/chat/adapt';
import { type ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import { getTokenCountWorkerController } from '../../../worker/tokenWorkerConfig';
import type {
  CountGptMessagesTokensWorkerPayload,
  TokenCountSource
} from '../../../worker/countGptMessagesTokens/protocol';
import { recordTokenWorkerInput } from '../../metrics/tokenWorker';
import type { ChatCompletionRequestMessageRoleEnum } from '@fastgpt/global/core/ai/constants';
import { getLogger, LogCategories } from '../../logger';

const logger = getLogger(LogCategories.MODULE.AI.LLM);

export type CountGptMessagesTokensParams = {
  source?: TokenCountSource;
  messages: ChatCompletionMessageParam[];
  tools?: ChatCompletionTool[];
  functionCall?: ChatCompletionCreateParams.Function[];
};

/**
 * 统一封装 token worker 调用，保留失败日志的模块上下文。
 *
 * 这里不做主线程本地 fallback：fallback 会重新加载 tokenizer 到主进程，抵消 worker
 * 隔离内存的收益；失败时直接抛出，让上层按正常错误链路处理。
 */
const runTokenCountWorker = async <Response extends number | number[]>(
  payload: CountGptMessagesTokensWorkerPayload
) => {
  try {
    const workerController = getTokenCountWorkerController<Response>();
    const { tokens, inputBytes, engine } = await workerController.run(payload);
    recordTokenWorkerInput({
      source: payload.source ?? 'other',
      engine,
      inputBytes,
      items:
        payload.prompts?.length ??
        payload.messages?.length ??
        payload.messageGroups?.reduce((sum, group) => sum + group.length, 0) ??
        0
    });
    return tokens;
  } catch (error) {
    logger.error('Token count worker failed', { error });
    throw error;
  }
};

/**
 * 统计 Chat messages token 数。
 *
 * 这是业务侧的统一入口，内部固定走 token worker 和 o200k_base 编码；该值用于上下文预算
 * 和供应商未返回 usage 时的兜底统计，不能替代供应商真实 usage。
 */
export const countGptMessagesTokens = async ({
  messages,
  tools,
  source,
  functionCall
}: CountGptMessagesTokensParams) => {
  return runTokenCountWorker<number>({ messages, tools, source, functionCall });
};

/**
 * 批量统计多组 Chat messages token。
 *
 * 用于上下文裁剪等热路径，避免每一轮对话都单独 postMessage 到 worker。
 */
export const countGptMessagesTokensBatch = async (
  messageGroups: ChatCompletionMessageParam[][],
  source?: TokenCountSource
) => {
  const totals = await runTokenCountWorker<number[]>({ messageGroups, source });
  if (totals.length !== messageGroups.length) {
    throw new Error('Token count worker returned mismatched message group result length');
  }

  return totals;
};

export const countMessagesTokens = (messages: ChatItemMiniType[]) => {
  const adaptMessages = chats2GPTMessages({ messages, reserveId: true });

  return countGptMessagesTokens({ messages: adaptMessages, source: 'chat_context' });
};

type PromptRole = '' | `${ChatCompletionRequestMessageRoleEnum}`;

/**
 * 统计单段普通 prompt token。保留历史的第二参数 role，可通过选项指定业务来源。
 *
 * 历史调用方会传入空 role，把 prompt 包装成最小 chat message；该兼容行为由 worker 内部
 * 处理，避免纯文本 prompt 被额外加上 chat role 固定开销。
 */
export const countPromptTokens = async (
  prompt: string | ChatCompletionContentPart[] | null | undefined = '',
  options: PromptRole | { role?: PromptRole; source?: TokenCountSource } = ''
) => {
  const { role = '', source } = typeof options === 'string' ? { role: options } : options;
  return countGptMessagesTokens({
    source,
    messages: [
      {
        // @ts-expect-error 普通 prompt 允许空角色来跳过消息固定开销，仅在计数 Worker 内使用。
        role,
        content: prompt
      }
    ]
  });
};

/**
 * 批量统计普通 prompt token，主要用于知识库召回和 embedding/rerank 兜底计量。
 */
export const countPromptTokensBatch = async (
  prompts: (string | null | undefined)[],
  source?: TokenCountSource
) => {
  const totals = await runTokenCountWorker<number[]>({ prompts, source });
  if (totals.length !== prompts.length) {
    throw new Error('Token count worker returned mismatched prompt result length');
  }

  return totals;
};
