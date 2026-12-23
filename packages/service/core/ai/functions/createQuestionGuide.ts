import type { ModelCallUsage } from '@fastgpt/global/support/wallet/bill/type';
import type { ChatCompletionMessageParam } from '@fastgpt/global/core/ai/llm/type';
import { getLowestReasoningEffort } from '@fastgpt/global/core/ai/llm/utils';
import {
  QuestionGuidePrompt,
  QuestionGuideFooterPrompt
} from '@fastgpt/global/core/ai/prompt/agent';
import { createLLMResponse } from '../llm/request';
import { checkOutputTextModeration } from '../../plugin/moderation/output';
import { getLogger, LogCategories } from '../../../common/logger';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { parseModelJsonArray } from './utils';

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
  calls?: ModelCallUsage[];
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
    usage: { calls, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens }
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

  const parsedRes = parseModelJsonArray(answer);
  if (!parsedRes.ok) {
    logger.warn(
      parsedRes.stage === 'missing_array'
        ? 'Question guide response missing JSON array'
        : 'Failed to parse question guide JSON',
      parsedRes.stage === 'parse_json'
        ? { stage: parsedRes.stage, error: parsedRes.error }
        : { stage: parsedRes.stage }
    );
    return {
      result: [],
      calls,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens
    };
  }

  const rawList = parsedRes.items.filter(
    (item): item is string => typeof item === 'string' && item.trim().length > 0
  );

  try {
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
      calls,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens
    };
  } catch (error) {
    logger.warn('Failed to moderate question guide suggestions', {
      stage: 'moderation',
      error
    });

    return {
      result: [],
      calls,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens
    };
  }
}
