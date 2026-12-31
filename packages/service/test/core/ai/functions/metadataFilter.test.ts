import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { DatasetCollectionTagTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { DatasetCollectionTagV2Record } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo.type';

const {
  listByDatasetMock,
  listForCatalogMock,
  createLLMResponseMock,
  countGptMessagesTokensMock,
  repoOptions
} = vi.hoisted(() => ({
  listByDatasetMock: vi.fn(),
  listForCatalogMock: vi.fn(),
  createLLMResponseMock: vi.fn(),
  countGptMessagesTokensMock: vi.fn(async () => 100),
  // 受限读取是可选能力：缺失时仓储只暴露全量读取方法。
  repoOptions: { hasBoundedCatalogRead: true }
}));

vi.mock('@fastgpt/dal/db/container', () => ({
  injectRepo: () => ({
    ...(repoOptions.hasBoundedCatalogRead ? { listForCatalog: listForCatalogMock } : {}),
    listByDataset: listByDatasetMock
  })
}));
vi.mock('@fastgpt/dal/db/repos/datasetCollectionTagV2/repo', () => ({
  DatasetCollectionTagV2RepoToken: Symbol('DatasetCollectionTagV2RepoToken')
}));
// 生产实现直接从 createLLMResponse 定义文件导入，mock 必须指向同一模块才能拦截。
vi.mock('@fastgpt/service/core/ai/llm/request/createLLMResponse', () => ({
  createLLMResponse: createLLMResponseMock
}));
// 上下文预算校验复用统一 token 计数入口：用例固定计数结果，避免依赖真实分词器。
vi.mock('@fastgpt/service/common/string/tiktoken', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/string/tiktoken')>();
  return {
    ...actual,
    countGptMessagesTokens: countGptMessagesTokensMock
  };
});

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
    repoOptions.hasBoundedCatalogRead = true;
    // 默认走受限读取路径：按仓储契约返回行数与超限信号，便于断言读取参数。
    listForCatalogMock.mockImplementation(async (input: { limit: number }) => {
      const rows = await listByDatasetMock(input);
      return { rows: rows.slice(0, input.limit), exceeded: rows.length > input.limit };
    });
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
    // 提示词里的操作符说明与执行器白名单同源：array 只支持包含与空值类操作符。
    expect(requestBody.messages[0].content).toContain(
      'array: $contains、$notContains、$empty、$notEmpty'
    );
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
    expect(result?.value?.conditions).toEqual([
      { tag: '产品线', tagType: 'string', op: '$eq', value: 'A' },
      { tag: '评分', tagType: 'number', op: '$gt', value: 9 },
      { tag: '标签', tagType: 'array', op: '$contains', value: 'x' },
      { tag: '时间', tagType: 'datetime', op: '$gt', value: '2024-01-01' }
    ]);
    expect(JSON.parse(result?.filter ?? '{}')).toEqual({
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
      usage: {
        inputTokens: 30,
        outputTokens: 12,
        cacheReadTokens: 4,
        cacheCreationTokens: 2,
        usedUserOpenAIKey: false
      }
    });
    expect(result?.seconds).toBeGreaterThanOrEqual(0);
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
    expect(result?.value?.conditions).toEqual([]);
  });

  it('returns the model usage without a filter when the answer is empty or not valid JSON', async () => {
    listByDatasetMock.mockResolvedValue([tagRecord({ tag: '产品线', options: ['A'] })]);

    createLLMResponseMock.mockResolvedValueOnce(llmResponse('not-json'));
    const invalid = await extractMetadataFilter({
      query: '查询产品线 A',
      datasetIds: ['dataset_1'],
      model: llmModel,
      teamId: 'team_1'
    });
    // 解析失败不再丢弃已产生的用量：调用方仍需结算这次抽取消耗。
    expect(invalid?.value).toBeUndefined();
    expect(invalid?.filter).toBeUndefined();
    expect(invalid?.usage.inputTokens).toBe(30);
    expect(invalid?.usage.outputTokens).toBe(12);

    createLLMResponseMock.mockResolvedValueOnce(llmResponse(''));
    const empty = await extractMetadataFilter({
      query: '查询产品线 A',
      datasetIds: ['dataset_1'],
      model: llmModel,
      teamId: 'team_1'
    });
    expect(empty?.value).toBeUndefined();
    expect(empty?.filter).toBeUndefined();
    expect(empty?.usage.inputTokens).toBe(30);
  });

  it('returns the model usage without a filter when the flow is cancelled after the model returns', async () => {
    listByDatasetMock.mockResolvedValue([tagRecord({ tag: '产品线', options: ['A'] })]);
    const controller = new AbortController();
    createLLMResponseMock.mockImplementationOnce(async () => {
      controller.abort();
      return llmResponse(JSON.stringify({ logic: 'AND', conditions: [] }));
    });

    const cancelled = await extractMetadataFilter({
      query: '查询产品线 A',
      datasetIds: ['dataset_1'],
      model: llmModel,
      teamId: 'team_1',
      signal: controller.signal
    });

    expect(cancelled?.value).toBeUndefined();
    expect(cancelled?.filter).toBeUndefined();
    expect(cancelled?.usage.inputTokens).toBe(30);
    expect(cancelled?.usage.outputTokens).toBe(12);
  });

  it('honors aborted signals before calling the model', async () => {
    listByDatasetMock.mockResolvedValue([tagRecord({ tag: '产品线', options: ['A'] })]);
    const controller = new AbortController();
    controller.abort();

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

  it('only accepts finite numbers or numeric strings for number tags', async () => {
    listByDatasetMock.mockResolvedValue([
      tagRecord({ tag: '评分', tagType: DatasetCollectionTagTypeEnum.number })
    ]);
    createLLMResponseMock.mockResolvedValue(
      llmResponse(
        JSON.stringify({
          logic: 'AND',
          conditions: [
            { tag: '评分', tagType: 'number', op: '$eq', value: [9] },
            { tag: '评分', tagType: 'number', op: '$gt', value: true },
            { tag: '评分', tagType: 'number', op: '$gte', value: '12' },
            { tag: '评分', tagType: 'number', op: '$lt', value: 3 }
          ]
        })
      )
    );

    const result = await extractMetadataFilter({
      query: '查询评分大于 3 的材料',
      datasetIds: ['dataset_1'],
      model: llmModel,
      teamId: 'team_1'
    });

    // 数组与布尔不是合法数字，整行丢弃；同一份结果里的合法行仍然保留。
    expect(result?.value?.conditions).toEqual([
      { tag: '评分', tagType: 'number', op: '$gte', value: 12 },
      { tag: '评分', tagType: 'number', op: '$lt', value: 3 }
    ]);
    expect(JSON.parse(result?.filter ?? '{}')).toEqual({
      tags: {
        $and: [{ 评分: { $gte: 12 } }, { 评分: { $lt: 3 } }]
      }
    });
  });

  it('degrades to no filtering when a single dataset exceeds the tag catalog limit', async () => {
    // 单库标签数超过上限即判定目录超预算：不截断后继续抽取，直接降级为无过滤。
    listByDatasetMock.mockResolvedValue(
      Array.from({ length: 101 }, (_, index) => tagRecord({ tag: '标签' + index }))
    );

    const result = await extractMetadataFilter({
      query: '查询材料',
      datasetIds: ['dataset_1'],
      model: llmModel,
      teamId: 'team_1'
    });

    expect(result).toBeUndefined();
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });

  it('degrades to no filtering when the bounded read reports the raw row count exceeded the limit', async () => {
    // 仓储在解析之前按原始行数给出超限信号：脏行占用读取额度时不能被当成完整目录。
    listForCatalogMock.mockResolvedValue({
      rows: Array.from({ length: 100 }, (_, index) => tagRecord({ tag: '标签' + index })),
      exceeded: true
    });

    const result = await extractMetadataFilter({
      query: '查询材料',
      datasetIds: ['dataset_1'],
      model: llmModel,
      teamId: 'team_1'
    });

    // 目录不完整时不调用模型，也不靠继续读取补足。
    expect(result).toBeUndefined();
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });

  it('degrades to no filtering when the whole tag catalog exceeds the model context budget', async () => {
    const smallContextModel: LLMModelDataType = {
      ...llmModel,
      config: { ...llmModel.config, maxContext: 1000 }
    };
    // 预算 = maxContext / 20 = 50；两个库各 30 个不同标签共 60 个，超出即降级。
    listByDatasetMock.mockImplementation(async ({ datasetId }: { datasetId: string }) =>
      Array.from({ length: 30 }, (_, index) =>
        tagRecord({ tag: datasetId + '-标签' + index, datasetId })
      )
    );

    const result = await extractMetadataFilter({
      query: '查询材料',
      datasetIds: ['dataset_1', 'dataset_2'],
      model: smallContextModel,
      teamId: 'team_1'
    });

    expect(result).toBeUndefined();
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });

  it('limits concurrent tag catalog reads and stops dispatching after cancellation', async () => {
    let active = 0;
    let maxActive = 0;
    listByDatasetMock.mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return [];
    });

    await extractMetadataFilter({
      query: '查询材料',
      datasetIds: Array.from({ length: 12 }, (_, index) => 'dataset_' + index),
      model: llmModel,
      teamId: 'team_1'
    });

    // 并发上限 4：不会一次性把全部读取派发到 DB。
    expect(maxActive).toBeLessThanOrEqual(4);
    expect(maxActive).toBeGreaterThan(1);
    expect(listByDatasetMock).toHaveBeenCalledTimes(12);

    // 取消后不再派发新的批次。
    const controller = new AbortController();
    listByDatasetMock.mockClear();
    listByDatasetMock.mockImplementation(async () => {
      controller.abort();
      return [];
    });

    const cancelled = await extractMetadataFilter({
      query: '查询材料',
      datasetIds: Array.from({ length: 12 }, (_, index) => 'dataset_' + index),
      model: llmModel,
      teamId: 'team_1',
      signal: controller.signal
    });

    expect(cancelled).toBeUndefined();
    expect(listByDatasetMock).toHaveBeenCalledTimes(4);
  });

  it('passes the upstream call details through so the total tokens stay exact', async () => {
    listByDatasetMock.mockResolvedValue([tagRecord({ tag: '产品线', options: ['A'] })]);
    createLLMResponseMock.mockResolvedValue(
      llmResponse(JSON.stringify({ logic: 'AND', conditions: [] }), {
        usage: {
          inputTokens: 5,
          outputTokens: 2,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          usedUserOpenAIKey: false,
          // 上游明确给出总 token：调用明细必须原样透传给归集器。
          calls: [{ inputTokens: 5, outputTokens: 2, totalTokens: 12 }]
        }
      })
    );

    const result = await extractMetadataFilter({
      query: '查询产品线 A',
      datasetIds: ['dataset_1'],
      model: llmModel,
      teamId: 'team_1'
    });

    expect(result?.usage.calls).toEqual([{ inputTokens: 5, outputTokens: 2, totalTokens: 12 }]);
  });

  it('reads the tag catalog with a row limit and stops the batch loop once a dataset exceeds it', async () => {
    listByDatasetMock.mockImplementation(async ({ datasetId }: { datasetId: string }) =>
      datasetId === 'dataset_1'
        ? Array.from({ length: 101 }, (_, index) => tagRecord({ tag: '标签' + index }))
        : []
    );

    const result = await extractMetadataFilter({
      query: '查询材料',
      datasetIds: Array.from({ length: 12 }, (_, index) => 'dataset_' + index),
      model: llmModel,
      teamId: 'team_1'
    });

    expect(result).toBeUndefined();
    expect(createLLMResponseMock).not.toHaveBeenCalled();
    // 单库超限后不再派发后续批次：只读完第一批（并发上限 4）。
    expect(listForCatalogMock).toHaveBeenCalledTimes(4);
    // 读取量在仓储端即被限制：仓储多读一条按原始行数判定超限。
    expect(listForCatalogMock).toHaveBeenCalledWith({
      teamId: 'team_1',
      datasetId: 'dataset_1',
      limit: 100,
      maxOptions: 50
    });
  });

  it('falls back to the full catalog read when the bounded read is unavailable', async () => {
    // 受限读取是可选能力：仓储未实现时安全降级为全量读取，超限判定仍然生效。
    repoOptions.hasBoundedCatalogRead = false;
    listByDatasetMock.mockResolvedValue([
      tagRecord({ tag: '产品线', options: ['A'] }),
      ...Array.from({ length: 100 }, (_, index) => tagRecord({ tag: '标签' + index }))
    ]);
    createLLMResponseMock.mockResolvedValue(
      llmResponse(JSON.stringify({ logic: 'AND', conditions: [] }))
    );

    const result = await extractMetadataFilter({
      query: '查询产品线 A',
      datasetIds: ['dataset_1'],
      model: llmModel,
      teamId: 'team_1'
    });

    expect(listForCatalogMock).not.toHaveBeenCalled();
    expect(listByDatasetMock).toHaveBeenCalledWith({ teamId: 'team_1', datasetId: 'dataset_1' });
    // 单库标签数超限：降级为无过滤，不调用模型。
    expect(result).toBeUndefined();
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });

  it('skips the model call when the serialized prompt exceeds the model context', async () => {
    listByDatasetMock.mockResolvedValue([tagRecord({ tag: '产品线', options: ['A'] })]);
    // 实际序列化后的消息体量超过 maxContext（含预留输出空间）。
    countGptMessagesTokensMock.mockResolvedValueOnce(5000);

    const result = await extractMetadataFilter({
      query: '查询产品线 A',
      datasetIds: ['dataset_1'],
      model: llmModel,
      teamId: 'team_1'
    });

    expect(result).toBeUndefined();
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });

  it('drops condition rows without a resolvable tag or operator at the model response boundary', async () => {
    listByDatasetMock.mockResolvedValue([tagRecord({ tag: '产品线', options: ['A'] })]);
    createLLMResponseMock.mockResolvedValue(
      llmResponse(
        JSON.stringify({
          logic: 'AND',
          conditions: [
            { tag: '产品线', tagType: 'string', op: '$eq', value: 'A' },
            { invalid: true },
            { tag: '产品线', op: '$eq', value: 'B' }
          ]
        })
      )
    );

    const result = await extractMetadataFilter({
      query: '查询产品线 A',
      datasetIds: ['dataset_1'],
      model: llmModel,
      teamId: 'team_1'
    });

    expect(result?.value?.conditions).toEqual([
      { tag: '产品线', tagType: 'string', op: '$eq', value: 'A' }
    ]);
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

  it('still extracts when the model output limit covers the whole context window', async () => {
    // 内置默认模型就是 maxContext=16000、maxResponse=16000：
    // 输出预留按原值扣减会把输入预算压到 0，自动过滤在调用模型前就被永久静默跳过。
    const defaultLikeModel: LLMModelDataType = {
      ...llmModel,
      config: { ...llmModel.config, maxContext: 16000, maxResponse: 16000 }
    };
    listByDatasetMock.mockResolvedValue([tagRecord({ tag: '产品线', options: ['A'] })]);
    createLLMResponseMock.mockResolvedValue(
      llmResponse(
        JSON.stringify({
          logic: 'AND',
          conditions: [{ tag: '产品线', tagType: 'string', op: '$eq', value: 'A' }]
        })
      )
    );

    const result = await extractMetadataFilter({
      query: '查询产品线 A',
      datasetIds: ['dataset_1'],
      model: defaultLikeModel,
      teamId: 'team_1'
    });

    expect(createLLMResponseMock).toHaveBeenCalledTimes(1);
    expect(result?.value?.conditions).toEqual([
      { tag: '产品线', tagType: 'string', op: '$eq', value: 'A' }
    ]);
  });

  it('degrades to no filtering when the prompt exceeds the capped input budget', async () => {
    const defaultLikeModel: LLMModelDataType = {
      ...llmModel,
      config: { ...llmModel.config, maxContext: 16000, maxResponse: 16000 }
    };
    listByDatasetMock.mockResolvedValue([tagRecord({ tag: '产品线', options: ['A'] })]);
    // 预留输出后仍可用的输入预算为 9600 token（16000 减去封顶后的输出预留与安全余量）。
    countGptMessagesTokensMock.mockResolvedValueOnce(12000);

    const result = await extractMetadataFilter({
      query: '查询产品线 A',
      datasetIds: ['dataset_1'],
      model: defaultLikeModel,
      teamId: 'team_1'
    });

    expect(result).toBeUndefined();
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });

  it('skips the catalog read and the model call when the query is empty', async () => {
    // 纯图片等无文本查询没有可抽取的语义：不读目录，也不发起模型调用。
    const result = await extractMetadataFilter({
      query: '   ',
      datasetIds: ['dataset_1'],
      model: llmModel,
      teamId: 'team_1'
    });

    expect(result).toBeUndefined();
    expect(listForCatalogMock).not.toHaveBeenCalled();
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });
});
