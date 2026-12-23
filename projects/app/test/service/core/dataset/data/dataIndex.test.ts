import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
// 消费点已接管实例配置（94ae033d7）：DATASET_SYNONYM_ENABLED / MULTIPLE_DATA_TO_BASE64 等
// 改为快照叶子 ?? serviceEnv。预置"域存在、叶子缺省"种子快照以走 serviceEnv 兜底分支。
(global as any).systemInstanceConfig = {
  site: {},
  auth: {},
  security: {},
  feature: {},
  commercial: {},
  resource: {},
  performance: {
    workflow: {},
    parse: {},
    dataset: {},
    chat: {},
    streamResume: {},
    tracking: {},
    task: {},
    channel: {}
  },
  storage: {},
  vector: {},
  providers: {
    documentParse: { customPdf: {}, sangfor: {} },
    dataSource: {},
    externalProviderWorkflowVariables: []
  },
  subservice: {
    plugin: {},
    codeSandbox: {},
    aiProxy: {},
    mcp: {},
    agentSandbox: { provider: '', common: {}, sealosdevbox: {}, opensandbox: {}, proxy: {} }
  }
};

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { Types } from '@fastgpt/service/common/mongo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import {
  findDatasetDataDocById,
  insertDatasetDataDoc,
  updateOneDatasetDataDoc
} from '@test/utils/datasetDataFixture';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { datasetSynonymService } from '@fastgpt/service/core/dataset/synonym/service';
import { DatasetSynonymSchemaVersion } from '@fastgpt/global/core/dataset/synonym';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { authDatasetData } from '@fastgpt/service/support/permission/dataset/auth';
import type {
  DatasetDataIndexItemType,
  DatasetDataItemType
} from '@fastgpt/global/core/dataset/type';
import { getRootUser } from '@test/datas/users';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { mockGetVectors, createMockVectorsResponse } from '@test/mocks/core/ai/embedding';
import { mockVectorDelete, mockVectorInsert, resetVectorMocks } from '@test/mocks/common/vector';
import { serviceEnv } from '@fastgpt/service/env';
import { countPromptTokensInWorker } from '@fastgpt/service/worker/countGptMessagesTokens/count';
import { minChunkSize } from '@fastgpt/global/core/dataset/training/utils';
import {
  createDatasetDataIndex,
  DatasetDataIndexOperation,
  deleteDatasetDataIndex,
  updateDatasetDataIndex
} from '@/service/core/dataset/data/dataIndex';

const { mockCountPromptTokens } = vi.hoisted(() => ({
  mockCountPromptTokens: vi.fn()
}));

const { mockGetDatasetBase64Image } = vi.hoisted(() => ({
  mockGetDatasetBase64Image: vi.fn(async (imageUrl: string) => `data:image/png;base64,${imageUrl}`)
}));

vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: vi.fn(() => ({
    getDatasetBase64Image: mockGetDatasetBase64Image
  }))
}));

vi.mock('@fastgpt/service/common/string/tiktoken', () => ({
  countPromptTokens: mockCountPromptTokens
}));

vi.mock('@fastgpt/service/common/string/tiktoken/index', () => ({
  countPromptTokens: mockCountPromptTokens
}));

const embeddingModel = {
  modelId: '68ad85a7463006c963799a05',
  model: 'text-embedding-3-small',
  name: 'text-embedding-3-small',
  provider: 'openai',
  scope: 'system' as const,
  isActive: true,
  type: 'embedding',
  config: {
    defaultToken: 512,
    maxToken: 128,
    weight: 100
  }
} as any;
const originalMultipleDataToBase64 = getTestInstanceConfig().feature.multipleDataToBase64;
const originalDatasetSynonymEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;
const tokenHeavyText = Array.from({ length: 30 }, (_, index) => `𠮷${index}`).join('');
const largeTokenHeavyText = Array.from(
  { length: 320 },
  (_, index) => `第${index}段𠮷内容${index}`
).join('');

const expectIndexesWithinTokenLimit = (
  indexes: Pick<DatasetDataIndexItemType, 'text'>[],
  maxToken: number
) => {
  expect(indexes.every((index) => countPromptTokensInWorker(index.text) <= maxToken)).toBe(true);
};
const mergeChunksByOverlap = (chunks: string[]) =>
  chunks.reduce((mergedText, chunk) => {
    const maxOverlapLength = Math.min(mergedText.length, chunk.length);
    let overlapLength = maxOverlapLength;

    while (overlapLength > 0 && !mergedText.endsWith(chunk.slice(0, overlapLength))) {
      overlapLength--;
    }

    return `${mergedText}${chunk.slice(overlapLength)}`;
  }, '');

const createDatasetContext = async () => {
  const root = await getRootUser();
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      name: 'test dataset',
      teamId: String(root.teamId),
      tmbId: String(root.tmbId),
      type: DatasetTypeEnum.dataset,
      vectorModel: 'text-embedding-3-small',
      agentModel: 'gpt-4o-mini'
    }
  });
  const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [
      {
        name: 'test collection',
        nameSortKey: buildDatasetCollectionNameSortKey('test collection'),
        type: DatasetCollectionTypeEnum.file,
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        datasetId: String(dataset._id)
      }
    ]
  });

  return { root, dataset, collection };
};

const createData = async (
  indexes: DatasetDataIndexItemType[] = [
    {
      type: DatasetDataIndexTypeEnum.custom,
      text: 'old custom',
      dataId: 'custom_old'
    }
  ]
) => {
  const { root, dataset, collection } = await createDatasetContext();
  const data = await insertDatasetDataDoc({
    teamId: root.teamId,
    tmbId: root.tmbId,
    datasetId: dataset._id,
    collectionId: collection._id,
    q: 'question',
    a: 'answer',
    indexes
  });

  return {
    root,
    dataset,
    collection,
    data,
    dataItem: {
      id: String(data._id),
      teamId: String(root.teamId),
      tmbId: String(root.tmbId),
      datasetId: String(dataset._id),
      collectionId: String(collection._id),
      q: data.q,
      a: data.a,
      sourceName: collection.name,
      isOwner: true,
      chunkIndex: data.chunkIndex,
      updateTime: data.updateTime,
      indexes: data.indexes.map((index) => ({
        type: index.type,
        text: index.text,
        dataId: index.dataId
      }))
    } as DatasetDataItemType
  };
};

