import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ServerConfigError, UserError } from '@fastgpt/global/common/error/utils';
import type { LLMModelDataType, AIModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type {
  CompletionFinishReason,
  DatasetCiteMode,
  LLMCompletionUsage
} from '@fastgpt/global/core/ai/llm/type';
import { getLLMDefaultUsage, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { createMediaCiteTagStreamFilter } from '@fastgpt/global/core/dataset/mediaCitation';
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

/** 判断片段是否仍可能补全为外部知识库非 ObjectId 引用 `[chunkId](CITE|QUOTE)`。 */
const isIncompleteExternalDatasetCite = (tail: string, maxCiteBufferLength: number): boolean => {
  if (!tail || tail.length >= maxCiteBufferLength) return false;
  const openChar = tail[0];
  if (openChar !== '[' && openChar !== '【') return false;

  const closeIdx = tail.search(/[\]】]/);
  if (closeIdx === -1) {
    return !/[\s()[\]【】]/.test(tail.slice(1));
  }

  const innerId = tail.slice(1, closeIdx);
  if (!innerId || /[\s()[\]【】]/.test(innerId)) return false;

  const afterClose = tail.slice(closeIdx + 1);
  if (afterClose === '') return true;
  if (!afterClose.startsWith('(')) return false;

  const parenBody = afterClose.slice(1);
  if (parenBody.includes(')')) return false;

  const upperBody = parenBody.toUpperCase();
  return 'CITE'.startsWith(upperBody) || 'QUOTE'.startsWith(upperBody);
};

/**
 * 返回文本末尾仍可能补全为知识库引用（`[24位hex](CITE)`、`[id](CITE)` 或外部知识库 `[chunkId](CITE|QUOTE)`）的最早候选起点；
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
        INCOMPLETE_LITERAL_ID_CITE_REG.test(tail) ||
        isIncompleteExternalDatasetCite(tail, maxCiteBufferLength))
    ) {
      return i;
    }
  }
  return -1;
};

/**
 * 流式知识库引用（`<video data-cite-ids="...">` / `<audio data-cite-ids="...">` 与 `[objectId](CITE)` / 外部知识库 `[chunkId](CITE|QUOTE)`）统一过滤器，
 * 供普通流（`parseLLMStreamResponse`）与 prompt 工具流（`stream.ts`）在可见正文阶段共用。
 * 按调用方权限处理媒体引用，再过滤行内角标，仅暂存末尾仍可能构成引用的候选片段直至确认或流结束。
 */
export const createDatasetCiteStreamFilter = () => {
  const mediaCiteFilter = createMediaCiteTagStreamFilter();
  let citeBuffer = '';
  const maxCiteBufferLength = 80; // 覆盖 24 位 ObjectId、36 位 UUID 及常见外部知识库分块 ID + ](CITE|QUOTE)

  const feed = ({
    text,
    retainDatasetCite = true,
    isStreamEnd = false
  }: {
    text: string;
    retainDatasetCite?: DatasetCiteMode;
    isStreamEnd?: boolean;
  }): string => {
    if (retainDatasetCite === true || (!text && !isStreamEnd)) {
      return text;
    }

    const mediaStripped = mediaCiteFilter.feed({
      text,
      retainDatasetCite: retainDatasetCite === 'mediaOnly',
      isStreamEnd
    });

    const combined = citeBuffer + mediaStripped;
    if (isStreamEnd) {
      citeBuffer = ''; // 清空缓冲区，避免重复输出
      return removeDatasetCiteText(combined, retainDatasetCite);
    }

    const candidateStart = findIncompleteDatasetCiteStart(combined, maxCiteBufferLength);
    if (candidateStart === -1) {
      citeBuffer = '';
      return removeDatasetCiteText(combined, retainDatasetCite);
    }

    citeBuffer = combined.slice(candidateStart);
    return removeDatasetCiteText(combined.slice(0, candidateStart), retainDatasetCite);
  };

  return { feed };
};

// Parse llm stream part
export const parseLLMStreamResponse = () => {
  const thinkParser = createThinkTagStreamParser();
  // 正文与推理可能交错返回，未闭合的引用片段不能跨通道拼接。
  const citeFilter = createDatasetCiteStreamFilter();
  const reasoningCiteFilter = createDatasetCiteStreamFilter();

  // Buffer
  let buffer_finishReason: CompletionFinishReason = null;
  let buffer_usage: LLMCompletionUsage = getLLMDefaultUsage();
  let buffer_reasoningContent = '';
  let buffer_content = '';
  let error: any = undefined;

  /*
    parseThinkTag - 只控制是否主动解析 <think></think>，如果接口已经解析了，则不再解析。
    retainDatasetCite - 控制推理与可见正文的引用，原始正文仍用于工具协议解析。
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
    retainDatasetCite?: DatasetCiteMode;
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
        reasoningContent: reasoningCiteFilter.feed({
          text: parsedThinkReasoningContent,
          retainDatasetCite,
          isStreamEnd
        }),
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
