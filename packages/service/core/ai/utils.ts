import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ServerConfigError, UserError } from '@fastgpt/global/common/error/utils';
import type { LLMModelDataType, AIModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { CompletionFinishReason, LLMCompletionUsage } from '@fastgpt/global/core/ai/llm/type';
import { getLLMDefaultUsage, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { removeDatasetCiteText } from '@fastgpt/global/core/ai/llm/utils';
import json5 from 'json5';
import { sliceJsonStr } from '@fastgpt/global/common/string/tools';
import { jsonrepair } from 'jsonrepair';

/* 
  Count response max token
*/
export const computedMaxToken = ({
  maxToken,
  model,
  min
}: {
  maxToken?: number;
  model: LLMModelDataType;
  min?: number;
}) => {
  if (maxToken === undefined) return;

  maxToken = Math.min(maxToken, model.config.maxResponse);
  return Math.max(maxToken, min || 1);
};

// FastGPT temperature range: [0,10], ai temperature:[0,2],{0,1]……
export const computedTemperature = ({
  model,
  temperature
}: {
  model: LLMModelDataType;
  temperature: number;
}) => {
  const maxTemperature = model.config.maxTemperature;
  if (typeof maxTemperature !== 'number') return undefined;
  temperature = +(maxTemperature * (temperature / 10)).toFixed(2);
  temperature = Math.max(temperature, 0.01);

  return temperature;
};

// LLM utils
/**
 * 从非流式模型结果中拆分 <think></think> 思考内容和最终回答，原样保留正文内容。
 */
export const parseReasoningContent = (text: string): [string, string] => {
  const regex = /<think>([\s\S]*?)<\/think>/;
  const match = text.match(regex);

  if (!match) {
    return ['', text];
  }

  const thinkContent = match[1].trim();
  const answerContent = text.slice(match.index! + match[0].length);

  return [thinkContent, answerContent];
};

/** 返回 `text` 末尾与 `tag` 开头重合的最长真前缀长度（用于跨分片定界符暂存）。 */
const findSuffixPrefixLength = (text: string, tag: string): number => {
  const maxLen = Math.min(text.length, tag.length - 1);
  for (let len = maxLen; len > 0; len--) {
    if (text.endsWith(tag.slice(0, len))) {
      return len;
    }
  }
  return 0;
};

/**
 * 流式 `<think>...</think>` 定界符状态机（零依赖纯函数状态机）。
 *
 * 判定顺序：
 * 1. 若上游已拆分 `reasoning_content` 或关闭 `parseThinkTag`，直接透传并跳过标签解析。
 * 2. `detecting`（流起始）：暂存前缀；一旦确定不可能匹配 `openTag`（或流结束），立即作为正文输出；
 *    命中完整 `openTag` 后切换至 `in_think`，并立刻对同分片剩余文本执行尾标签检测。
 * 3. `in_think`：将上次暂存的疑似尾标签前缀与当前文本拼接后按 `indexOf(closeTag)` 切分；
 *    未命中时仅暂存末尾与 `closeTag` 前缀重合的最长后缀，其余直接作为思考内容输出；
 *    流结束时不再暂存，全部结算为思考内容。
 * 4. `after_think`：透传后续正文。
 *
 * 明确不支持：
 * - 非流起始位置的 `<think>` 标签与多段 `<think>` 块。
 * - 非流式 `parseReasoningContent`（保持独立）。
 */
const createThinkTagStreamParser = ({
  openTag = '<think>',
  closeTag = '</think>'
}: {
  openTag?: string;
  closeTag?: string;
} = {}) => {
  let state: 'detecting' | 'in_think' | 'after_think' = 'detecting';
  let buffer = '';

  const consumeInThink = (text: string, isStreamEnd: boolean) => {
    const combined = buffer + text;
    buffer = '';

    const endIndex = combined.indexOf(closeTag);
    if (endIndex !== -1) {
      state = 'after_think';
      return {
        reasoningContent: combined.slice(0, endIndex),
        content: combined.slice(endIndex + closeTag.length)
      };
    }

    if (!isStreamEnd) {
      const suffixLen = findSuffixPrefixLength(combined, closeTag);
      if (suffixLen > 0) {
        buffer = combined.slice(-suffixLen);
        return {
          reasoningContent: combined.slice(0, -suffixLen),
          content: ''
        };
      }
    }

    return {
      reasoningContent: combined,
      content: ''
    };
  };

  const feed = ({
    content,
    reasoningContent,
    parseThinkTag,
    isStreamEnd
  }: {
    content: string;
    reasoningContent: string;
    parseThinkTag: boolean;
    isStreamEnd: boolean;
  }): { reasoningContent: string; content: string } => {
    if (reasoningContent || !parseThinkTag) {
      state = 'after_think';
      buffer = '';
      return { reasoningContent, content };
    }

    if (state === 'after_think') {
      return { reasoningContent: '', content };
    }

    if (state === 'detecting') {
      buffer += content;

      if (buffer.startsWith(openTag)) {
        const remaining = buffer.slice(openTag.length);
        buffer = '';
        state = 'in_think';
        return consumeInThink(remaining, isStreamEnd);
      }

      if (!isStreamEnd && buffer.length < openTag.length && openTag.startsWith(buffer)) {
        return { reasoningContent: '', content: '' };
      }

      const flushed = buffer;
      buffer = '';
      state = 'after_think';
      return { reasoningContent: '', content: flushed };
    }

    return consumeInThink(content, isStreamEnd);
  };

  return { feed };
};

const INCOMPLETE_OBJECT_ID_CITE_REG = /^[\[【][a-f0-9]{0,24}$/;
const INCOMPLETE_OBJECT_ID_CITE_SUFFIX_REG = /^[\[【][a-f0-9]{24}[\]】](?:\([^\)]*)?$/;
const INCOMPLETE_LITERAL_ID_CITE_REG = /^[\[【](?:i|id|id[\]】](?:\((?:C|CI|CIT|CITE)?)?)?$/;

/**
 * 返回文本末尾仍可能补全为知识库引用（`[24位hex](CITE)` 或 `[id](CITE)`）的最早候选起点；
 * 无候选时返回 -1。长度上限从该候选起点计算，避免前面已闭合的普通括号（如 `【资料】`）挤占缓冲空间。
 */
const findIncompleteDatasetCiteStart = (text: string, maxCiteBufferLength: number): number => {
  const searchFrom = Math.max(0, text.length - maxCiteBufferLength + 1);
  for (let i = searchFrom; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '[' && ch !== '【') continue;
    const tail = text.slice(i);
    if (
      tail.length < maxCiteBufferLength &&
      (INCOMPLETE_OBJECT_ID_CITE_REG.test(tail) ||
        INCOMPLETE_OBJECT_ID_CITE_SUFFIX_REG.test(tail) ||
        INCOMPLETE_LITERAL_ID_CITE_REG.test(tail))
    ) {
      return i;
    }
  }
  return -1;
};

/**
 * 关闭引用展示时，流式剥离 ` ```media-cite ... ``` ` 代码块，避免原始 ID 块泄露到纯文本出口。
 */
const createMediaCiteStreamFilter = () => {
  const mediaCiteFencePrefix = '```media-cite';
  const maxMediaCiteBufferLength = 4096;
  let mediaCiteBuffer = '';

  const feed = ({
    text,
    retainDatasetCite,
    isStreamEnd
  }: {
    text: string;
    retainDatasetCite: boolean;
    isStreamEnd: boolean;
  }): string => {
    if (retainDatasetCite) {
      return text;
    }
    if (!mediaCiteBuffer && !text.includes('`')) {
      return text;
    }

    const buf = mediaCiteBuffer + text;
    mediaCiteBuffer = '';

    if (isStreamEnd) {
      return removeDatasetCiteText(buf, false);
    }

    let out = '';
    let pos = 0;

    while (pos < buf.length) {
      const tickIdx = buf.indexOf('`', pos);
      if (tickIdx === -1) {
        out += buf.slice(pos);
        break;
      }

      out += buf.slice(pos, tickIdx);
      const rest = buf.slice(tickIdx);
      const lowerRest = rest.toLowerCase();

      // 可能是尚未完整的 ```media-cite 起始围栏前缀，暂存等待后续分片。
      if (rest.length < mediaCiteFencePrefix.length && mediaCiteFencePrefix.startsWith(lowerRest)) {
        mediaCiteBuffer = rest;
        break;
      }

      if (lowerRest.startsWith(mediaCiteFencePrefix)) {
        const afterPrefix = rest.slice(mediaCiteFencePrefix.length);
        const newlineIdx = afterPrefix.indexOf('\n');
        if (newlineIdx === -1) {
          if (/^[ \t\r]*$/.test(afterPrefix)) {
            mediaCiteBuffer = rest;
            break;
          }
          out += rest.slice(0, mediaCiteFencePrefix.length);
          pos = tickIdx + mediaCiteFencePrefix.length;
          continue;
        }

        const headerTrailing = afterPrefix.slice(0, newlineIdx);
        if (!/^[ \t\r]*$/.test(headerTrailing)) {
          out += rest.slice(0, mediaCiteFencePrefix.length);
          pos = tickIdx + mediaCiteFencePrefix.length;
          continue;
        }

        const bodyStart = mediaCiteFencePrefix.length + newlineIdx + 1;
        const body = rest.slice(bodyStart);
        const closeMatch = body.match(/(?:^|\r?\n)[ \t]*```[ \t]*(?=\r?\n|$)/);
        if (!closeMatch || closeMatch.index === undefined) {
          if (rest.length >= maxMediaCiteBufferLength) {
            out += rest;
            break;
          }
          mediaCiteBuffer = rest;
          break;
        }

        if (out.endsWith('\r\n')) {
          out = out.slice(0, -2);
        } else if (out.endsWith('\n')) {
          out = out.slice(0, -1);
        }
        pos = tickIdx + bodyStart + closeMatch.index + closeMatch[0].length;
        continue;
      }

      out += '`';
      pos = tickIdx + 1;
    }

    return out;
  };

  return { feed };
};

/**
 * 流式知识库引用（` ```media-cite ... ``` ` 与 `[objectId](CITE)`）统一过滤器，
 * 供普通流（`parseLLMStreamResponse`）与 prompt 工具流（`stream.ts`）在可见正文阶段共用。
 * 每次先剥离媒体引用围栏，再过滤行内引用，仅暂存末尾仍可能构成引用的候选片段直至确认或流结束。
 */
export const createDatasetCiteStreamFilter = () => {
  const mediaCiteFilter = createMediaCiteStreamFilter();
  let citeBuffer = '';
  const maxCiteBufferLength = 32; // [Object](CITE)总长度为32

  const feed = ({
    text,
    retainDatasetCite = true,
    isStreamEnd = false
  }: {
    text: string;
    retainDatasetCite?: boolean;
    isStreamEnd?: boolean;
  }): string => {
    if (retainDatasetCite) {
      return text;
    }

    const mediaStripped = mediaCiteFilter.feed({
      text,
      retainDatasetCite,
      isStreamEnd
    });

    const combined = citeBuffer + mediaStripped;
    if (isStreamEnd) {
      citeBuffer = ''; // 清空缓冲区，避免重复输出
      return removeDatasetCiteText(combined, false);
    }

    const candidateStart = findIncompleteDatasetCiteStart(combined, maxCiteBufferLength);
    if (candidateStart === -1) {
      citeBuffer = '';
      return removeDatasetCiteText(combined, false);
    }

    citeBuffer = combined.slice(candidateStart);
    return removeDatasetCiteText(combined.slice(0, candidateStart), false);
  };

  return { feed };
};

// Parse llm stream part
export const parseLLMStreamResponse = () => {
  const thinkParser = createThinkTagStreamParser();
  const citeFilter = createDatasetCiteStreamFilter();

  // Buffer
  let buffer_finishReason: CompletionFinishReason = null;
  let buffer_usage: LLMCompletionUsage = getLLMDefaultUsage();
  let buffer_reasoningContent = '';
  let buffer_content = '';
  let error: any = undefined;

  /*
    parseThinkTag - 只控制是否主动解析 <think></think>，如果接口已经解析了，则不再解析。
    retainDatasetCite - 是否在 responseContent 中保留知识库引用标记。
    isStreamClosed - 消费端已读完或关闭流（无 finish_reason 的 EOF、用户取消、异常）。
      与收到 finish_reason 一样视为流结束：头标签、尾标签和引用缓冲不再暂存，全部结算返回。
      消费端在任意结束路径以空 part 调用一次即可，没有暂存内容时返回空结果。
  */
  const parsePart = ({
    part,
    parseThinkTag = true,
    retainDatasetCite = true,
    isStreamClosed = false
  }: {
    part: {
      error?: unknown;
      choices?: {
        delta?: {
          content?: string | null;
          reasoning_content?: string | null;
        };
        finish_reason?: CompletionFinishReason;
      }[];
      usage?: LLMCompletionUsage | null;
    };
    parseThinkTag?: boolean;
    retainDatasetCite?: boolean;
    isStreamClosed?: boolean;
  }): {
    error?: any;
    reasoningContent: string;
    content: string; // 原始内容，不去掉 cite
    responseContent: string; // 响应的内容，会去掉 cite
    finishReason: CompletionFinishReason;
  } => {
    const data = (() => {
      buffer_usage = part.usage || buffer_usage;

      const finishReason = part.choices?.[0]?.finish_reason || null;
      buffer_finishReason = finishReason || buffer_finishReason;

      const content = part.choices?.[0]?.delta?.content || '';
      const reasoningContent = part.choices?.[0]?.delta?.reasoning_content || '';
      const isStreamEnd = isStreamClosed || !!buffer_finishReason;

      const { reasoningContent: parsedThinkReasoningContent, content: parsedThinkContent } =
        thinkParser.feed({
          content,
          reasoningContent,
          parseThinkTag,
          isStreamEnd
        });

      const parsedCiteContent = citeFilter.feed({
        text: parsedThinkContent,
        retainDatasetCite,
        isStreamEnd
      });

      return {
        reasoningContent: parsedThinkReasoningContent,
        content: parsedThinkContent,
        responseContent: parsedCiteContent,
        finishReason: buffer_finishReason
      };
    })();

    buffer_reasoningContent += data.reasoningContent;
    buffer_content += data.content;

    error = part.error || error;

    return data;
  };

  const getResponseData = () => {
    return {
      error,
      finish_reason: buffer_finishReason,
      usage: buffer_usage,
      reasoningContent: buffer_reasoningContent,
      content: buffer_content
    };
  };

  const updateFinishReason = (finishReason: CompletionFinishReason) => {
    buffer_finishReason = finishReason;
  };
  const updateError = (err: any) => {
    error = err;
  };

  return {
    parsePart,
    getResponseData,
    updateFinishReason,
    updateError
  };
};

export const parseJsonArgs = <T = Record<string, any>>(str: string) => {
  try {
    return json5.parse(jsonrepair(sliceJsonStr(str))) as T;
  } catch {
    return;
  }
};

/**
 * 校验模型状态、类型及可选视觉能力。保留 modelUnExist 机器码兼容队列降级，
 * 通过独立展示消息区分停用与类型错误；名称来自实际模型记录，不使用用户输入猜测。
 * 当 `isServerDefault` 为 true（服务端默认槽位不可用）时抛出 `ServerConfigError`，
 * 以保留业务码 513000 的同时让 HTTP 入口继续返回 500 并记录 5xx span。
 */
export const assertModelAvailable = ({
  model,
  type,
  vision = false,
  audio = false,
  video = false,
  isServerDefault = false
}: {
  model?:
    | Pick<AIModelDataType, 'name' | 'model' | 'type' | 'isActive' | 'config'>
    | {
        name?: string;
        model?: string;
        type: string;
        isActive?: boolean;
        config: { vision?: boolean };
      };
  type?: `${ModelTypeEnum}`;
  vision?: boolean;
  audio?: boolean;
  video?: boolean;
  isServerDefault?: boolean;
}) => {
  const createError = (displayMessage?: string) =>
    isServerDefault
      ? new ServerConfigError(ModelErrEnum.unExist, displayMessage)
      : new UserError(ModelErrEnum.unExist, displayMessage);

  if (!model) throw createError();
  const name = model.name || model.model;
  if (type && model.type !== type) {
    throw createError(`Model type mismatch: ${name}`);
  }
  if (!model.isActive) {
    throw createError(`Model is disabled: ${name}`);
  }
  if (
    vision &&
    !(model.type === ModelTypeEnum.llm && 'vision' in model.config && model.config.vision)
  ) {
    throw createError(`Model type mismatch: ${name}`);
  }
  if (
    audio &&
    !(model.type === ModelTypeEnum.llm && 'audio' in model.config && model.config.audio)
  ) {
    throw createError(`Model type mismatch: ${name}`);
  }
  if (
    video &&
    !(model.type === ModelTypeEnum.llm && 'video' in model.config && model.config.video)
  ) {
    throw createError(`Model type mismatch: ${name}`);
  }
};
