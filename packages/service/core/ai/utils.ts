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

// Parse llm stream part
export const parseLLMStreamResponse = () => {
  let isInThinkTag: boolean | undefined = undefined;
  let startTagBuffer = '';
  let endTagBuffer = '';

  const thinkStartChars = '<think>';
  const thinkEndChars = '</think>';

  /*
    think 阶段检测 </think>：把上次暂存的疑似尾标签与本次内容拼接后统一判定。
      abc</think>xyz - 命中尾标签，之前为思考内容，之后为答复内容
      abc</th        - 末尾可能是尾标签开头，暂存 "</th" 等待下一段，"abc" 直接作为思考内容
      abc<x          - 未命中，全部作为思考内容
    流已结束时不再暂存，剩余内容全部作为思考内容返回，避免丢失。
  */
  const parseThinkContent = (text: string, isStreamEnd: boolean) => {
    const thinkText = endTagBuffer + text;
    endTagBuffer = '';

    const endIndex = thinkText.indexOf(thinkEndChars);
    if (endIndex !== -1) {
      isInThinkTag = false;
      return {
        reasoningContent: thinkText.slice(0, endIndex),
        content: thinkText.slice(endIndex + thinkEndChars.length)
      };
    }

    if (!isStreamEnd) {
      for (let i = thinkEndChars.length - 1; i > 0; i--) {
        if (thinkText.endsWith(thinkEndChars.slice(0, i))) {
          endTagBuffer = thinkText.slice(-i);
          break;
        }
      }
    }

    return {
      reasoningContent: thinkText.slice(0, thinkText.length - endTagBuffer.length),
      content: ''
    };
  };

  let citeBuffer = '';
  const maxCiteBufferLength = 32; // [Object](CITE)总长度为32

  // Buffer
  let buffer_finishReason: CompletionFinishReason = null;
  let buffer_usage: LLMCompletionUsage = getLLMDefaultUsage();
  let buffer_reasoningContent = '';
  let buffer_content = '';
  let error: any = undefined;

  /* 
    parseThinkTag - 只控制是否主动解析 <think></think>，如果接口已经解析了，则不再解析。
    retainDatasetCite - 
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

      // Parse think
      const { reasoningContent: parsedThinkReasoningContent, content: parsedThinkContent } =
        (() => {
          if (reasoningContent || !parseThinkTag) {
            isInThinkTag = false;
            return { reasoningContent, content };
          }

          // 如果不在 think 标签中，或者有 reasoningContent(接口已解析），则返回 reasoningContent 和 content
          if (isInThinkTag === false) {
            return {
              reasoningContent: '',
              content
            };
          }

          // 检测是否为 think 标签开头的数据
          if (isInThinkTag === undefined) {
            // Parse content think and answer
            startTagBuffer += content;
            // 太少内容时候，暂时不解析
            if (startTagBuffer.length < thinkStartChars.length) {
              if (isStreamEnd) {
                const tmpContent = startTagBuffer;
                startTagBuffer = '';
                return {
                  reasoningContent: '',
                  content: tmpContent
                };
              }
              return {
                reasoningContent: '',
                content: ''
              };
            }

            if (startTagBuffer.startsWith(thinkStartChars)) {
              isInThinkTag = true;
              // 头标签之后的内容同样可能包含 </think>
              return parseThinkContent(startTagBuffer.slice(thinkStartChars.length), isStreamEnd);
            }

            // 如果未命中 think 标签，则认为不在 think 标签中，返回 buffer 内容作为 content
            isInThinkTag = false;
            return {
              reasoningContent: '',
              content: startTagBuffer
            };
          }

          // 确认是 think 标签内容，开始返回 think 内容，并实时检测 </think>
          return parseThinkContent(content, isStreamEnd);
        })();

      // Parse datset cite
      if (retainDatasetCite) {
        return {
          reasoningContent: parsedThinkReasoningContent,
          content: parsedThinkContent,
          responseContent: parsedThinkContent,
          finishReason: buffer_finishReason
        };
      }

      // 缓存包含 [ 的字符串，直到超出 maxCiteBufferLength 再一次性返回
      const parseCite = (text: string) => {
        // 结束时，返回所有剩余内容
        if (isStreamEnd) {
          const content = citeBuffer + text;
          citeBuffer = ''; // 清空缓冲区，避免重复输出
          return {
            content: removeDatasetCiteText(content, false)
          };
        }

        // 新内容包含 [，初始化缓冲数据
        if (text.includes('[') || text.includes('【')) {
          const index = text.indexOf('[') !== -1 ? text.indexOf('[') : text.indexOf('【');
          const beforeContent = citeBuffer + text.slice(0, index);
          citeBuffer = text.slice(index);

          // beforeContent 可能是：普通字符串，带 [ 的字符串
          return {
            content: removeDatasetCiteText(beforeContent, false)
          };
        }
        // 处于 Cite 缓冲区，判断是否满足条件
        else if (citeBuffer) {
          citeBuffer += text;

          // 检查缓冲区长度是否达到完整Quote长度或已经流结束
          if (citeBuffer.length >= maxCiteBufferLength) {
            const content = removeDatasetCiteText(citeBuffer, false);
            citeBuffer = '';

            return {
              content
            };
          } else {
            // 暂时不返回内容
            return { content: '' };
          }
        }

        return {
          content: text
        };
      };
      const { content: pasedCiteContent } = parseCite(parsedThinkContent);

      return {
        reasoningContent: parsedThinkReasoningContent,
        content: parsedThinkContent,
        responseContent: pasedCiteContent,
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
};
