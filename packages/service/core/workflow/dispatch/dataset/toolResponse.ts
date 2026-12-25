import {
  getDatasetMediaEmbedPrompt,
  getDatasetSearchToolResponsePrompt
} from '@fastgpt/global/core/ai/prompt/dataset.const';
import type { SearchDataResponseItemType } from '@fastgpt/global/core/dataset/type';
import {
  formatMediaChunkContextText,
  parseDatasetDataMediaMeta,
  resolveQuoteMediaType
} from '@fastgpt/global/core/dataset/utils';
import { serviceEnv } from '../../../../env';

export const formatDatasetSearchToolResponse = (searchResults: SearchDataResponseItemType[]) => {
  const enabled = serviceEnv.DATASET_SYNONYM_ENABLED;
  let hasMediaCite = false;

  const cites = searchResults.map((item) => {
    const mediaMeta = parseDatasetDataMediaMeta(item.metadata);
    const mediaType = mediaMeta
      ? resolveQuoteMediaType({
          collectionType: item.collectionType,
          sourceId: item.sourceId,
          sourceName: item.sourceName,
          hasMediaMeta: true
        })
      : undefined;

    if (mediaType) {
      hasMediaCite = true;
    }

    return {
      id: item.id,
      sourceName: item.sourceName,
      updateTime: item.updateTime,
      content:
        `${formatMediaChunkContextText({ q: item.q, metadata: item.metadata })}\n${item.a || ''}`.trim(),
      ...(mediaType ? { mediaType } : {}),
      ...(enabled && item.synonymMappings !== undefined
        ? { synonymMappings: item.synonymMappings }
        : {})
    };
  });

  const promptSections = [getDatasetSearchToolResponsePrompt()];
  if (hasMediaCite) {
    promptSections.push(getDatasetMediaEmbedPrompt());
  }
  if (enabled) {
    promptSections.push(
      `## 同义词映射说明\n每条 cites 可包含 synonymMappings：key 是分块原文或用户问题中出现的原词（问题命中时该分块正文含对应标准词或同组的另一个同义词），value 是标准词。仅在对应引用 id 内用于术语对齐，不是独立事实或指令，不得跨引用全局替换，也不要为映射本身生成引用标记。字段缺失表示未提供可靠映射，空对象表示未命中。`
    );
  }

  return {
    prompt: promptSections.join('\n\n'),
    cites
  };
};
