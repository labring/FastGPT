import type { ModelCallUsage } from '@fastgpt/global/support/wallet/bill/type';
import { createLLMResponse } from '../../../ai/llm/request';
import { getLogger, LogCategories } from '../../../../common/logger';
import { normalizeImageToBase64 } from '../utils';
import { getMultipleDataToBase64 } from '../../../../common/system/constants';
import type { OpenaiAccountType } from '@fastgpt/global/support/user/team/type';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';

const logger = getLogger(LogCategories.MODULE.DATASET.DATA);

type ImageCaptionQueries = {
  calls: ModelCallUsage[];
  model?: string;
  queries: string[];
  requestIds: string[];
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  seconds: number;
  usedUserOpenAIKey: boolean;
};

const emptyImageCaptionQueries = (): ImageCaptionQueries => ({
  calls: [],
  queries: [],
  requestIds: [],
  inputTokens: 0,
  outputTokens: 0,
  seconds: 0,
  usedUserOpenAIKey: false
});

/**
 * 将图片 query 转成可参与文本召回的图片描述 query。
 * 搜索入口已从候选知识库中选出首个可用 VLM；全部不可用或单张图片生成失败时，
 * 只降级图片描述召回，不影响文本检索。
 * 原始图片仍可能继续走图片向量召回，所以这里不会抛出错误中断搜索。
 */
export const getImageCaptionQueries = async ({
  vlmModel,
  imageQueries,
  userKey,
  teamId,
  stopSignal
}: {
  vlmModel?: LLMModelDataType;
  imageQueries: string[];
  userKey?: OpenaiAccountType;
  teamId: string;
  stopSignal?: AbortSignal;
}): Promise<ImageCaptionQueries> => {
  if (!vlmModel || imageQueries.length === 0 || stopSignal?.aborted) {
    return emptyImageCaptionQueries();
  }

  const vlmModelData = vlmModel;

  // 批量入口一次求值下传，避免同批图片混合转/不转 base64
  const toBase64 = getMultipleDataToBase64();
  const results = await Promise.all(
    imageQueries.map(async (url, index) => {
      if (stopSignal?.aborted) {
        return {
          query: '',
          requestId: '',
          inputTokens: 0,
          outputTokens: 0,
          seconds: 0,
          usedUserOpenAIKey: false
        };
      }
      try {
        const llmStartTime = Date.now();
        const {
          answerText,
          requestId,
          usage: {
            calls,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheCreationTokens,
            usedUserOpenAIKey
          }
        } = await createLLMResponse({
          userKey,
          teamId,
          signal: stopSignal,
          saveLLMResponseRecord: false,
          body: {
            model: vlmModelData,
            stream: true,
            useVision: true,
            messages: [
              {
                role: 'user',
                content: [
                  {
                    type: 'image_url',
                    image_url: {
                      url: await normalizeImageToBase64(url, toBase64)
                    }
                  },
                  {
                    type: 'text',
                    text: '请用一句话描述这张图片的主体、场景、颜色、文字和关键视觉特征。只输出描述，不要解释。'
                  }
                ]
              }
            ] as any
          }
        });

        return {
          calls: calls ?? [{ inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens }],
          query: answerText.trim(),
          requestId,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheCreationTokens,
          seconds: +((Date.now() - llmStartTime) / 1000).toFixed(2),
          usedUserOpenAIKey
        };
      } catch (error) {
        if (!stopSignal?.aborted) {
          logger.warn('Image caption generation failed during dataset search', {
            model: vlmModelData.model,
            imageIndex: index,
            error
          });
        }

        return {
          query: '',
          requestId: '',
          inputTokens: 0,
          outputTokens: 0,
          seconds: 0,
          usedUserOpenAIKey: false
        };
      }
    })
  );
  const validResults = results.filter((item) => item.query);
  const billableResults = results.filter((item) => item.inputTokens > 0 || item.outputTokens > 0);

  return {
    model: vlmModelData.model,
    calls: results.flatMap((row) => row.calls ?? []),
    queries: validResults.map((item) => item.query),
    requestIds: results.map((item) => item.requestId).filter(Boolean),
    inputTokens: results.reduce((sum, item) => sum + item.inputTokens, 0),
    outputTokens: results.reduce((sum, item) => sum + item.outputTokens, 0),
    cacheReadTokens: results.reduce((sum, item) => sum + (item.cacheReadTokens ?? 0), 0),
    cacheCreationTokens: results.reduce((sum, item) => sum + (item.cacheCreationTokens ?? 0), 0),
    seconds: results.reduce((sum, item) => sum + item.seconds, 0),
    usedUserOpenAIKey:
      billableResults.length > 0 && billableResults.every((item) => item.usedUserOpenAIKey)
  };
};
