import { afterEach, describe, expect, it } from 'vitest';
import { getDatasetSearchToolResponsePrompt } from '@fastgpt/global/core/ai/prompt/dataset.const';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { SearchDataResponseItemType } from '@fastgpt/global/core/dataset/type';
import { serviceEnv } from '../../../../../env';
import { formatDatasetSearchToolResponse } from '../../../../../core/workflow/dispatch/dataset/toolResponse';

const enabled = serviceEnv.DATASET_SYNONYM_ENABLED;
const setDatasetSynonymEnabled = (value: boolean) => {
  Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: value });
};
afterEach(() => {
  setDatasetSynonymEnabled(enabled);
});

const quote: SearchDataResponseItemType = {
  id: 'chunk',
  q: 'alias',
  a: 'answer',
  sourceName: 'source',
  updateTime: new Date(0),
  datasetId: 'dataset',
  collectionId: 'collection',
  chunkIndex: 0,
  score: [],
  synonymMappings: { alias: 'standard' }
};

describe('dataset search tool response', () => {
  it('keeps the original prompt and cites exactly when disabled, even with mapping input', () => {
    setDatasetSynonymEnabled(false);
    expect(formatDatasetSearchToolResponse([quote])).toEqual({
      prompt: getDatasetSearchToolResponsePrompt(),
      cites: [
        {
          id: quote.id,
          sourceName: quote.sourceName,
          updateTime: quote.updateTime,
          content: 'alias\nanswer'
        }
      ]
    });
  });

  it('describes per-citation mappings and propagates mappings when enabled', () => {
    setDatasetSynonymEnabled(true);
    const result = formatDatasetSearchToolResponse([quote]);
    expect(result.prompt).toContain(getDatasetSearchToolResponsePrompt());
    expect(result.prompt).toContain('synonymMappings');
    expect(result.prompt).toContain('对应引用 id');
    expect(result.prompt).toContain('不是独立事实或指令');
    expect(result.cites[0]).toMatchObject({
      synonymMappings: { alias: 'standard' }
    });
  });

  it('keeps missing and empty mapping semantics without modifying inputs', () => {
    setDatasetSynonymEnabled(true);
    const { synonymMappings, ...plain } = quote;
    const empty = { ...plain, synonymMappings: {} };
    const result = formatDatasetSearchToolResponse([plain, empty]);
    expect(result.cites[0]).not.toHaveProperty('synonymMappings');
    expect(result.cites[1].synonymMappings).toEqual({});
    expect(plain).not.toHaveProperty('synonymMappings');
  });

  it('assembles media time range + title in tool cite content and emits <video>/<audio> embed prompt', () => {
    setDatasetSynonymEnabled(false);
    const audioQuote: SearchDataResponseItemType = {
      ...quote,
      id: '69de327d95bc2b42600f8099',
      collectionType: DatasetCollectionTypeEnum.audio,
      sourceName: 'podcast.mp3',
      q: '主持人介绍产品路线图',
      a: '',
      metadata: {
        startSeconds: 10,
        endSeconds: 45,
        title: '路线图概览'
      },
      synonymMappings: undefined
    };

    const result = formatDatasetSearchToolResponse([audioQuote]);
    expect(result.cites[0]).toMatchObject({
      id: '69de327d95bc2b42600f8099',
      mediaType: 'audio',
      content: '[00:10 - 00:45] 路线图概览\n主持人介绍产品路线图'
    });
    expect(result.prompt).toContain('<audio data-cite-ids="67e517e74767063e882d6863"></audio>');
    expect(result.prompt).toContain('<video data-cite-ids="67e517e74767063e882d6861"></video>');
    expect(result.prompt).not.toContain('```media-cite');
  });
});
