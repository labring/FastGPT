import { ChatCompletionRequestMessageRoleEnum } from '@fastgpt/global/core/ai/constants';
import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionTool
} from '@fastgpt/global/core/ai/llm/type';
import type {
  BlockedToolCallReason,
  LLMAttachedMediaMap
} from '@fastgpt/service/core/ai/llm/request/types';
import type { Mock } from 'vitest';

type CreateLLMResponseArgs = {
  body: {
    messages: ChatCompletionMessageParam[];
    tools?: ChatCompletionTool[];
  };
  onStreaming?: (e: { text: string }) => void;
  onReasoning?: (e: { text: string }) => void;
  onToolCall?: (e: { call: ChatCompletionMessageToolCall }) => void;
};

type LLMQueueItem = {
  requestId?: string;
  answerText?: string;
  reasoningText?: string;
  toolCalls?: ChatCompletionMessageToolCall[];
  blockedToolCalls?: Record<string, BlockedToolCallReason>;
  finishReason?: 'stop' | 'tool_calls' | 'error' | 'length';
  responseEmptyTip?: string;
  error?: unknown;
  inputTokens?: number;
  outputTokens?: number;
  usedUserOpenAIKey?: boolean;
  attachedMediaUrls?: LLMAttachedMediaMap;
};

type LLMQueueEntry = LLMQueueItem | ((args: CreateLLMResponseArgs) => LLMQueueItem);

const stringifyArgs = (args: string | Record<string, unknown>) =>
  typeof args === 'string' ? args : JSON.stringify(args);

export const toolCall = ({
  id,
  name,
  args = {},
  content,
  reasoning
}: {
  id?: string;
  name: string;
  args?: string | Record<string, unknown>;
  content?: string;
  reasoning?: string;
}): LLMQueueItem => ({
  requestId: `req_${id || name}`,
  answerText: content,
  finishReason: 'tool_calls',
  reasoningText: reasoning || '',
  toolCalls: [
    {
      id: id || `call_${name}`,
      type: 'function',
      function: {
        name,
        arguments: stringifyArgs(args)
      }
    }
  ],
  inputTokens: 100,
  outputTokens: 20
});

export const text = ({
  requestId,
  content,
  reasoning
}: {
  requestId?: string;
  content: string;
  reasoning?: string;
}): LLMQueueItem => ({
  requestId: requestId || `req_text_${content.slice(0, 8)}`,
  answerText: content,
  reasoningText: reasoning || '',
  finishReason: 'stop',
  inputTokens: 100,
  outputTokens: 30
});

export const mockCreateLLMResponseQueue = (createLLMResponseMock: Mock, queue: LLMQueueEntry[]) => {
  const items = [...queue];

  createLLMResponseMock.mockImplementation(async (args: CreateLLMResponseArgs) => {
    const nextItem = items.shift();

    if (!nextItem) {
      throw new Error('No mock LLM response left in queue');
    }
    const item = typeof nextItem === 'function' ? nextItem(args) : nextItem;

    if (item.reasoningText) {
      args.onReasoning?.({ text: item.reasoningText });
    }
    if (item.answerText) {
      args.onStreaming?.({ text: item.answerText });
    }
    item.toolCalls?.forEach((call) => {
      args.onToolCall?.({ call });
    });

    const assistantMessage: ChatCompletionMessageParam = {
      role: ChatCompletionRequestMessageRoleEnum.Assistant,
      ...(item.answerText && { content: item.answerText }),
      ...(item.reasoningText && { reasoning_content: item.reasoningText }),
      ...(item.toolCalls?.length && { tool_calls: item.toolCalls })
    };

    return {
      requestId: item.requestId || `req_${queue.length - items.length}`,
      error: item.error,
      isStreamResponse: false,
      responseEmptyTip: item.responseEmptyTip,
      answerText: item.answerText || '',
      reasoningText: item.reasoningText || '',
      toolCalls: item.toolCalls,
      ...(item.blockedToolCalls ? { blockedToolCalls: item.blockedToolCalls } : {}),
      finish_reason: item.finishReason || 'stop',
      usage: {
        inputTokens: item.inputTokens ?? 0,
        outputTokens: item.outputTokens ?? 0,
        usedUserOpenAIKey: item.usedUserOpenAIKey ?? false
      },
      requestMessages: args.body.messages,
      ...(item.attachedMediaUrls ? { attachedMediaUrls: item.attachedMediaUrls } : {}),
      assistantMessage,
      completeMessages: [...args.body.messages, assistantMessage]
    };
  });
};
