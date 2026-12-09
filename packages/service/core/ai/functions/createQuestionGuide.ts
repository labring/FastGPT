import type { ChatCompletionMessageParam } from '@fastgpt/global/core/ai/llm/type';
import { getLowestReasoningEffort } from '@fastgpt/global/core/ai/llm/utils';
import {
  QuestionGuidePrompt,
  QuestionGuideFooterPrompt
} from '@fastgpt/global/core/ai/prompt/agent';
import json5 from 'json5';
import { createLLMResponse } from '../llm/request';
import { checkOutputTextModeration } from '../../plugin/moderation/output';
import { getLogger, LogCategories } from '../../../common/logger';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';

const logger = getLogger(LogCategories.MODULE.AI.FUNCTIONS);

export async function createQuestionGuide({
  messages,
  model,
  customPrompt,
  teamId
}: {
  messages: ChatCompletionMessageParam[];
  model: LLMModelDataType;
  customPrompt?: string;
  teamId: string;
}): Promise<{
  result: string[];
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}> {
  const concatMessages: ChatCompletionMessageParam[] = [
    ...messages,
    {
      role: 'user',
      content: `${customPrompt || QuestionGuidePrompt}\n${QuestionGuideFooterPrompt}`
    }
  ];

  const lowestReasoningEffort = getLowestReasoningEffort(model);
  const {
    answerText: answer,
    usage: { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens }
  } = await createLLMResponse({
    teamId,
    saveLLMResponseRecord: false,
    body: {
      model,
      messages: concatMessages,
      stream: true,
      ...(lowestReasoningEffort ? { reasoning_effort: lowestReasoningEffort } : {})
    }
  });

  const start = answer.indexOf('[');
  const end = answer.lastIndexOf(']');

  if (start === -1 || end === -1) {
    logger.warn('Question guide response missing JSON array', { answer });
    return {
      result: [],
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens
    };
  }

  const jsonStr = answer.substring(start, end + 1);

  try {
    // 优先原样解析，保留问题中的转义引号、反斜杠和连续空格；
    // 解析失败时（如模型把整段引号转义成 [\"a\"]），沿用旧的清理方式去掉转义符和连续空格后再解析。
    const parsed: unknown = (() => {
      try {
        return json5.parse(jsonStr);
      } catch {
        return json5.parse(jsonStr.replace(/(\\n|\\)/g, '').replace(/  /g, ''));
      }
    })();
    const rawList = Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];

    const moderatedList: string[] = [];
    for (const item of rawList) {
      const checkRes = await checkOutputTextModeration({
        text: item,
        targetField: 'questionGuide',
        context: { teamId }
      });
      if (checkRes.isPass) {
        moderatedList.push(item);
      }
    }

    return {
      result: moderatedList,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens
    };
  } catch (error) {
    logger.warn('Failed to parse question guide JSON', { error, raw: jsonStr });

    return {
      result: [],
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens
    };
  }
}
