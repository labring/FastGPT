import { getNanoid, sliceJsonStr } from '@fastgpt/global/common/string/tools';
import json5 from 'json5';
import z from 'zod';
import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionSystemMessageParam,
  ChatCompletionTool,
  ChatCompletionToolMessageParam
} from '@fastgpt/global/core/ai/llm/type';
import { getPromptToolCallPrompt } from './prompt';
import { maskImagePlaceholderUrl } from '../utils';

export const promptToolCallMessageRewrite = (
  messages: ChatCompletionMessageParam[],
  tools: ChatCompletionTool[]
): ChatCompletionMessageParam[] => {
  // 仅浅拷贝被修改的系统消息与外层列表，保留用户消息 content part 对象引用，避免破坏按来源追踪（如 WeakSet 附件锚点）及重复拷贝大体积媒体。
  const nextMessages: ChatCompletionMessageParam[] = [...messages];
  const toolPrompt = getPromptToolCallPrompt(tools.map((tool) => tool.function));
  const systemIndex = nextMessages.findIndex((item) => item.role === 'system');

  if (systemIndex === -1) {
    nextMessages.unshift({
      role: 'system',
      content: toolPrompt.trim()
    });
  } else {
    const systemMessage = nextMessages[systemIndex] as ChatCompletionSystemMessageParam;
    if (typeof systemMessage.content === 'string') {
      nextMessages[systemIndex] = {
        ...systemMessage,
        content: `${systemMessage.content}\n\n${toolPrompt}`.trim()
      };
    } else if (Array.isArray(systemMessage.content)) {
      nextMessages[systemIndex] = {
        ...systemMessage,
        content: [
          ...systemMessage.content,
          {
            type: 'text',
            text: toolPrompt
          }
        ]
      };
    } else {
      throw new Error('Prompt call invalid input');
    }
  }

  // 工具内容可能包含图片占位。将每个结果紧跟对应的文本工具调用。
  const encodeToolResult = (
    message: ChatCompletionToolMessageParam
  ): ChatCompletionMessageParam => {
    const toolContent =
      typeof message.content === 'string'
        ? message.content
        : Array.isArray(message.content)
          ? message.content
              .map((part) => {
                if (part.type === 'text') return part.text;
                if (part.type === 'image_url' && part.image_url?.url) {
                  return `[Image: ${maskImagePlaceholderUrl(part.image_url.url)}]`;
                }
                return '';
              })
              .filter(Boolean)
              .join('\n')
          : String(message.content ?? '');
    return { role: 'user', content: `<ToolResponse>\n${toolContent}\n</ToolResponse>` };
  };

  const rewritten: ChatCompletionMessageParam[] = [];
  for (let index = 0; index < nextMessages.length; ) {
    const message = nextMessages[index++];
    if (message.role !== 'assistant') {
      rewritten.push(message.role === 'tool' ? encodeToolResult(message) : message);
      continue;
    }

    // 相邻 assistant 可能是同一轮的拆分片段，后面的连续结果按调用 ID 归组。
    const assistants = [message];
    for (let next = nextMessages[index]; next?.role === 'assistant'; next = nextMessages[++index]) {
      assistants.push(next);
    }
    const pendingResults = new Map<string, ChatCompletionToolMessageParam>();
    for (
      let result = nextMessages[index];
      result?.role === 'tool';
      result = nextMessages[++index]
    ) {
      pendingResults.set(result.tool_call_id, result);
    }

    for (const { tool_calls, ...assistant } of assistants) {
      const text =
        typeof assistant.content === 'string'
          ? assistant.content
          : assistant.content
              ?.map((part) => (part.type === 'text' ? part.text : part.refusal))
              .join('\n');
      if (text || !tool_calls?.length) {
        rewritten.push(text ? { ...assistant, content: `0: ${text}` } : assistant);
      }
      tool_calls?.forEach((call, callIndex) => {
        // 拆分后的第一条消息携带思考文本，后续片段沿用空思考字段。
        rewritten.push({
          ...assistant,
          content: `1: ${JSON.stringify(call.function)}`,
          reasoning_content:
            assistant.reasoning_content === undefined || (!text && callIndex === 0)
              ? assistant.reasoning_content
              : ''
        });
        const result = pendingResults.get(call.id);
        if (result) {
          rewritten.push(encodeToolResult(result));
          pendingResults.delete(call.id);
        }
      });
    }

    // 兼容未附带调用记录的独立历史工具结果。
    for (const result of pendingResults.values()) {
      rewritten.push(encodeToolResult(result));
    }
  }

  return rewritten;
};

