import { setTestProLicense } from '../../utils/instanceConfig';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  getDatasetImageIndexCapability,
  getDatasetImageTrainingMode
} from '@fastgpt/service/core/dataset/utils';
import {
  matchDatasetDataMarkdownImages,
  matchDatasetDataMarkdownImageUrls,
  uniqueDatasetDataMarkdownImageUrls
} from '@fastgpt/service/core/dataset/data/utils';
import {
  createOrGetCollectionTags,
  ensureDatasetTagMigrationCarrier,
  getTrainingModeByCollection,
  validateAndNormalizeTagValue,
  validateDatasetTagValue
} from '@fastgpt/service/core/dataset/collection/utils';
import {
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionTagTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type {
  EmbeddingModelDataType,
  LLMModelDataType
} from '@fastgpt/global/core/ai/model/schema';
import type { DatasetCollectionTagV2Repository } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo.type';
import { DbTransactionConflictError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';

const mockFindTagByNames = vi.hoisted(() =>
  vi.fn<DatasetCollectionTagV2Repository['findByNames']>()
);
const mockFindTagMigrationCarrier = vi.hoisted(() =>
  vi.fn<DatasetCollectionTagV2Repository['findMigrationCarrier']>()
);
const mockCreateTag = vi.hoisted(() => vi.fn<DatasetCollectionTagV2Repository['create']>());
const mockAddTagOptions = vi.hoisted(() => vi.fn<DatasetCollectionTagV2Repository['addOptions']>());
const mockListLegacyDatasetTagNames = vi.hoisted(() => vi.fn<() => Promise<string[]>>());

vi.mock('@fastgpt/service/core/dataset/tag/service', () => ({
  datasetCollectionTagService: {
    listLegacyTagNames: mockListLegacyDatasetTagNames
  }
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const { createDatasetCollectionTagV2ContainerMock } =
    await import('@test/utils/datasetCollectionTagV2Fixture');
  return createDatasetCollectionTagV2ContainerMock(
    await importOriginal<typeof import('@fastgpt/dal/db/container')>(),
    {
      findByNames: mockFindTagByNames,
      findMigrationCarrier: mockFindTagMigrationCarrier,
      create: mockCreateTag,
      addOptions: mockAddTagOptions
    }
  );
});

describe('matchDatasetDataMarkdownImageUrls', () => {
  it('应提取统一的 markdown 图片节点结构', async () => {
    const result = matchDatasetDataMarkdownImages(
      '文字 ![猫]( dataset/team/cat.png ) 和 ![dog](https://example.com/dog.png)'
    );

    expect(result).toEqual([
      {
        raw: '![猫]( dataset/team/cat.png )',
        alt: '猫',
        url: 'dataset/team/cat.png',
        index: expect.any(Number)
      },
      {
        raw: '![dog](https://example.com/dog.png)',
        alt: 'dog',
        url: 'https://example.com/dog.png',
        index: expect.any(Number)
      }
    ]);
  });

  it('应提取 markdown 图片 URL 并忽略普通链接', async () => {
    const result = matchDatasetDataMarkdownImageUrls(
      '![a](dataset/team/a.png) [普通链接](https://example.com) ![b](https://img.test/b.jpg)'
    );

    expect(result).toEqual(['dataset/team/a.png', 'https://img.test/b.jpg']);
  });

  it('应从多个文本字段按首次出现顺序去重图片 URL', async () => {
    const result = uniqueDatasetDataMarkdownImageUrls([
      'new ![a](dataset/team/a.png) ![a again](dataset/team/a.png)',
      undefined,
      'old ![b](https://example.com/b.jpg)'
    ]);

    expect(result).toEqual(['dataset/team/a.png', 'https://example.com/b.jpg']);
  });

  it('应保留 URL 中未转义的括号，而不是在第一个 ) 处截断', () => {
    const result = matchDatasetDataMarkdownImages(
      '见图 ![img](https://cdn.example.com/img(1).png) 结束'
    );

    expect(result).toEqual([
      {
        raw: '![img](https://cdn.example.com/img(1).png)',
        alt: 'img',
        url: 'https://cdn.example.com/img(1).png',
        index: 3
      }
    ]);
  });

  it('应保留 URL 中转义的右括号', () => {
    const result = matchDatasetDataMarkdownImages(
      String.raw`![img](https://cdn.example.com/a\).png)`
    );

    expect(result).toEqual([
      {
        raw: String.raw`![img](https://cdn.example.com/a\).png)`,
        alt: 'img',
        url: 'https://cdn.example.com/a).png',
        index: 0
      }
    ]);
  });

  it('应保留标题和尖括号目的地址，且 URL 使用反转义后的值', () => {
    const result = matchDatasetDataMarkdownImages(
      String.raw`![img](<https://cdn.example.com/a\>.png> "caption")`
    );

    expect(result).toEqual([
      {
        raw: String.raw`![img](<https://cdn.example.com/a\>.png> "caption")`,
        alt: 'img',
        url: 'https://cdn.example.com/a>.png',
        index: 0
      }
    ]);
  });

  it('应过滤空 URL 并对图片 URL 进行 trim 处理', () => {
    const result = matchDatasetDataMarkdownImages('![empty]() ![space](  dataset/team/cat.png  )');

    expect(result).toEqual([
      {
        raw: '![space](  dataset/team/cat.png  )',
        alt: 'space',
        url: 'dataset/team/cat.png',
        index: 11
      }
    ]);
  });
});

describe('getDatasetImageTrainingMode', () => {
  it('有 VLM 且是图片数据时应走 imageParse', async () => {
    expect(
      getDatasetImageTrainingMode({
        supportVlm: true,
        supportImageIndex: true,
        imageId: 'dataset/team/image.png',
        hasMarkdownImages: false
      })
    ).toBe(TrainingModeEnum.imageParse);
  });

  it('有图片索引能力且正文有 markdown 图片时应走 image', async () => {
    expect(
      getDatasetImageTrainingMode({
        supportVlm: false,
        supportImageIndex: true,
        hasMarkdownImages: true
      })
    ).toBe(TrainingModeEnum.image);
  });

  it('没有图片索引能力时应回退 chunk', async () => {
    expect(
      getDatasetImageTrainingMode({
        supportVlm: false,
        supportImageIndex: false,
        hasMarkdownImages: true
      })
    ).toBe(TrainingModeEnum.index);
  });
});

describe('getTrainingModeByCollection', () => {
  beforeEach(() => {
    setTestProLicense(true);
  });

  it('图片自动索引有 VLM 或原生 embedding 图片索引能力时进入 image 队列', async () => {
    expect(
      getTrainingModeByCollection({
        trainingType: DatasetCollectionDataProcessModeEnum.chunk,
        imageIndex: true,
        supportImageIndex: true
      })
    ).toBe(TrainingModeEnum.image);

    expect(
      getTrainingModeByCollection({
        trainingType: DatasetCollectionDataProcessModeEnum.chunk,
        imageIndex: true,
        supportImageIndex: false
      })
    ).toBe(TrainingModeEnum.index);
  });

  it('模板 FAQ 在开启 autoIndexes 时进入 auto 队列', () => {
    expect(
      getTrainingModeByCollection({
        trainingType: DatasetCollectionDataProcessModeEnum.template,
        autoIndexes: true
      })
    ).toBe(TrainingModeEnum.auto);

    expect(
      getTrainingModeByCollection({
        trainingType: DatasetCollectionDataProcessModeEnum.template,
        autoIndexes: false
      })
    ).toBe(TrainingModeEnum.index);
  });
});

describe('getDatasetImageIndexCapability', () => {
  const visionEmbeddingModel: EmbeddingModelDataType = {
    modelId: '507f1f77bcf86cd799439011',
    provider: 'test',
    model: 'vision-embedding-model',
    name: 'vision-embedding-model',
    type: ModelTypeEnum.embedding,
    scope: ModelScopeEnum.system,
    isActive: true,
    config: {
      defaultToken: 512,
      maxToken: 8192,
      weight: 0,
      vision: true
    }
  };
  const datasetVlmModel: LLMModelDataType = {
    modelId: '507f1f77bcf86cd799439012',
    provider: 'test',
    model: 'dataset-vlm-model',
    name: 'dataset-vlm-model',
    type: ModelTypeEnum.llm,
    scope: ModelScopeEnum.system,
    isActive: true,
    config: {
      maxContext: 32000,
      maxResponse: 4000,
      quoteMaxToken: 16000,
      vision: true
    }
  };

  it('未配置 VLM 时不应自动回退到默认 VLM', async () => {
    const result = getDatasetImageIndexCapability({
      vectorModel: visionEmbeddingModel
    });

    expect(result.supportVlm).toBe(false);
    expect(result.supportImageEmbedding).toBe(true);
    expect(result.supportImageIndex).toBe(true);
    expect(result.availableVlmModel).toBeUndefined();
  });

  it('配置 VLM 时应同时返回 VLM 和多模态索引能力', async () => {
    const result = getDatasetImageIndexCapability({
      vectorModel: visionEmbeddingModel,
      vlmModel: datasetVlmModel
    });

    expect(result.supportVlm).toBe(true);
    expect(result.supportImageEmbedding).toBe(true);
    expect(result.supportImageIndex).toBe(true);
    expect(result.availableVlmModel?.model).toBe('dataset-vlm-model');
  });
});

describe('validateDatasetTagValue', () => {
  it.each([
    ['string', 'value', 'value', undefined],
    ['array', ['a'], ['a'], undefined],
    ['number', '1.25', 1.25, undefined],
    ['datetime', '1704067200000', 1704067200000, undefined],
    ['string', 1, 1, DatasetErrEnum.tagValueInvalid],
    ['array', ['a'.repeat(257)], ['a'.repeat(257)], DatasetErrEnum.arrayTagValueInvalid],
    ['number', 'abc', 'abc', DatasetErrEnum.tagValueInvalid],
    ['datetime', Number.MAX_VALUE, Number.MAX_VALUE, DatasetErrEnum.tagValueDatetimeInvalid],
    [UNKNOWN_ENUM_VALUE, 123, 123, DatasetErrEnum.tagValueInvalid],
    [UNKNOWN_ENUM_VALUE, '456', '456', DatasetErrEnum.tagValueInvalid],
    [UNKNOWN_ENUM_VALUE, 'abc', 'abc', DatasetErrEnum.tagValueInvalid],
    [UNKNOWN_ENUM_VALUE, ['a'], ['a'], DatasetErrEnum.tagValueInvalid]
  ])('validates and normalizes %s values', (tagType, value, normalized, error) => {
    expect(validateAndNormalizeTagValue({ tagType: tagType as any, value: value as any })).toEqual({
      value: normalized,
      ...(error ? { error } : {})
    });
    expect(validateDatasetTagValue({ tagType: tagType as any, value: value as any })).toBe(error);
  });
});

describe('createOrGetCollectionTags', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindTagByNames.mockResolvedValue([]);
    mockFindTagMigrationCarrier.mockResolvedValue(null);
    mockListLegacyDatasetTagNames.mockResolvedValue([]);
    mockAddTagOptions.mockResolvedValue(true);
  });

  it('returns without database work when tags are absent or empty', async () => {
    await expect(
      createOrGetCollectionTags({ tags: undefined, datasetId: 'ds-1', teamId: 'team-1' })
    ).resolves.toBeUndefined();
    await expect(
      createOrGetCollectionTags({ tags: [], datasetId: 'ds-1', teamId: 'team-1' })
    ).resolves.toEqual([]);
    expect(mockFindTagByNames).not.toHaveBeenCalled();
  });

  it('creates the migration carrier on demand for legacy string names', async () => {
    mockListLegacyDatasetTagNames.mockResolvedValue(['preset-option']);
    mockCreateTag.mockResolvedValue({
      _id: 'default-tag-id',
      teamId: 'team-1',
      datasetId: 'ds-1',
      tag: 'default_tag',
      tagType: DatasetCollectionTagTypeEnum.array,
      options: ['preset-option'],
      fromMigration: true
    });

    const result = await createOrGetCollectionTags({
      tags: ['safety'],
      datasetId: 'ds-1',
      teamId: 'team-1'
    });

    expect(result).toEqual([{ tagId: 'default-tag-id', value: ['safety'] }]);
    expect(mockCreateTag).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: 'team-1',
        datasetId: 'ds-1',
        tag: 'default_tag',
        tagType: DatasetCollectionTagTypeEnum.array,
        options: ['preset-option'],
        fromMigration: true
      })
    );
    expect(mockAddTagOptions).toHaveBeenCalledWith({
      id: 'default-tag-id',
      teamId: 'team-1',
      datasetId: 'ds-1',
      options: ['safety'],
      tx: undefined
    });
  });

  it('handles mixed legacy and typed inputs with normalization and deduplication', async () => {
    mockFindTagByNames.mockResolvedValue([
      {
        _id: 'tag-id',
        teamId: 'team-1',
        datasetId: 'ds-1',
        tag: 'score',
        tagType: DatasetCollectionTagTypeEnum.number,
        fromMigration: false
      }
    ]);
    mockFindTagMigrationCarrier.mockResolvedValue({
      _id: 'default-tag-id',
      teamId: 'team-1',
      datasetId: 'ds-1',
      tag: 'default_tag',
      tagType: DatasetCollectionTagTypeEnum.array,
      fromMigration: true
    });

    const result = await createOrGetCollectionTags({
      tags: [' legacy ', 'legacy', { tag: ' score ', value: '2' }],
      datasetId: 'ds-1',
      teamId: 'team-1'
    });

    expect(result).toEqual([
      { tagId: 'default-tag-id', value: ['legacy'] },
      { tagId: 'tag-id', value: 2 }
    ]);
    expect(mockAddTagOptions).toHaveBeenCalledWith({
      id: 'default-tag-id',
      teamId: 'team-1',
      datasetId: 'ds-1',
      options: ['legacy'],
      tx: undefined
    });
  });

  it('handles an object input named default_tag as a normal typed tag', async () => {
    mockFindTagByNames.mockResolvedValue([
      {
        _id: 'ordinary-default-tag-id',
        teamId: 'team-1',
        datasetId: 'ds-1',
        tag: 'default_tag',
        tagType: DatasetCollectionTagTypeEnum.string,
        fromMigration: false
      }
    ]);

    await expect(
      createOrGetCollectionTags({
        tags: [{ tag: 'default_tag', value: 'ordinary value' }],
        datasetId: 'ds-1',
        teamId: 'team-1'
      })
    ).resolves.toEqual([{ tagId: 'ordinary-default-tag-id', value: 'ordinary value' }]);
    expect(mockFindTagMigrationCarrier).not.toHaveBeenCalled();
    expect(mockCreateTag).not.toHaveBeenCalled();
  });

  it('rejects missing tags and conflicting duplicate values', async () => {
    mockFindTagByNames.mockResolvedValue([]);
    await expect(
      createOrGetCollectionTags({
        tags: [{ tag: 'missing', value: 'A' }],
        datasetId: 'ds-1',
        teamId: 'team-1'
      })
    ).rejects.toBe(DatasetErrEnum.tagNotExist);

    mockFindTagByNames.mockResolvedValue([
      {
        _id: 'tag-id',
        teamId: 'team-1',
        datasetId: 'ds-1',
        tag: 'tag',
        tagType: DatasetCollectionTagTypeEnum.string,
        fromMigration: false
      }
    ]);
    await expect(
      createOrGetCollectionTags({
        tags: [
          { tag: 'tag', value: 'A' },
          { tag: 'tag', value: 'B' }
        ],
        datasetId: 'ds-1',
        teamId: 'team-1'
      })
    ).rejects.toBe(DatasetErrEnum.tagValueInvalid);

    mockFindTagByNames.mockResolvedValue([
      {
        _id: 'unknown-tag-id',
        teamId: 'team-1',
        datasetId: 'ds-1',
        tag: 'futureTag',
        tagType: UNKNOWN_ENUM_VALUE,
        fromMigration: false
      }
    ]);
    await expect(
      createOrGetCollectionTags({
        tags: [{ tag: 'futureTag', value: 123 }],
        datasetId: 'ds-1',
        teamId: 'team-1'
      })
    ).rejects.toBe(DatasetErrEnum.tagValueInvalid);

    // 迁移承载标签为未知类型或非 array 时必须 fail-closed 且不得调用 addOptions
    for (const invalidCarrierType of [UNKNOWN_ENUM_VALUE, DatasetCollectionTagTypeEnum.string]) {
      mockAddTagOptions.mockClear();
      mockFindTagMigrationCarrier.mockResolvedValue({
        _id: 'bad-carrier-id',
        teamId: 'team-1',
        datasetId: 'ds-1',
        tag: 'default_tag',
        tagType: invalidCarrierType,
        fromMigration: true
      });
      await expect(
        createOrGetCollectionTags({
          tags: ['legacy-tag'],
          datasetId: 'ds-1',
          teamId: 'team-1'
        })
      ).rejects.toBe(DatasetErrEnum.tagValueInvalid);
      expect(mockAddTagOptions).not.toHaveBeenCalled();
    }

    // 并发唯一索引冲突后重读到未知 tagType 承载记录（非事务与事务分支均应拒绝且不调用 addOptions）
    mockAddTagOptions.mockClear();
    mockFindTagMigrationCarrier.mockResolvedValueOnce(null).mockResolvedValueOnce({
      _id: 'raced-bad-carrier-id',
      teamId: 'team-1',
      datasetId: 'ds-1',
      tag: 'default_tag',
      tagType: UNKNOWN_ENUM_VALUE,
      fromMigration: true
    });
    mockCreateTag.mockRejectedValueOnce(new DbUniqueConflictError({ message: 'E11000' }));
    await expect(
      createOrGetCollectionTags({
        tags: ['legacy-tag'],
        datasetId: 'ds-1',
        teamId: 'team-1'
      })
    ).rejects.toBe(DatasetErrEnum.tagValueInvalid);
    expect(mockAddTagOptions).not.toHaveBeenCalled();

    // 事务内并发唯一冲突：二次回查不得复用已中止 tx；合法 array 承载记录抛 DbTransactionConflictError，
    // 未知类型直接拒绝，未查到承载记录（撞上普通同名 default_tag）时保留原始 DbUniqueConflictError
    const fakeTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    }).session;

    mockFindTagMigrationCarrier.mockClear();
    mockFindTagMigrationCarrier.mockResolvedValueOnce(null).mockResolvedValueOnce({
      _id: 'raced-valid-carrier-id',
      teamId: 'team-1',
      datasetId: 'ds-1',
      tag: 'default_tag',
      tagType: DatasetCollectionTagTypeEnum.array,
      fromMigration: true
    });
    mockCreateTag.mockRejectedValueOnce(new DbUniqueConflictError({ message: 'E11000' }));
    await expect(
      ensureDatasetTagMigrationCarrier({
        datasetId: 'ds-1',
        teamId: 'team-1',
        tx: fakeTx
      })
    ).rejects.toBeInstanceOf(DbTransactionConflictError);
    expect(mockFindTagMigrationCarrier.mock.calls.map(([input]) => input.tx)).toEqual([
      fakeTx,
      undefined
    ]);

    mockFindTagMigrationCarrier.mockClear();
    mockFindTagMigrationCarrier.mockResolvedValueOnce(null).mockResolvedValueOnce({
      _id: 'raced-invalid-tx-carrier-id',
      teamId: 'team-1',
      datasetId: 'ds-1',
      tag: 'default_tag',
      tagType: UNKNOWN_ENUM_VALUE,
      fromMigration: true
    });
    mockCreateTag.mockRejectedValueOnce(new DbUniqueConflictError({ message: 'E11000' }));
    await expect(
      ensureDatasetTagMigrationCarrier({
        datasetId: 'ds-1',
        teamId: 'team-1',
        tx: fakeTx
      })
    ).rejects.toBe(DatasetErrEnum.tagValueInvalid);
    expect(mockFindTagMigrationCarrier.mock.calls.map(([input]) => input.tx)).toEqual([
      fakeTx,
      undefined
    ]);

    const nameConflict = new DbUniqueConflictError({ message: 'E11000 ordinary default_tag' });
    mockFindTagMigrationCarrier.mockClear();
    mockFindTagMigrationCarrier.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    mockCreateTag.mockRejectedValueOnce(nameConflict);
    await expect(
      ensureDatasetTagMigrationCarrier({
        datasetId: 'ds-1',
        teamId: 'team-1',
        tx: fakeTx
      })
    ).rejects.toBe(nameConflict);
    expect(mockFindTagMigrationCarrier.mock.calls.map(([input]) => input.tx)).toEqual([
      fakeTx,
      undefined
    ]);
  });
});
