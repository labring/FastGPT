import type { ChatCompletionCreateParams } from 'openai/resources';
import type {
  ChatCompletionMessageToolCall,
  CompletionFinishReason
} from '@fastgpt/global/core/ai/llm/type';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { saveLLMRequestRecord } from '../../record/controller';
import type { LLMAccumulatedUsage } from './types';

/**
 * 保存成功拿到模型响应后的请求详情。
 *
 * 注意：usedUserOpenAIKey 只用于本次调用返回给上层做计费判断，
 * 不写入详情，避免把计费分支信息混入模型响应快照。
 */
export const saveLLMResponseRecord = ({
  teamId,
  requestId,
  requestBody,
  answerText,
  reasoningText,
  toolCalls,
  finishReason,
  usage,
  inputTokens,
  outputTokens,
  error
}: {
  teamId: string;
  requestId: string;
  requestBody: ChatCompletionCreateParams;
  answerText: string;
  reasoningText: string;
  toolCalls?: ChatCompletionMessageToolCall[];
  finishReason: CompletionFinishReason;
  usage: LLMAccumulatedUsage;
  inputTokens: number;
  outputTokens: number;
  error?: any;
}) => {
  // `saveLLMRequestRecord` 内部已记录完整结构化错误日志；此处吸收因 DbTransactionOutcomeUnknownError
  // 重抛的拒绝状态，防止非事务 fire-and-forget 日志写入触发 Node UnhandledPromiseRejection。
  void Promise.resolve(
    saveLLMRequestRecord({
      teamId,
      requestId,
      body: requestBody,
      response: {
        ...(answerText && { answerText }),
        ...(reasoningText && { reasoningText }),
        ...(toolCalls?.length && { toolCalls }),
        finish_reason: finishReason,
        usage: {
          inputTokens,
          outputTokens,
          cacheReadTokens: usage.cache_read_tokens,
          cacheCreationTokens: usage.cache_write_tokens
        },
        error
      }
    })
  ).catch(() => undefined);
};

/**
 * 保存请求链路抛错时的详情。
 *
 * 这里不记录 usage：失败请求不应参与用量累加，且底层错误通常没有可信 token 信息。
 */
export const saveLLMErrorRecord = ({
  teamId,
  requestId,
  requestBody,
  error
}: {
  teamId: string;
  requestId: string;
  requestBody: ChatCompletionCreateParams;
  error: any;
}) => {
  // 同上：吸收后台日志写入重抛的提交结果未知异常，避免非事务 fire-and-forget 路径导致进程未捕获拒绝。
  void Promise.resolve(
    saveLLMRequestRecord({
      teamId,
      requestId,
      body: requestBody,
      response: {
        error: getErrText(error)
      }
    })
  ).catch(() => undefined);
};