const ERROR_TEXT = 'Tool call error';
const PROMPT_TOOL_ANSWER_PREFIX_REG = /0(:|：)/;
const PROMPT_TOOL_CALL_PREFIX_REG = /1(:|：)/;

/** 模型在 1: 之后输出的工具调用载荷；arguments 可省略（无参工具）。 */
const PromptToolCallPayloadSchema = z.object({
  name: z.string(),
  arguments: z.unknown().optional()
});

// 协议头只出现在输出开头的少量字符内（兼容 "- 0:"、"Pre 1:" 等前缀）。
const PROMPT_TOOL_PREFIX_WINDOW = 6;

const detectPromptToolProtocol = (trimmedStr: string) => {
  const answerPrefixIndex = trimmedStr.search(PROMPT_TOOL_ANSWER_PREFIX_REG);
  const toolPrefixIndex = trimmedStr.search(PROMPT_TOOL_CALL_PREFIX_REG);

  // 协议头窗口内优先确认最先出现的 0:/0：，避免正文中的 "20:00"、"11:30" 覆盖或误判已声明的答复头。
  if (
    answerPrefixIndex > -1 &&
    answerPrefixIndex < PROMPT_TOOL_PREFIX_WINDOW &&
    (toolPrefixIndex === -1 || answerPrefixIndex < toolPrefixIndex)
  ) {
    return { type: 'answer' as const, body: trimmedStr.substring(answerPrefixIndex + 2) };
  }

  if (toolPrefixIndex !== -1) {
    // 窗口之后的 1: 可能只是未带 0: 的正文（如 "The meeting starts at 11:30"），只有解析出工具调用才算数。
    // 载荷只取标记之后的文本：标记之前的 JSON（如 {"name":"周会","time":"11:30"}）是正文，不能当作工具调用。
    return {
      type: 'tool' as const,
      declared: toolPrefixIndex < PROMPT_TOOL_PREFIX_WINDOW,
      payload: trimmedStr.substring(toolPrefixIndex + 2)
    };
  }

  return { type: 'plain' as const };
};

/**
 * 与 `parsePromptToolCall` 共用同一套协议头规则，判定流式缓冲内容属于工具协议、普通答复还是待继续缓冲。
 */
export const matchPromptToolStreamPrefix = (
  raw: string
): { type: 'pending' | 'tool' } | { type: 'answer' | 'plain'; text: string } => {
  const trimmed = raw.trimStart();
  const protocol = detectPromptToolProtocol(trimmed);

  if (protocol.type === 'answer') {
    const visibleText = protocol.body.trimStart();
    return visibleText ? { type: 'answer', text: visibleText } : { type: 'pending' };
  }

  // 未声明的 1: 多半是正文，按普通文本流出；是否为工具调用由结束时的完整解析决定。
  if (protocol.type === 'tool' && protocol.declared) {
    return { type: 'tool' };
  }

  // 协议头可出现在前 PROMPT_TOOL_PREFIX_WINDOW 个字符内的任意起点（如 "Pre 1:" / "Pre 0:"）：
  // 长度不足窗口，或恰好等于窗口且末尾为 0/1（等待紧随其后的冒号）时继续缓冲，避免提前判为 plain。
  if (
    trimmed.length < PROMPT_TOOL_PREFIX_WINDOW ||
    (trimmed.length === PROMPT_TOOL_PREFIX_WINDOW && /[01]$/.test(trimmed))
  ) {
    return { type: 'pending' };
  }

  return { type: 'plain', text: trimmed };
};

export const parsePromptToolCall = (
  str: string
): {
  answer: string;
  streamAnswer?: string;
  toolCalls?: ChatCompletionMessageToolCall[];
} => {
  str = str.trim();
  const protocol = detectPromptToolProtocol(str);

  if (protocol.type === 'answer') {
    return { answer: protocol.body.trim() };
  }

  if (protocol.type === 'tool') {
    const toolCall = (() => {
      try {
        return PromptToolCallPayloadSchema.safeParse(json5.parse(sliceJsonStr(protocol.payload)))
          .data;
      } catch {
        return undefined;
      }
    })();

    if (toolCall) {
      return {
        answer: '',
        toolCalls: [
          {
            id: getNanoid(),
            type: 'function' as const,
            function: {
              name: toolCall.name,
              arguments: JSON.stringify(toolCall.arguments)
            }
          }
        ]
      };
    }

    if (protocol.declared) {
      return {
        answer: `${ERROR_TEXT}: ${str}`,
        streamAnswer: `${ERROR_TEXT}: ${str}`
      };
    }
  }

  return { answer: str };
};