describe('DatasetDataIndexOperation', () => {
  beforeEach(() => {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
    getTestInstanceConfig().feature.multipleDataToBase64 = true;
    resetVectorMocks();
    mockGetVectors.mockClear();
    mockGetDatasetBase64Image.mockClear();
    mockCountPromptTokens.mockReset();
    mockCountPromptTokens.mockImplementation(async (text: string) =>
      countPromptTokensInWorker(text)
    );
    mockGetVectors.mockImplementation(async ({ inputs }) =>
      createMockVectorsResponse(inputs.map((input) => input.input))
    );
    mockVectorInsert.mockImplementation(async ({ vectors }) => ({
      insertIds: vectors.map((_, i) => 'id_' + (i + 1))
    }));
    mockVectorDelete.mockResolvedValue(undefined);
  });

  afterEach(() => {
    getTestInstanceConfig().feature.multipleDataToBase64 = originalMultipleDataToBase64;
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: originalDatasetSynonymEnabled });
  });

  it.each(['commitUnknown', 'aborted'])(
    'keeps the referenced vector after a manual replacement %s',
    async (kind) => {
      const { getDbRuntime } = await import('@fastgpt/dal/db/runtime');
      const { DbTransactionOutcomeUnknownError } = await import('@fastgpt/dal/db/errors');
      const { data, dataItem } = await createData();
      const runtime = getDbRuntime('mongo');
      const inner = runtime.getTransactionRunner();
      const failure =
        kind === 'commitUnknown'
          ? new DbTransactionOutcomeUnknownError()
          : new Error('intentional rollback');
      const intercept = vi
        .spyOn(runtime, 'getTransactionRunner')
        .mockReturnValueOnce(async (args) => {
          if (kind === 'commitUnknown') {
            await inner(args);
            throw failure;
          }
          return inner({
            ...args,
            execute: async (handle) => {
              await args.execute(handle);
              throw failure;
            }
          });
        });
      try {
        await expect(
          updateDatasetDataIndex({
            data: dataItem,
            indexDataId: 'custom_old',
            type: DatasetDataIndexTypeEnum.custom,
            text: 'updated',
            model: embeddingModel
          })
        ).rejects.toBe(failure);
        const row = await findDatasetDataDocById(data._id);
        const pointsTo = row?.indexes[0]?.dataId;
        expect(pointsTo).toBe(kind === 'commitUnknown' ? 'id_1' : 'custom_old');
        // 未知提交与明确回滚均不在 catch 内删除；未完成的写入由超时登记核对。
        expect(mockVectorDelete).not.toHaveBeenCalled();
      } finally {
        intercept.mockRestore();
      }
    }
  );

  it('does not compensate a committed replacement when old vector cleanup fails', async () => {
    const { data, dataItem } = await createData();
    const cleanup = mockVectorDelete.mockRejectedValueOnce(new Error('cleanup unavailable'));
    try {
      await updateDatasetDataIndex({
        data: dataItem,
        indexDataId: 'custom_old',
        type: DatasetDataIndexTypeEnum.custom,
        text: 'updated',
        model: embeddingModel
      });
      expect((await findDatasetDataDocById(data._id))?.indexes[0]?.dataId).toBe('id_1');
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ idList: ['custom_old'] })
      );
    } finally {
      cleanup.mockResolvedValue(undefined);
    }
  });

  describe('getSystemIndexes', () => {
    it('should collect image embedding sources by image index switch and model capability', () => {
      const textModelOperation = new DatasetDataIndexOperation(embeddingModel);
      const visionOperation = new DatasetDataIndexOperation({
        ...embeddingModel,
        config: { ...embeddingModel.config, vision: true }
      });

      expect(
        textModelOperation.getImageEmbeddingSources({
          q: '![one](dataset/team/one.png)',
          imageId: 'dataset/team/main.png',
          imageIndex: true
        })
      ).toEqual([]);

      expect(
        visionOperation.getImageEmbeddingSources({
          q: '![one](dataset/team/one.png) ![invalid](relative/image.png)',
          a: '![two](https://example.com/two.png) ![repeat](dataset/team/one.png)',
          imageId: 'dataset/team/main.png',
          imageIndex: true
        })
      ).toEqual(['dataset/team/main.png', 'dataset/team/one.png', 'https://example.com/two.png']);

      expect(
        visionOperation.getImageEmbeddingSources({
          q: '![one](dataset/team/one.png)',
          imageId: 'dataset/team/main.png',
          imageIndex: false
        })
      ).toEqual(['dataset/team/main.png']);
    });

    it('should create prefixed default indexes from question and answer', async () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);

      const result = await operation.getSystemIndexes({
        q: 'question text',
        a: 'answer text',
        indexSize: 50,
        maxIndexSize: 200,
        indexPrefix: 'collection title'
      });

      expect(result).toEqual([
        {
          type: DatasetDataIndexTypeEnum.default,
          text: 'collection title\nquestion text'
        },
        {
          type: DatasetDataIndexTypeEnum.default,
          text: 'collection title\nanswer text'
        }
      ]);
    });

    it('should clamp default index size to minimum chunk size when text is below embedding limit', async () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);

      const result = await operation.getSystemIndexes({
        q: tokenHeavyText,
        indexSize: 12,
        maxIndexSize: 200
      });

      expect(result.length).toBeGreaterThan(1);
      expect(result.every((index) => index.type === DatasetDataIndexTypeEnum.default)).toBe(true);
      expect(result.some((index) => countPromptTokensInWorker(index.text) > 12)).toBe(true);
      expect(result.every((index) => countPromptTokensInWorker(index.text) <= minChunkSize)).toBe(
        true
      );
      expectIndexesWithinTokenLimit(result, 200);
      expect(mergeChunksByOverlap(result.map((index) => index.text))).toBe(tokenHeavyText);
    });

    it('should clamp prefixed default index content to minimum chunk size when embedding limit is larger', async () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);
      const indexPrefix = '# LongTitle';

      const result = await operation.getSystemIndexes({
        q: tokenHeavyText,
        indexSize: 12,
        maxIndexSize: 200,
        indexPrefix
      });
      const contentChunks = result.map((index) => index.text.replace(`${indexPrefix}\n`, ''));

      expect(result.length).toBeGreaterThan(1);
      expect(result.every((index) => index.text.startsWith(`${indexPrefix}\n`))).toBe(true);
      expect(contentChunks.some((chunk) => countPromptTokensInWorker(chunk) > 12)).toBe(true);
      expect(contentChunks.every((chunk) => countPromptTokensInWorker(chunk) <= minChunkSize)).toBe(
        true
      );
      expectIndexesWithinTokenLimit(result, 200);
      expect(mergeChunksByOverlap(contentChunks)).toBe(tokenHeavyText);
    });

    it('should split default text indexes when text2Chunks result still exceeds embedding limit', async () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);

      const result = await operation.getSystemIndexes({
        q: tokenHeavyText,
        indexSize: 100,
        maxIndexSize: 70
      });

      expect(result.length).toBeGreaterThan(1);
      expect(result.every((index) => index.type === DatasetDataIndexTypeEnum.default)).toBe(true);
      expectIndexesWithinTokenLimit(result, 70);
      expect(mergeChunksByOverlap(result.map((index) => index.text))).toBe(tokenHeavyText);
    });

    it('should split an overlong answer into token-safe default indexes', async () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);

      const result = await operation.getSystemIndexes({
        q: '',
        a: tokenHeavyText,
        indexSize: 100,
        maxIndexSize: 70
      });

      expect(result.length).toBeGreaterThan(1);
      expect(result.every((index) => index.type === DatasetDataIndexTypeEnum.default)).toBe(true);
      expectIndexesWithinTokenLimit(result, 70);
      expect(mergeChunksByOverlap(result.map((index) => index.text))).toBe(tokenHeavyText);
    });

    it('should split large default text indexes by indexSize when model limit is larger', async () => {
      const indexSize = 96;
      const operation = new DatasetDataIndexOperation({
        ...embeddingModel,
        maxToken: 512
      });

      const result = await operation.getSystemIndexes({
        q: largeTokenHeavyText,
        indexSize,
        maxIndexSize: 512
      });

      expect(countPromptTokensInWorker(largeTokenHeavyText)).toBeGreaterThan(indexSize * 10);
      expect(result.length).toBeGreaterThan(10);
      expect(result.every((index) => index.type === DatasetDataIndexTypeEnum.default)).toBe(true);
      expect(result.some((index) => countPromptTokensInWorker(index.text) > minChunkSize)).toBe(
        true
      );
      expect(result.every((index) => countPromptTokensInWorker(index.text) <= indexSize)).toBe(
        true
      );
      expect(mergeChunksByOverlap(result.map((index) => index.text))).toBe(largeTokenHeavyText);
    });

    it('should split prefixed default indexes by final embedding token size', async () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);
      const indexPrefix = '# LongTitle';

      const result = await operation.getSystemIndexes({
        q: tokenHeavyText,
        indexSize: 100,
        maxIndexSize: 70,
        indexPrefix
      });

      expect(result.length).toBeGreaterThan(1);
      expect(result.every((index) => index.text.startsWith(`${indexPrefix}\n`))).toBe(true);
      expectIndexesWithinTokenLimit(result, 70);
      expect(
        mergeChunksByOverlap(result.map((index) => index.text.replace(`${indexPrefix}\n`, '')))
      ).toBe(tokenHeavyText);
    });

    it('should fail fast when prefix leaves no room for index content', async () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);

      await expect(
        operation.getSystemIndexes({
          q: 'abc',
          indexSize: 50,
          maxIndexSize: 12,
          indexPrefix: '𠮷'.repeat(4)
        })
      ).rejects.toThrow('Dataset index prefix is too long for embedding token limit');
    });

    it('should fail fast when prefix leaves less than minimum index content budget', async () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);

      await expect(
        operation.getSystemIndexes({
          q: 'abc',
          indexSize: 50,
          maxIndexSize: 20,
          indexPrefix: '# LongTitle'
        })
      ).rejects.toThrow('Dataset index content token budget is smaller than minimum chunk size');
    });

    it('should not check prefix token budget when text is empty and only image index is generated', async () => {
      const operation = new DatasetDataIndexOperation({
        ...embeddingModel,
        config: { ...embeddingModel.config, vision: true }
      });

      const result = await operation.getSystemIndexes({
        q: '',
        imageId: 'dataset/team/main.png',
        indexSize: 50,
        maxIndexSize: 12,
        indexPrefix: '𠮷'.repeat(4)
      });

      expect(mockCountPromptTokens).not.toHaveBeenCalled();
      expect(result).toEqual([
        {
          type: DatasetDataIndexTypeEnum.imageEmbedding,
          text: 'dataset/team/main.png'
        }
      ]);
    });

    it('should create image embedding indexes from image id and markdown images', async () => {
      const operation = new DatasetDataIndexOperation({
        ...embeddingModel,
        config: { ...embeddingModel.config, vision: true }
      });

      const result = await operation.getSystemIndexes({
        q: 'question ![one](dataset/team/one.png)',
        a: 'answer ![two](https://example.com/two.png) ![repeat](dataset/team/one.png)',
        imageId: 'dataset/team/main.png',
        imageIndex: true,
        indexSize: 50,
        maxIndexSize: 200
      });

      expect(result).toEqual([
        {
          type: DatasetDataIndexTypeEnum.default,
          text: 'question ![one](dataset/team/one.png)'
        },
        {
          type: DatasetDataIndexTypeEnum.default,
          text: 'answer ![two](https://example.com/two.png) ![repeat](dataset/team/one.png)'
        },
        {
          type: DatasetDataIndexTypeEnum.imageEmbedding,
          text: 'dataset/team/main.png'
        },
        {
          type: DatasetDataIndexTypeEnum.imageEmbedding,
          text: 'dataset/team/one.png'
        },
        {
          type: DatasetDataIndexTypeEnum.imageEmbedding,
          text: 'https://example.com/two.png'
        }
      ]);
    });
  });

  describe('formatIndexes', () => {
    it('should normalize indexes, remove duplicate custom text and keep default indexes', async () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);

      const result = await operation.formatIndexes({
        q: 'question',
        a: '',
        indexSize: 20,
        indexes: [
          { type: DatasetDataIndexTypeEnum.custom, text: 'manual', dataId: 'manual_1' },
          { type: DatasetDataIndexTypeEnum.custom, text: 'manual', dataId: 'manual_2' },
          { type: DatasetDataIndexTypeEnum.custom, text: 'question', dataId: 'same_as_default' },
          // @ts-expect-error 验证旧索引的非字符串文本在运行时仍按原逻辑规范化。
          { type: DatasetDataIndexTypeEnum.custom, text: 123 }
        ]
      });

      expect(result).toEqual([
        {
          type: DatasetDataIndexTypeEnum.custom,
          text: 'manual',
          dataId: 'manual_1'
        },
        {
          type: DatasetDataIndexTypeEnum.custom,
          text: '123',
          dataId: undefined
        },
        {
          type: DatasetDataIndexTypeEnum.default,
          text: 'question',
          dataId: 'same_as_default'
        }
      ]);
    });

    it('should regenerate system indexes and only reuse matching image embedding ids', async () => {
      const operation = new DatasetDataIndexOperation({
        ...embeddingModel,
        config: { ...embeddingModel.config, vision: true }
      });

      const result = await operation.formatIndexes({
        q: 'question ![new](dataset/team/new.png)',
        a: '',
        imageId: 'dataset/team/main.png',
        imageIndex: true,
        indexSize: 20,
        maxIndexSize: 200,
        indexes: [
          { type: DatasetDataIndexTypeEnum.custom, text: 'manual', dataId: 'manual_1' },
          {
            type: DatasetDataIndexTypeEnum.imageEmbedding,
            text: 'dataset/team/main.png',
            dataId: 'main_old'
          },
          {
            type: DatasetDataIndexTypeEnum.imageEmbedding,
            text: 'dataset/team/old.png',
            dataId: 'old_image'
          }
        ]
      });

      expect(result).toEqual([
        {
          type: DatasetDataIndexTypeEnum.custom,
          text: 'manual',
          dataId: 'manual_1'
        },
        {
          type: DatasetDataIndexTypeEnum.default,
          text: 'question ![new](dataset/team/new.png)'
        },
        {
          type: DatasetDataIndexTypeEnum.imageEmbedding,
          text: 'dataset/team/main.png',
          dataId: 'main_old'
        },
        {
          type: DatasetDataIndexTypeEnum.imageEmbedding,
          text: 'dataset/team/new.png'
        }
      ]);
    });

    it('should keep text indexes whose text matches image embedding source', async () => {
      const operation = new DatasetDataIndexOperation({
        ...embeddingModel,
        config: { ...embeddingModel.config, vision: true }
      });
      const imageSource = 'dataset/team/main.png';

      const result = await operation.formatIndexes({
        q: '',
        a: '',
        imageId: imageSource,
        indexSize: 20,
        maxIndexSize: 200,
        indexes: [
          {
            type: DatasetDataIndexTypeEnum.custom,
            text: imageSource,
            dataId: 'custom_image_text'
          }
        ]
      });

      expect(result).toEqual([
        {
          type: DatasetDataIndexTypeEnum.custom,
          text: imageSource,
          dataId: 'custom_image_text'
        },
        {
          type: DatasetDataIndexTypeEnum.imageEmbedding,
          text: imageSource
        }
      ]);
    });

    it('should split a custom index when token count exceeds max token', async () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);

      const result = await operation.formatIndexes({
        q: '',
        a: '',
        indexSize: 8,
        maxIndexSize: 70,
        indexes: [
          {
            type: DatasetDataIndexTypeEnum.custom,
            text: tokenHeavyText
          }
        ]
      });

      expect(result.length).toBeGreaterThan(1);
      expect(result.every((index) => index.type === DatasetDataIndexTypeEnum.custom)).toBe(true);
      expectIndexesWithinTokenLimit(result, 70);
      expect(mergeChunksByOverlap(result.map((index) => index.text))).toBe(tokenHeavyText);
    });

    it('should keep short custom indexes unchanged before token split', async () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);
      const customText = '  first   second\n\n\nthird  ';

      const result = await operation.formatIndexes({
        q: '',
        a: '',
        indexSize: 50,
        maxIndexSize: 100,
        indexes: [
          {
            type: DatasetDataIndexTypeEnum.custom,
            text: customText
          }
        ]
      });

      expect(result).toEqual([
        {
          type: DatasetDataIndexTypeEnum.custom,
          text: customText
        }
      ]);
    });

    it('should force split custom indexes to embedding-safe token size after text2Chunks', async () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);

      const result = await operation.formatIndexes({
        q: '',
        a: '',
        indexSize: 100,
        maxIndexSize: 70,
        indexes: [
          {
            type: DatasetDataIndexTypeEnum.custom,
            text: tokenHeavyText
          }
        ]
      });

      expect(result.length).toBeGreaterThan(1);
      expect(result.every((index) => index.type === DatasetDataIndexTypeEnum.custom)).toBe(true);
      expectIndexesWithinTokenLimit(result, 70);
      expect(mergeChunksByOverlap(result.map((index) => index.text))).toBe(tokenHeavyText);
    });

    it('should check default index token size after prefix is applied', async () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);

      const result = await operation.formatIndexes({
        q: tokenHeavyText,
        a: '',
        indexSize: 100,
        maxIndexSize: 70,
        indexPrefix: '# LongTitle',
        indexes: []
      });

      expect(mockCountPromptTokens).toHaveBeenCalledWith('# LongTitle\n', {
        source: 'dataset_index'
      });
      expect(result.length).toBeGreaterThan(1);
      expect(result.every((index) => index.text.startsWith('# LongTitle\n'))).toBe(true);
      expectIndexesWithinTokenLimit(result, 70);
      expect(
        mergeChunksByOverlap(result.map((index) => index.text.replace('# LongTitle\n', '')))
      ).toBe(tokenHeavyText);
    });

    it('should keep image embedding indexes unsplit even when text looks too long', async () => {
      const operation = new DatasetDataIndexOperation({
        ...embeddingModel,
        config: { ...embeddingModel.config, vision: true }
      });
      const imageSource = 'dataset/team/a-very-long-image-source-name-that-is-not-text.png';

      const result = await operation.formatIndexes({
        q: '',
        a: '',
        imageId: imageSource,
        indexSize: 8,
        maxIndexSize: 12,
        indexes: []
      });

      expect(mockCountPromptTokens).not.toHaveBeenCalled();
      expect(result).toEqual([
        {
          type: DatasetDataIndexTypeEnum.imageEmbedding,
          text: imageSource
        }
      ]);
    });
  });

  describe('mergeExistingSystemIndexIds', () => {
    it('should reuse dataId for unchanged default indexes only', () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);

      const result = operation.mergeExistingSystemIndexIds({
        currentIndexes: [
          { type: DatasetDataIndexTypeEnum.default, text: 'same', dataId: 'default_old' },
          { type: DatasetDataIndexTypeEnum.custom, text: 'same custom', dataId: 'custom_old' }
        ],
        nextSystemIndexes: [
          { type: DatasetDataIndexTypeEnum.default, text: 'same' },
          { type: DatasetDataIndexTypeEnum.default, text: 'new' }
        ]
      });

      expect(result).toEqual([
        { type: DatasetDataIndexTypeEnum.default, text: 'same', dataId: 'default_old' },
        { type: DatasetDataIndexTypeEnum.default, text: 'new' }
      ]);
    });

    it('should reuse system dataId by type and text without crossing text and image indexes', () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);

      const result = operation.mergeExistingSystemIndexIds({
        currentIndexes: [
          { type: DatasetDataIndexTypeEnum.default, text: 'same-source', dataId: 'default_old' },
          {
            type: DatasetDataIndexTypeEnum.imageEmbedding,
            text: 'same-source',
            dataId: 'image_old'
          },
          { type: DatasetDataIndexTypeEnum.custom, text: 'dataset/team/new.png', dataId: 'custom' }
        ],
        nextSystemIndexes: [
          { type: DatasetDataIndexTypeEnum.imageEmbedding, text: 'same-source' },
          { type: DatasetDataIndexTypeEnum.imageEmbedding, text: 'dataset/team/new.png' }
        ]
      });

      expect(result).toEqual([
        {
          type: DatasetDataIndexTypeEnum.imageEmbedding,
          text: 'same-source',
          dataId: 'image_old'
        },
        {
          type: DatasetDataIndexTypeEnum.imageEmbedding,
          text: 'dataset/team/new.png'
        }
      ]);
    });
  });

  describe('buildPatch', () => {
    it('rebuilds the vector ID when identical text changes between image and text indexes', () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);
      const text = 'dataset/private/image.png';
      expect(
        operation
          .buildPatch({
            currentIndexes: [{ type: DatasetDataIndexTypeEnum.custom, text, dataId: 'old_id' }],
            nextIndexes: [{ type: DatasetDataIndexTypeEnum.imageEmbedding, text, dataId: 'old_id' }]
          })
          .map(({ type }) => type)
      ).toEqual(['update']);
    });

    it('should build create, update, delete and unchanged patch items', () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);

      const result = operation.buildPatch({
        currentIndexes: [
          { type: DatasetDataIndexTypeEnum.custom, text: 'keep', dataId: 'keep_id' },
          { type: DatasetDataIndexTypeEnum.custom, text: 'old text', dataId: 'update_id' },
          { type: DatasetDataIndexTypeEnum.custom, text: 'remove', dataId: 'delete_id' }
        ],
        nextIndexes: [
          { type: DatasetDataIndexTypeEnum.custom, text: 'keep', dataId: 'keep_id' },
          { type: DatasetDataIndexTypeEnum.custom, text: 'new text', dataId: 'update_id' },
          { type: DatasetDataIndexTypeEnum.custom, text: 'create' }
        ]
      });

      expect(result.map((item) => item.type)).toEqual(['delete', 'unChange', 'update', 'create']);
      expect(operation.getWritablePatchIndexes(result)).toEqual([
        { type: DatasetDataIndexTypeEnum.custom, text: 'keep', dataId: 'keep_id' },
        { type: DatasetDataIndexTypeEnum.custom, text: 'new text', dataId: 'update_id' },
        { type: DatasetDataIndexTypeEnum.custom, text: 'create' }
      ]);
    });

    it('should allow patching only filtered current indexes', () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);

      const result = operation.buildPatch({
        currentIndexes: [
          { type: DatasetDataIndexTypeEnum.custom, text: 'custom', dataId: 'custom_id' },
          { type: DatasetDataIndexTypeEnum.default, text: 'old default', dataId: 'default_id' }
        ],
        nextIndexes: [{ type: DatasetDataIndexTypeEnum.default, text: 'new default' }],
        currentIndexFilter: (index) => index.type === DatasetDataIndexTypeEnum.default
      });

      expect(result).toEqual([
        {
          type: 'delete',
          index: {
            type: DatasetDataIndexTypeEnum.default,
            text: 'old default',
            dataId: 'default_id'
          }
        },
        {
          type: 'create',
          index: {
            type: DatasetDataIndexTypeEnum.default,
            text: 'new default'
          }
        }
      ]);
    });
  });

  describe('insertVectorForPatch', () => {
    it('should insert vectors for create and update patch items and mutate dataId', async () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);
      const patchResult = operation.buildPatch({
        currentIndexes: [
          { type: DatasetDataIndexTypeEnum.custom, text: 'old text', dataId: 'old_id' }
        ],
        nextIndexes: [
          { type: DatasetDataIndexTypeEnum.custom, text: 'new text', dataId: 'old_id' },
          { type: DatasetDataIndexTypeEnum.custom, text: 'new custom' }
        ]
      });

      const { tokens } = await operation.insertVectorForPatch({
        patchResult,
        teamId: '111111111111111111111111',
        datasetId: '222222222222222222222222',
        collectionId: '333333333333333333333333'
      });

      expect(tokens).toBeGreaterThan(0);
      expect(mockVectorInsert).toHaveBeenCalledTimes(1);
      expect(operation.getWritablePatchIndexes(patchResult)).toEqual([
        { type: DatasetDataIndexTypeEnum.custom, text: 'new text', dataId: 'id_1' },
        { type: DatasetDataIndexTypeEnum.custom, text: 'new custom', dataId: 'id_2' }
      ]);
    });

    it('should return zero when no patch item needs vector insertion', async () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);

      const { tokens } = await operation.insertVectorForPatch({
        patchResult: [
          {
            type: 'unChange',
            index: { type: DatasetDataIndexTypeEnum.custom, text: 'same', dataId: 'same_id' }
          }
        ],
        teamId: '111111111111111111111111',
        datasetId: '222222222222222222222222',
        collectionId: '333333333333333333333333'
      });

      expect(tokens).toBe(0);
      expect(mockVectorInsert).not.toHaveBeenCalled();
    });

    it('should insert text and image embedding patch items in one vector call', async () => {
      const operation = new DatasetDataIndexOperation({
        ...embeddingModel,
        config: { ...embeddingModel.config, vision: true }
      });
      mockVectorInsert.mockResolvedValueOnce({ insertIds: ['text_vector_id', 'image_vector_id'] });
      const patchResult = operation.buildPatch({
        currentIndexes: [],
        nextIndexes: [
          { type: DatasetDataIndexTypeEnum.custom, text: 'text index' },
          {
            type: DatasetDataIndexTypeEnum.imageEmbedding,
            text: 'dataset/222222222222222222222222/collection/image.png'
          }
        ]
      });

      const { tokens } = await operation.insertVectorForPatch({
        patchResult,
        teamId: '111111111111111111111111',
        datasetId: '222222222222222222222222',
        collectionId: '333333333333333333333333'
      });

      expect(tokens).toBeGreaterThan(0);
      expect(mockVectorInsert).toHaveBeenCalledTimes(1);
      expect(mockGetVectors).toHaveBeenCalledWith(
        expect.objectContaining({
          inputs: [
            { type: 'text', input: 'text index' },
            {
              type: 'image',
              input: 'data:image/png;base64,dataset/222222222222222222222222/collection/image.png'
            }
          ]
        })
      );
      expect(operation.getWritablePatchIndexes(patchResult)).toEqual([
        { type: DatasetDataIndexTypeEnum.custom, text: 'text index', dataId: 'text_vector_id' },
        {
          type: DatasetDataIndexTypeEnum.imageEmbedding,
          text: 'dataset/222222222222222222222222/collection/image.png',
          dataId: 'image_vector_id'
        }
      ]);
    });

    it('should skip image embedding vector insertion when key belongs to another dataset', async () => {
      const operation = new DatasetDataIndexOperation({
        ...embeddingModel,
        config: { ...embeddingModel.config, vision: true }
      });
      mockVectorInsert.mockResolvedValueOnce({ insertIds: ['text_vector_id'] });
      const patchResult = operation.buildPatch({
        currentIndexes: [],
        nextIndexes: [
          { type: DatasetDataIndexTypeEnum.custom, text: 'text index' },
          {
            type: DatasetDataIndexTypeEnum.imageEmbedding,
            text: 'dataset/foreign_dataset_id/image.png'
          }
        ]
      });

      const { tokens } = await operation.insertVectorForPatch({
        patchResult,
        teamId: '111111111111111111111111',
        datasetId: '222222222222222222222222',
        collectionId: '333333333333333333333333'
      });

      expect(tokens).toBeGreaterThan(0);
      expect(mockGetVectors).toHaveBeenCalledWith(
        expect.objectContaining({
          inputs: [{ type: 'text', input: 'text index' }]
        })
      );
    });
  });

  describe('insertVectors', () => {
    it('should attach inserted vector ids to indexes', async () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);

      const result = await operation.insertVectors({
        indexes: [
          { type: DatasetDataIndexTypeEnum.custom, text: 'one' },
          { type: DatasetDataIndexTypeEnum.default, text: 'two' }
        ],
        teamId: '111111111111111111111111',
        datasetId: '222222222222222222222222',
        collectionId: '333333333333333333333333'
      });

      expect(result.indexes).toEqual([
        { type: DatasetDataIndexTypeEnum.custom, text: 'one', dataId: 'id_1' },
        { type: DatasetDataIndexTypeEnum.default, text: 'two', dataId: 'id_2' }
      ]);
    });

    it('should skip image embedding indexes when the model does not support image input', async () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);

      const result = await operation.insertVectors({
        indexes: [
          { type: DatasetDataIndexTypeEnum.custom, text: 'one' },
          { type: DatasetDataIndexTypeEnum.imageEmbedding, text: 'dataset/team/image.png' }
        ],
        teamId: '111111111111111111111111',
        datasetId: '222222222222222222222222',
        collectionId: '333333333333333333333333'
      });

      expect(result.indexes).toEqual([
        { type: DatasetDataIndexTypeEnum.custom, text: 'one', dataId: 'id_1' }
      ]);
      expect(mockVectorInsert).toHaveBeenCalledTimes(1);
    });

    it('should skip invalid image embedding sources without dropping valid text indexes', async () => {
      const operation = new DatasetDataIndexOperation({
        ...embeddingModel,
        config: { ...embeddingModel.config, vision: true }
      });

      const result = await operation.insertVectors({
        indexes: [
          { type: DatasetDataIndexTypeEnum.custom, text: 'one' },
          { type: DatasetDataIndexTypeEnum.imageEmbedding, text: 'relative/image.png' }
        ],
        teamId: '111111111111111111111111',
        datasetId: '222222222222222222222222',
        collectionId: '333333333333333333333333'
      });

      expect(result.indexes).toEqual([
        { type: DatasetDataIndexTypeEnum.custom, text: 'one', dataId: 'id_1' }
      ]);
      expect(mockGetVectors).toHaveBeenCalledWith(
        expect.objectContaining({
          inputs: [{ type: 'text', input: 'one' }]
        })
      );
    });
  });

  describe('writeDatasetDataIndex', () => {
    it('should create a custom index and push it before existing indexes', async () => {
      const { data, dataItem } = await createData();

      const result = await createDatasetDataIndex({
        data: dataItem,
        type: DatasetDataIndexTypeEnum.custom,
        text: ' new custom ',
        model: embeddingModel
      });

      const updatedData = await findDatasetDataDocById(data._id);
      expect(result.index).toEqual({
        type: DatasetDataIndexTypeEnum.custom,
        text: 'new custom',
        dataId: 'id_1'
      });
      expect(result.tokens).toBeGreaterThan(0);
      expect(updatedData?.indexes[0]).toEqual(
        expect.objectContaining({
          type: DatasetDataIndexTypeEnum.custom,
          text: 'new custom',
          dataId: 'id_1'
        })
      );
    });

    it('should update an existing custom index and delete the old vector', async () => {
      const { data, dataItem } = await createData();

      const result = await updateDatasetDataIndex({
        data: dataItem,
        indexDataId: 'custom_old',
        type: DatasetDataIndexTypeEnum.custom,
        text: 'updated',
        model: embeddingModel
      });

      const updatedData = await findDatasetDataDocById(data._id);
      expect(result.index).toEqual({
        type: DatasetDataIndexTypeEnum.custom,
        text: 'updated',
        dataId: 'id_1'
      });
      expect(updatedData?.indexes).toEqual([
        expect.objectContaining({
          type: DatasetDataIndexTypeEnum.custom,
          text: 'updated',
          dataId: 'id_1'
        })
      ]);
      expect(mockVectorDelete).toHaveBeenCalledWith({
        teamId: String(dataItem.teamId),
        datasetId: String(dataItem.datasetId),
        collectionId: String(dataItem.collectionId),
        idList: ['custom_old']
      });
    });

    it('should use the latest Mongo indexes instead of a stale API snapshot', async () => {
      const { data, dataItem } = await createData();
      await updateOneDatasetDataDoc(
        { _id: data._id },
        {
          $set: {
            indexes: [
              {
                type: DatasetDataIndexTypeEnum.custom,
                text: 'newer custom',
                dataId: 'custom_newer'
              }
            ],
            updateTime: new Date(Date.now() + 10_000)
          }
        }
      );

      await expect(
        updateDatasetDataIndex({
          data: dataItem,
          indexDataId: 'custom_old',
          type: DatasetDataIndexTypeEnum.custom,
          text: 'requested update',
          model: embeddingModel
        })
      ).rejects.toBe('Dataset data index not found');
      expect(mockVectorInsert).not.toHaveBeenCalled();
    });

    it('should preserve concurrent edits and defer vector cleanup', async () => {
      const { root, dataset, data, dataItem } = await createData();
      await datasetSynonymService.createConfig({
        data: {
          teamId: String(root.teamId),
          datasetId: String(dataset._id),
          version: 1,
          enabled: true,
          schemaVersion: DatasetSynonymSchemaVersion
        }
      });
      mockGetVectors.mockImplementationOnce(async ({ inputs }) => {
        await updateOneDatasetDataDoc(
          { _id: data._id },
          { $set: { q: 'concurrent question', updateTime: new Date(Date.now() + 10_000) } }
        );
        return createMockVectorsResponse(inputs.map((input) => input.input));
      });

      await expect(
        updateDatasetDataIndex({
          data: dataItem,
          indexDataId: 'custom_old',
          type: DatasetDataIndexTypeEnum.custom,
          text: 'requested update',
          model: embeddingModel
        })
      ).rejects.toThrow('数据已变化');

      await expect(findDatasetDataDocById(data._id)).resolves.toMatchObject({
        q: 'concurrent question',
        indexes: [expect.objectContaining({ dataId: 'custom_old', text: 'old custom' })]
      });
      expect(mockVectorDelete).not.toHaveBeenCalled();
    });

    it('should defer vector cleanup when the synonym matcher changes', async () => {
      const { root, dataset, data, dataItem } = await createData();
      const synonym = await datasetSynonymService.createConfig({
        data: {
          teamId: String(root.teamId),
          datasetId: String(dataset._id),
          version: 1,
          enabled: true,
          schemaVersion: DatasetSynonymSchemaVersion
        }
      });
      mockGetVectors.mockImplementationOnce(async ({ inputs }) => {
        await datasetSynonymService.activateVersion({
          data: {
            id: synonym._id,
            teamId: String(root.teamId),
            datasetId: String(dataset._id),
            expectedVersion: 1,
            version: 2
          }
        });
        return createMockVectorsResponse(inputs.map((input) => input.input));
      });

      await expect(
        updateDatasetDataIndex({
          data: dataItem,
          indexDataId: 'custom_old',
          type: DatasetDataIndexTypeEnum.custom,
          text: '退钱说明',
          model: embeddingModel
        })
      ).rejects.toThrow('同义词配置已变化');

      await expect(findDatasetDataDocById(data._id)).resolves.toMatchObject({
        indexes: [expect.objectContaining({ dataId: 'custom_old', text: 'old custom' })]
      });
      expect(mockVectorDelete).not.toHaveBeenCalled();
    });

    it('commits prepend and replace custom index with synonym CAS on explicit updateTime: null and rejects concurrent BSON Date edits', async () => {
      const { root, dataset, data, dataItem } = await createData();
      await datasetSynonymService.createConfig({
        data: {
          teamId: String(root.teamId),
          datasetId: String(dataset._id),
          version: 1,
          enabled: true,
          schemaVersion: DatasetSynonymSchemaVersion
        }
      });
      await updateOneDatasetDataDoc({ _id: data._id }, { $set: { updateTime: null } });
      const nullUpdateItem: DatasetDataItemType = { ...dataItem, updateTime: new Date(0) };

      const created = await createDatasetDataIndex({
        data: nullUpdateItem,
        type: DatasetDataIndexTypeEnum.custom,
        text: 'null updateTime prepend',
        model: embeddingModel
      });
      expect(created.index.text).toBe('null updateTime prepend');
      expect((await findDatasetDataDocById(data._id))?.indexes[0]?.text).toBe(
        'null updateTime prepend'
      );

      // 重置 updateTime 为 null，验证 replaceCustomIndex 成功后再测并发写成 BSON Date 拒绝
      await updateOneDatasetDataDoc({ _id: data._id }, { $set: { updateTime: null } });
      const replaced = await updateDatasetDataIndex({
        data: nullUpdateItem,
        indexDataId: 'custom_old',
        type: DatasetDataIndexTypeEnum.custom,
        text: 'null updateTime replace',
        model: embeddingModel
      });
      expect(replaced.index.text).toBe('null updateTime replace');
      expect((await findDatasetDataDocById(data._id))?.indexes).toEqual(
        expect.arrayContaining([expect.objectContaining({ text: 'null updateTime replace' })])
      );

      await updateOneDatasetDataDoc({ _id: data._id }, { $set: { updateTime: null } });
      mockGetVectors.mockImplementationOnce(async ({ inputs }) => {
        await updateOneDatasetDataDoc(
          { _id: data._id },
          {
            $set: { q: 'concurrent prepend edit', updateTime: new Date('2025-03-01T00:00:00.000Z') }
          }
        );
        return createMockVectorsResponse(inputs.map((input) => input.input));
      });
      await expect(
        createDatasetDataIndex({
          data: nullUpdateItem,
          type: DatasetDataIndexTypeEnum.custom,
          text: 'stale prepend',
          model: embeddingModel
        })
      ).rejects.toThrow('数据已变化，请重试索引更新');
      expect(mockVectorDelete).not.toHaveBeenCalledWith(
        expect.objectContaining({ idList: expect.arrayContaining(['id_1']) })
      );

      await updateOneDatasetDataDoc({ _id: data._id }, { $set: { updateTime: null } });
      mockGetVectors.mockImplementationOnce(async ({ inputs }) => {
        await updateOneDatasetDataDoc(
          { _id: data._id },
          {
            $set: { q: 'concurrent replace edit', updateTime: new Date('2025-03-01T00:00:00.000Z') }
          }
        );
        return createMockVectorsResponse(inputs.map((input) => input.input));
      });
      await expect(
        updateDatasetDataIndex({
          data: nullUpdateItem,
          indexDataId: replaced.index.dataId,
          type: DatasetDataIndexTypeEnum.custom,
          text: 'stale replace',
          model: embeddingModel
        })
      ).rejects.toThrow('数据已变化，请重试索引更新');
      expect(mockVectorDelete).not.toHaveBeenCalledWith(
        expect.objectContaining({ idList: expect.arrayContaining(['id_1']) })
      );
    });

    it('rejects concurrent BSON Date edit on prepend custom index with synonym CAS and defers vector cleanup', async () => {
      const { root, dataset, data, dataItem } = await createData();
      await datasetSynonymService.createConfig({
        data: {
          teamId: String(root.teamId),
          datasetId: String(dataset._id),
          version: 1,
          enabled: true,
          schemaVersion: DatasetSynonymSchemaVersion
        }
      });
      mockGetVectors.mockImplementationOnce(async ({ inputs }) => {
        await updateOneDatasetDataDoc(
          { _id: data._id },
          { $set: { q: 'concurrent prepend bson', updateTime: new Date(Date.now() + 10_000) } }
        );
        return createMockVectorsResponse(inputs.map((input) => input.input));
      });

      await expect(
        createDatasetDataIndex({
          data: dataItem,
          type: DatasetDataIndexTypeEnum.custom,
          text: 'stale bson prepend',
          model: embeddingModel
        })
      ).rejects.toThrow('数据已变化，请重试索引更新');
      expect(await findDatasetDataDocById(data._id)).toMatchObject({
        q: 'concurrent prepend bson',
        indexes: [expect.objectContaining({ dataId: 'custom_old', text: 'old custom' })]
      });
      expect(mockVectorDelete).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: 'missing updateTime',
        mutateRaw: (id: Types.ObjectId) =>
          updateOneDatasetDataDoc({ _id: id }, { $unset: { updateTime: '' } })
      },
      {
        name: 'ISO string updateTime',
        mutateRaw: (id: Types.ObjectId) =>
          updateOneDatasetDataDoc({ _id: id }, { $set: { updateTime: '2025-02-02T00:00:00.000Z' } })
      }
    ])(
      'rejects prepend and replace custom index CAS and defers vector cleanup on $name',
      async ({ mutateRaw }) => {
        const { root, dataset, data, dataItem } = await createData();
        await datasetSynonymService.createConfig({
          data: {
            teamId: String(root.teamId),
            datasetId: String(dataset._id),
            version: 1,
            enabled: true,
            schemaVersion: DatasetSynonymSchemaVersion
          }
        });
        await mutateRaw(data._id);

        await expect(
          createDatasetDataIndex({
            data: dataItem,
            type: DatasetDataIndexTypeEnum.custom,
            text: 'blocked prepend',
            model: embeddingModel
          })
        ).rejects.toThrow('数据已变化，请重试索引更新');
        expect((await findDatasetDataDocById(data._id))?.indexes).toEqual([
          expect.objectContaining({ dataId: 'custom_old', text: 'old custom' })
        ]);
        expect(mockVectorDelete).not.toHaveBeenCalled();

        mockVectorDelete.mockClear();
        await expect(
          updateDatasetDataIndex({
            data: dataItem,
            indexDataId: 'custom_old',
            type: DatasetDataIndexTypeEnum.custom,
            text: 'blocked replace',
            model: embeddingModel
          })
        ).rejects.toThrow('数据已变化，请重试索引更新');
        expect((await findDatasetDataDocById(data._id))?.indexes).toEqual([
          expect.objectContaining({ dataId: 'custom_old', text: 'old custom' })
        ]);
        expect(mockVectorDelete).not.toHaveBeenCalled();
      }
    );

    it('should allow manually updating generated non-protected index types', async () => {
      const editableTypes = [
        DatasetDataIndexTypeEnum.summary,
        DatasetDataIndexTypeEnum.question,
        DatasetDataIndexTypeEnum.image
      ];

      for (const type of editableTypes) {
        const { data, dataItem } = await createData([
          {
            type,
            text: 'old',
            dataId: `${type}_old`
          }
        ]);

        const result = await updateDatasetDataIndex({
          data: dataItem,
          indexDataId: `${type}_old`,
          type,
          text: 'new',
          model: embeddingModel
        });

        const updatedData = await findDatasetDataDocById(data._id);
        expect(result.index).toEqual({
          type,
          text: 'new',
          dataId: expect.any(String)
        });
        expect(updatedData?.indexes).toEqual([
          expect.objectContaining({
            type,
            text: 'new'
          })
        ]);
      }
    });

    it('should reuse existing index when text and type do not change', async () => {
      const { dataItem } = await createData();

      const result = await updateDatasetDataIndex({
        data: dataItem,
        indexDataId: 'custom_old',
        type: DatasetDataIndexTypeEnum.custom,
        text: 'old custom',
        model: embeddingModel
      });

      expect(result).toEqual({
        index: {
          type: DatasetDataIndexTypeEnum.custom,
          text: 'old custom',
          dataId: 'custom_old'
        },
        tokens: 0
      });
      expect(mockVectorInsert).not.toHaveBeenCalled();
    });

    it('should reject invalid custom index save requests', async () => {
      const { dataItem } = await createData();

      await expect(
        createDatasetDataIndex({
          data: dataItem,
          type: DatasetDataIndexTypeEnum.custom,
          text: '   ',
          model: embeddingModel
        })
      ).rejects.toBe('Dataset data index text is required');

      await expect(
        createDatasetDataIndex({
          data: dataItem,
          type: DatasetDataIndexTypeEnum.default,
          text: 'default',
          model: embeddingModel
        })
      ).rejects.toBe('System indexes cannot be saved separately');

      await expect(
        createDatasetDataIndex({
          data: dataItem,
          type: DatasetDataIndexTypeEnum.imageEmbedding,
          text: 'dataset/team/image.png',
          model: embeddingModel
        })
      ).rejects.toBe('System indexes cannot be saved separately');

      await expect(
        updateDatasetDataIndex({
          data: dataItem,
          indexDataId: 'missing_id',
          type: DatasetDataIndexTypeEnum.custom,
          text: 'valid',
          model: embeddingModel
        })
      ).rejects.toBe('Dataset data index not found');
    });

    it('should reject custom index text longer than model maxToken', async () => {
      const { dataItem } = await createData();
      mockCountPromptTokens.mockResolvedValueOnce(129);

      await expect(
        createDatasetDataIndex({
          data: dataItem,
          type: DatasetDataIndexTypeEnum.custom,
          text: 'too long',
          model: embeddingModel
        })
      ).rejects.toBe('Dataset data index text is too long');
    });
  });

  describe('deleteDatasetDataIndex', () => {
    it('should delete a custom index and its vector', async () => {
      const { data, dataItem } = await createData([
        { type: DatasetDataIndexTypeEnum.custom, text: 'custom', dataId: 'custom_id' },
        { type: DatasetDataIndexTypeEnum.default, text: 'default', dataId: 'default_id' }
      ]);

      await deleteDatasetDataIndex({
        data: dataItem,
        indexDataId: 'custom_id'
      });

      const updatedData = await findDatasetDataDocById(data._id);
      expect(updatedData?.indexes).toEqual([
        expect.objectContaining({
          type: DatasetDataIndexTypeEnum.default,
          text: 'default',
          dataId: 'default_id'
        })
      ]);
      expect(mockVectorDelete).toHaveBeenCalledWith({
        teamId: String(dataItem.teamId),
        datasetId: String(dataItem.datasetId),
        collectionId: String(dataItem.collectionId),
        idList: ['custom_id']
      });
    });

    it('should reject deleting missing or system indexes', async () => {
      const { dataItem } = await createData([
        { type: DatasetDataIndexTypeEnum.default, text: 'default', dataId: 'default_id' }
      ]);

      await expect(
        deleteDatasetDataIndex({
          data: dataItem,
          indexDataId: 'missing_id'
        })
      ).rejects.toBe('Dataset data index not found');

      await expect(
        deleteDatasetDataIndex({
          data: dataItem,
          indexDataId: 'default_id'
        })
      ).rejects.toBe('System indexes cannot be deleted separately');

      const imageData = await createData([
        {
          type: DatasetDataIndexTypeEnum.imageEmbedding,
          text: 'dataset/team/image.png',
          dataId: 'image_id'
        }
      ]);

      await expect(
        deleteDatasetDataIndex({
          data: imageData.dataItem,
          indexDataId: 'image_id'
        })
      ).rejects.toBe('System indexes cannot be deleted separately');
    });

    it('should allow manually deleting generated non-protected index types', async () => {
      const editableTypes = [
        DatasetDataIndexTypeEnum.summary,
        DatasetDataIndexTypeEnum.question,
        DatasetDataIndexTypeEnum.image
      ];

      for (const type of editableTypes) {
        const { data, dataItem } = await createData([
          {
            type,
            text: `${type} text`,
            dataId: `${type}_id`
          }
        ]);

        await deleteDatasetDataIndex({
          data: dataItem,
          indexDataId: `${type}_id`
        });

        const updatedData = await findDatasetDataDocById(data._id);
        expect(updatedData?.indexes).toEqual([]);
      }
    });

    it.each(['missing', 'null'])(
      'uses the stored %s timestamp for manual index edits with synonyms off',
      async (mode) => {
        Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
        const { data, root } = await createData();
        const setLegacyTime = () =>
          updateOneDatasetDataDoc(
            { _id: data._id },
            mode === 'null' ? { $set: { updateTime: null } } : { $unset: { updateTime: '' } }
          );
        const auth = async () =>
          (
            await authDatasetData({
              req: Object.assign(
                createNextHttpContext({ url: '/api/core/dataset/data/index/create' }).req,
                { auth: root }
              ),
              authToken: true,
              dataId: String(data._id),
              per: WritePermissionVal,
              assertWritable: true
            })
          ).datasetData;
        await setLegacyTime();
        const created = await createDatasetDataIndex({
          data: await auth(),
          type: DatasetDataIndexTypeEnum.custom,
          text: 'created',
          model: embeddingModel
        });
        await setLegacyTime();
        const replaced = await updateDatasetDataIndex({
          data: await auth(),
          indexDataId: created.index.dataId,
          type: DatasetDataIndexTypeEnum.custom,
          text: 'replaced',
          model: embeddingModel
        });
        expect((await findDatasetDataDocById(data._id))?.indexes[0]).toMatchObject({
          dataId: replaced.index.dataId,
          text: 'replaced'
        });
      }
    );

    it('passes string teamId from authDatasetData into vector insert and delete when synonym is disabled', async () => {
      const previousSynonymEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;
      Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });

      try {
        const { root, data } = await createData();
        const { datasetData } = await authDatasetData({
          req: Object.assign(
            createNextHttpContext({ url: '/api/core/dataset/data/index/create' }).req,
            { auth: root }
          ),
          authToken: true,
          dataId: String(data._id),
          per: WritePermissionVal,
          assertWritable: true
        });
        const expectedTeamId = String(root.teamId);

        expect(datasetData.teamId).toBe(expectedTeamId);

        mockVectorInsert.mockResolvedValueOnce({ insertIds: ['manual_created_id'] });
        const created = await createDatasetDataIndex({
          data: datasetData,
          type: DatasetDataIndexTypeEnum.custom,
          text: 'manual index from auth',
          model: embeddingModel
        });

        expect(mockVectorInsert).toHaveBeenCalledWith(
          expect.objectContaining({
            teamId: expectedTeamId,
            datasetId: String(data.datasetId),
            collectionId: String(data.collectionId)
          })
        );

        mockVectorInsert.mockResolvedValueOnce({ insertIds: ['manual_updated_id'] });
        await updateDatasetDataIndex({
          data: {
            ...datasetData,
            updateTime: (await findDatasetDataDocById(data._id))!.updateTime,
            indexes: [created.index, ...datasetData.indexes]
          },
          indexDataId: created.index.dataId,
          type: DatasetDataIndexTypeEnum.custom,
          text: 'manual index updated',
          model: embeddingModel
        });

        expect(mockVectorDelete).toHaveBeenCalledWith({
          teamId: expectedTeamId,
          datasetId: String(data.datasetId),
          collectionId: String(data.collectionId),
          idList: ['manual_created_id']
        });
      } finally {
        Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: previousSynonymEnabled });
      }
    });

    it('preserves persisted explicit unknown index type as unknown and blocks update/delete while keeping legacy missing type editable', async () => {
      const { root, data } = await createData();
      await updateOneDatasetDataDoc(
        { _id: data._id },
        {
          $set: {
            indexes: [
              { type: 'futureIndex', dataId: 'vec_future', text: 'future-text' },
              { dataId: 'vec_legacy_missing', text: 'legacy-missing-type' }
            ]
          }
        }
      );

      const { datasetData } = await authDatasetData({
        req: Object.assign(
          createNextHttpContext({ url: '/api/core/dataset/data/index/update' }).req,
          { auth: root }
        ),
        authToken: true,
        dataId: String(data._id),
        per: WritePermissionVal,
        assertWritable: true
      });

      expect(datasetData.indexes).toEqual([
        { type: UNKNOWN_ENUM_VALUE, dataId: 'vec_future', text: 'future-text' },
        {
          type: DatasetDataIndexTypeEnum.custom,
          dataId: 'vec_legacy_missing',
          text: 'legacy-missing-type'
        }
      ]);

      // 显式未知索引：更新和删除都必须被拒绝，Mongo 原记录保持不变
      await expect(
        updateDatasetDataIndex({
          data: datasetData,
          indexDataId: 'vec_future',
          type: DatasetDataIndexTypeEnum.custom,
          text: 'overwrite attempt',
          model: embeddingModel
        })
      ).rejects.toBe('System indexes cannot be saved separately');

      await expect(
        deleteDatasetDataIndex({
          data: datasetData,
          indexDataId: 'vec_future'
        })
      ).rejects.toBe('System indexes cannot be deleted separately');

      // 历史缺省类型索引（回退为 custom）：正常允许删除，同时未知索引仍保留在库中
      await deleteDatasetDataIndex({
        data: datasetData,
        indexDataId: 'vec_legacy_missing'
      });
      const afterDoc = await findDatasetDataDocById(data._id);
      expect(afterDoc?.indexes.map((item) => item.dataId)).toEqual(['vec_future']);
    });
  });

  describe('constructor', () => {
    it('should use provided embedding model object for maxToken', () => {
      const operation = new DatasetDataIndexOperation({
        ...embeddingModel,
        config: { ...embeddingModel.config, maxToken: 321 }
      });

      expect(operation.maxToken).toBe(321);
    });

    it('should use the canonical model config directly', () => {
      const operation = new DatasetDataIndexOperation(embeddingModel);

      expect(operation.maxToken).toBe(128);
    });

    it('keeps object id generation available for data fixtures', () => {
      expect(Types.ObjectId.isValid(new Types.ObjectId())).toBe(true);
    });
  });
});
