import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { DatasetCollectionTagTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { DatasetCollectionTagV2Record } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo.type';

const { listByDatasetMock, createLLMResponseMock } = vi.hoisted(() => ({
  listByDatasetMock: vi.fn(),
  createLLMResponseMock: vi.fn()
}));

vi.mock('@fastgpt/dal/db/container', () => ({
  injectRepo: () => ({ listByDataset: listByDatasetMock })
}));
vi.mock('@fastgpt/dal/db/repos/datasetCollectionTagV2/repo', () => ({
  DatasetCollectionTagV2RepoToken: Symbol('DatasetCollectionTagV2RepoToken')
}));
vi.mock('@fastgpt/service/core/ai/llm/request', () => ({
  createLLMResponse: createLLMResponseMock
}));

import { extractMetadataFilter } from '../../../../core/ai/functions/metadataFilter';

const llmModel: LLMModelDataType = {
  modelId: 'tag-model-1',
  provider: 'openai',
  model: 'gpt-tag',
  name: 'GPT Tag',
  type: ModelTypeEnum.llm,
  scope: ModelScopeEnum.system,
  isActive: true,
  config: {
    maxContext: 4000,
    maxResponse: 1000,
    quoteMaxToken: 2000,
    reasoning: false,
    reasoningEffort: false
  }
};

const tagRecord = ({
  tag,
  tagType = DatasetCollectionTagTypeEnum.string,
  options = [],
  datasetId = 'dataset_1'
}: {
  tag: string;
  tagType?: DatasetCollectionTagTypeEnum;
  options?: string[];
  datasetId?: string;
}): DatasetCollectionTagV2Record => ({
  _id: `${datasetId}_${tag}`,
  teamId: 'team_1',
  datasetId,
  tag,
  tagType,
  options,
  fromMigration: false
});

const llmResponse = (answerText: string, overrides: Record<string, unknown> = {}) => ({
  answerText,
  requestId: 'req-tag-filter-1',
  usage: {
    inputTokens: 30,
    outputTokens: 12,
    cacheReadTokens: 4,
    cacheCreationTokens: 2,
    usedUserOpenAIKey: false
  },
  ...overrides
});

describe('extractMetadataFilter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listByDatasetMock.mockResolvedValue([]);
  });

  it('skips the model call when selected datasets have no tag definitions', async () => {
    const result = await extractMetadataFilter({
      query: '查询物料编码 A-1001',
      datasetIds: ['dataset_1'],
      model: llmModel,
      teamId: 'team_1'
    });

    expect(result).toBeUndefined();
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });

  it('unions and dedupes tag definitions, validates conditions by type/op, and returns filter with usage', async () => {
    listByDatasetMock
      .mockResolvedValueOnce([
        tagRecord({ tag: '产品线', options: ['A', 'B'] }),
        tagRecord({ tag: '评分', tagType: DatasetCollectionTagTypeEnum.number })
      ])
      .mockResolvedValueOnce([
        tagRecord({ tag: '产品线', options: ['A', 'B'], datasetId: 'dataset_2' }),
        tagRecord({
          tag: '年份',
          tagType: DatasetCollectionTagTypeEnum.number,
          datasetId: 'dataset_2'
        }),
        tagRecord({
          tag: '标签',
          tagType: DatasetCollectionTagTypeEnum.array,
          datasetId: 'dataset_2'
        }),
        tagRecord({
          tag: '时间',
          tagType: DatasetCollectionTagTypeEnum.datetime,
          datasetId: 'dataset_2'
        })
      ]);

    createLLMResponseMock.mockResolvedValue(
      llmResponse(
        '```json\n' +
          JSON.stringify({
            logic: 'AND',
            conditions: [
              { tag: ' 产品线 ', tagType: 'string', op: '$eq', value: 'A' },
              { tag: '评分', tagType: 'number', op: '$gt', value: '9' },
              { tag: '年份', tagType: 'number', op: '$contains', value: 2024 },
              { tag: '不存在', tagType: 'string', op: '$eq', value: 'x' },
              { tag: '标签', tagType: 'array', op: '$contains', value: 'x' },
              { tag: '时间', tagType: 'datetime', op: '$gt', value: '2024-01-01' },
              { tag: '评分', tagType: 'number', op: '$eq', value: 'not-a-number' }
            ]
          }) +
          '\n```'
      )
    );

    const result = await extractMetadataFilter({
      query: '查询产品线 A 且评分大于 9 的材料',
      datasetIds: ['dataset_1', 'dataset_2'],
      model: llmModel,
      teamId: 'team_1'
    });

    expect(createLLMResponseMock).toHaveBeenCalledTimes(1);
    const requestBody = createLLMResponseMock.mock.calls[0][0].body;
    expect(requestBody.model).toBe(llmModel);
    expect(requestBody.messages[0].role).toBe('system');
    const userPayload = JSON.parse(requestBody.messages[1].content);
    expect(userPayload.query).toBe('查询产品线 A 且评分大于 9 的材料');
    expect(userPayload.fields).toEqual([
      { tag: '产品线', tagType: 'string', options: ['A', 'B'] },
      { tag: '评分', tagType: 'number', options: [] },
      { tag: '年份', tagType: 'number', options: [] },
      { tag: '标签', tagType: 'array', options: [] },
      { tag: '时间', tagType: 'datetime', options: [] }
    ]);

    expect(result).toBeDefined();
    expect(result!.value.conditions).toEqual([
      { tag: '产品线', tagType: 'string', op: '$eq', value: 'A' },
      { tag: '评分', tagType: 'number', op: '$gt', value: 9 },
      { tag: '标签', tagType: 'array', op: '$contains', value: 'x' },
      { tag: '时间', tagType: 'datetime', op: '$gt', value: '2024-01-01' }
    ]);
    expect(JSON.parse(result!.filter!)).toEqual({
      tags: {
        $and: [
          { 产品线: { $eq: 'A' } },
          { 评分: { $gt: 9 } },
          { 标签: { $contains: 'x' } },
          { 时间: { $gt: '2024-01-01' } }
        ]
      }
    });
    expect(result).toMatchObject({
      requestId: 'req-tag-filter-1',
      inputTokens: 30,
      outputTokens: 12,
      cacheReadTokens: 4,
      cacheCreationTokens: 2,
      usedUserOpenAIKey: false
    });
    expect(result!.seconds).toBeGreaterThanOrEqual(0);
  });

  it('caps options sent to the model per tag', async () => {
    const manyOptions = Array.from({ length: 60 }, (_, index) => `option-${index}`);
    listByDatasetMock.mockResolvedValueOnce([tagRecord({ tag: '大类', options: manyOptions })]);
    createLLMResponseMock.mockResolvedValue(
      llmResponse(JSON.stringify({ logic: 'AND', conditions: [] }))
    );

    const result = await extractMetadataFilter({
      query: '查询大类 option-1',
      datasetIds: ['dataset_1'],
      model: llmModel,
      teamId: 'team_1'
    });

    const userPayload = JSON.parse(createLLMResponseMock.mock.calls[0][0].body.messages[1].content);
    expect(userPayload.fields[0].options).toHaveLength(50);
    expect(userPayload.fields[0].options[0]).toBe('option-0');
    expect(result?.value.conditions).toEqual([]);
  });

  it('returns undefined for invalid JSON and honors aborted signals', async () => {
    listByDatasetMock.mockResolvedValue([tagRecord({ tag: '产品线', options: ['A'] })]);
    createLLMResponseMock.mockResolvedValueOnce(llmResponse('not-json'));
    const invalid = await extractMetadataFilter({
      query: '查询产品线 A',
      datasetIds: ['dataset_1'],
      model: llmModel,
      teamId: 'team_1'
    });
    expect(invalid).toBeUndefined();

    const controller = new AbortController();
    controller.abort();
    createLLMResponseMock.mockClear();
    const aborted = await extractMetadataFilter({
      query: '查询产品线 A',
      datasetIds: ['dataset_1'],
      model: llmModel,
      teamId: 'team_1',
      signal: controller.signal
    });
    expect(aborted).toBeUndefined();
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });

  it('propagates model errors to callers so dispatch can fail open', async () => {
    listByDatasetMock.mockResolvedValue([tagRecord({ tag: '产品线', options: ['A'] })]);
    createLLMResponseMock.mockRejectedValue(new Error('llm down'));

    await expect(
      extractMetadataFilter({
        query: '查询产品线 A',
        datasetIds: ['dataset_1'],
        model: llmModel,
        teamId: 'team_1'
      })
    ).rejects.toThrow('llm down');
  });
});
