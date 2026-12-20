import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockSearchDatasetData = vi.hoisted(() => vi.fn());
const mockDatasetSearchQueryExtension = vi.hoisted(() => vi.fn());
vi.mock('@fastgpt/service/core/dataset/search/defaultRecall', () => ({
  searchDatasetData: mockSearchDatasetData
}));

vi.mock('@fastgpt/service/core/dataset/search/utils', () => ({
  datasetSearchQueryExtension: mockDatasetSearchQueryExtension
}));

import { defaultSearchDatasetData } from '../../../../core/dataset/search';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type {
  EmbeddingModelDataType,
  LLMModelDataType
} from '@fastgpt/global/core/ai/model/schema';

const embeddingModel: EmbeddingModelDataType = {
  provider: 'test',
  model: 'embedding-model',
  name: 'Embedding model',
  modelId: '68ad85a7463006c963799a01',
  scope: 'system' as const,
  type: ModelTypeEnum.embedding,
  config: {
    defaultToken: 512,
    maxToken: 8192,
    weight: 0
  }
};
const extensionModel: LLMModelDataType = {
  provider: 'test',
  model: 'query-extension-model',
  name: 'Query extension model',
  modelId: '68ad85a7463006c963799a02',
  scope: 'system' as const,
  type: ModelTypeEnum.llm,
  config: {
    maxContext: 32000,
    maxResponse: 4000,
    quoteMaxToken: 16000
  }
};

describe('defaultSearchDatasetData', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSearchDatasetData.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      searchMode: 'embedding',
      limit: 5000,
      similarity: 0,
      usingReRank: false,
      usingSimilarityFilter: false
    });
  });

  it('should drop whitespace-only text queries before extension and recall', async () => {
    await defaultSearchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: 'team-1',
      datasetIds: ['dataset-1'],
      model: embeddingModel,
      textQueries: ['   ', '\n'],
      imageQueries: ['https://files.example.com/query.png'],
      limit: 5000,
      datasetSearchUsingExtensionQuery: true
    });

    expect(mockDatasetSearchQueryExtension).not.toHaveBeenCalled();
    expect(mockSearchDatasetData).toHaveBeenCalledWith(
      expect.objectContaining({
        reRankQuery: '',
        textQueries: []
      })
    );
  });

  it('should trim text queries before query extension', async () => {
    mockDatasetSearchQueryExtension.mockResolvedValue({
      searchQueries: ['first', 'second', 'expanded'],
      reRankQuery: 'first\nsecond\nexpanded',
      aiExtensionResult: undefined
    });

    await defaultSearchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: 'team-1',
      datasetIds: ['dataset-1'],
      model: embeddingModel,
      textQueries: [' first ', ' ', 'second'],
      imageQueries: [],
      limit: 5000,
      datasetSearchUsingExtensionQuery: true,
      datasetSearchExtensionModel: extensionModel
    });

    expect(mockDatasetSearchQueryExtension).toHaveBeenCalledWith(
      expect.objectContaining({
        query: 'first\nsecond',
        llmModel: extensionModel
      })
    );
    expect(mockSearchDatasetData).toHaveBeenCalledWith(
      expect.objectContaining({
        reRankQuery: 'first\nsecond\nexpanded',
        textQueries: ['first', 'second', 'expanded']
      })
    );
  });

  it('preserves ordinary query-extension billing metadata and the external account', async () => {
    const usage = {
      llmModel: extensionModel.model,
      embeddingModel: embeddingModel.model,
      requestId: 'query-extension-request',
      seconds: 1.5,
      inputTokens: 12,
      outputTokens: 4,
      usedUserOpenAIKey: true,
      embeddingTokens: 8
    };
    mockDatasetSearchQueryExtension.mockResolvedValue({
      searchQueries: ['question', 'expanded'],
      reRankQuery: 'question\nexpanded',
      aiExtensionResult: usage
    });
    const userKey = { key: 'test-external-account', baseUrl: 'https://api.example.com/v1' };

    const result = await defaultSearchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: 'team-1',
      datasetIds: ['dataset-1'],
      model: embeddingModel,
      textQueries: ['question'],
      limit: 5000,
      datasetSearchUsingExtensionQuery: true,
      datasetSearchExtensionModel: extensionModel,
      userKey
    });

    expect(result.queryExtensionResult).toEqual({ ...usage, query: 'question\nexpanded' });
    expect(mockDatasetSearchQueryExtension).toHaveBeenCalledWith(
      expect.objectContaining({ userKey })
    );
    expect(mockSearchDatasetData).toHaveBeenCalledWith(expect.objectContaining({ userKey }));
  });

  it('normalizes and deduplicates uppercase 24-hex teamId and datasetIds', async () => {
    const teamId = '6b23a389681a1ecb8ac18a01';
    const datasetId = '6b23a389681a1ecb8ac18a02';

    await defaultSearchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: teamId.toUpperCase(),
      datasetIds: [datasetId.toUpperCase(), datasetId],
      model: embeddingModel,
      textQueries: ['alpha'],
      limit: 5000,
      datasetSearchUsingExtensionQuery: false
    });

    expect(mockDatasetSearchQueryExtension).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId,
        datasetIds: [datasetId]
      })
    );
    expect(mockSearchDatasetData).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId,
        datasetIds: [datasetId]
      })
    );
  });
});
