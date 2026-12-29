import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
// 消费点已接管实例配置（94ae033d7）：isDatasetSynonymEnabled / MULTIPLE_DATA_TO_BASE64 等
// 改为 getSystemInstanceConfig().<域>.<字段> ?? serviceEnv.X。真实快照由 schema 默认值填满，
// ?? serviceEnv 兜底只在快照叶子缺省时生效。本文件通过改写 serviceEnv 驱动行为，
// 故预置"域对象存在、叶子全部缺省"的种子快照，让 getSystemInstanceConfig 首次调用采纳它并缓存。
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

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { injectRepo } from '@fastgpt/dal/db/container';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import {
  countDatasetDataDocs,
  findDatasetDataDocById,
  getDatasetDataMongoModel,
  insertDatasetDataDoc,
  updateOneDatasetDataDoc,
  type DatasetDataStoredDoc
} from '@test/utils/datasetDataFixture';
import { retryDocumentTrainingWork } from '@/service/core/dataset/training/documentActions';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetSynonymRepoToken } from '@fastgpt/dal/db/repos/datasetSynonym/repo';
import { datasetSynonymService } from '@fastgpt/service/core/dataset/synonym/service';
import { DatasetSynonymSchemaVersion } from '@fastgpt/global/core/dataset/synonym';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type {
  DatasetDataIndexItemType,
  DatasetDataItemType
} from '@fastgpt/global/core/dataset/type';
import { getRootUser } from '@test/datas/users';
import { createMockVectorsResponse, mockGetVectors } from '@test/mocks/core/ai/embedding';
import { mockVectorDelete, mockVectorInsert, resetVectorMocks } from '@test/mocks/common/vector';
import {
  createDatasetData,
  deleteDatasetData,
  updateDatasetDataByIndexes,
  rebuildDatasetDataIndexes,
  updateDatasetDataSystemIndexes
} from '@/service/core/dataset/data/data';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { serviceEnv } from '@fastgpt/service/env';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import {
  createDatasetDataIndex,
  DatasetDataIndexOperation
} from '@/service/core/dataset/data/dataIndex';

const originalDatasetSynonymEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;
const originalMultipleDataToBase64 = getTestInstanceConfig().feature.multipleDataToBase64;

const { mockGetDatasetBase64Image, mockCountPromptTokens, mockPushCollectionUpdateJob } =
  vi.hoisted(() => ({
    mockGetDatasetBase64Image: vi.fn(
      async (imageUrl: string) => `data:image/png;base64,${imageUrl}`
    ),
    mockCountPromptTokens: vi.fn(async (text: string) => text.length),
    mockPushCollectionUpdateJob: vi.fn().mockResolvedValue(undefined)
  }));

vi.mock('@fastgpt/service/core/dataset/collection/mq', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/dataset/collection/mq')>();
  return {
    ...actual,
    pushCollectionUpdateJob: mockPushCollectionUpdateJob
  };
});

vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: vi.fn(() => ({
    getDatasetBase64Image: mockGetDatasetBase64Image
  }))
}));

vi.mock('@fastgpt/service/common/string/tiktoken', () => ({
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
    maxToken: 100,
    weight: 100
  }
} as any;
const visionEmbeddingModel = {
  ...embeddingModel,
  config: { ...embeddingModel.config, vision: true }
};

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

const createMongoData = async ({
  q = 'old question',
  a = 'old answer',
  imageId,
  indexes,
  history
}: {
  q?: string;
  a?: string;
  imageId?: string;
  indexes?: DatasetDataIndexItemType[];
  history?: DatasetDataStoredDoc['history'];
} = {}) => {
  const { root, dataset, collection } = await createDatasetContext();
  const data = await insertDatasetDataDoc({
    teamId: root.teamId,
    tmbId: root.tmbId,
    datasetId: dataset._id,
    collectionId: collection._id,
    q,
    a,
    imageId,
    history,
    indexes: indexes ?? [
      {
        type: DatasetDataIndexTypeEnum.custom,
        text: 'old custom index',
        dataId: 'custom_old'
      },
      {
        type: DatasetDataIndexTypeEnum.default,
        text: q,
        dataId: 'default_old'
      }
    ]
  });

  return { root, dataset, collection, data };
};

const toDataItem = (data: DatasetDataStoredDoc): DatasetDataItemType =>
  ({
    id: String(data._id),
    teamId: String(data.teamId),
    tmbId: String(data.tmbId),
    datasetId: String(data.datasetId),
    collectionId: String(data.collectionId),
    q: data.q ?? '',
    a: data.a ?? undefined,
    imageId: data.imageId ?? undefined,
    sourceName: '',
    isOwner: true,
    chunkIndex: data.chunkIndex ?? 0,
    updateTime: data.updateTime ?? new Date(),
    history: data.history?.map((item) => ({
      q: item.q ?? '',
      a: item.a ?? undefined,
      updateTime: item.updateTime
    })),
    indexes: (data.indexes ?? []).map((index) => ({
      type: index.type,
      text: index.text,
      dataId: index.dataId
    }))
  }) as DatasetDataItemType;

describe('Dataset data service', () => {
  beforeEach(() => {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
    resetVectorMocks();
    mockGetVectors.mockClear();
    mockGetDatasetBase64Image.mockClear();
    mockCountPromptTokens.mockClear();
    mockPushCollectionUpdateJob.mockClear();
    mockGetVectors.mockImplementation(async ({ inputs }) =>
      createMockVectorsResponse(inputs.map((input) => input.input))
    );
    mockVectorInsert.mockImplementation(async ({ vectors }) => ({
      insertIds: vectors.map((_, i) => 'id_' + (i + 1))
    }));
    mockVectorDelete.mockResolvedValue(undefined);
  });

  afterAll(() => {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: originalDatasetSynonymEnabled });
  });

  describe('manual repair of failed data', () => {
    it('builds the saved drafts when manually repairing an initial index failure', async () => {
      const { data } = await createMongoData({ indexes: [] });
      const draft = { type: DatasetDataIndexTypeEnum.custom, text: 'User supplied index' };
      await updateOneDatasetDataDoc(
        { _id: data._id },
        {
          $set: {
            indexStatus: DatasetDataIndexStageEnum.index,
            indexError: true,
            draftIndexes: [draft]
          }
        }
      );

      await updateDatasetDataSystemIndexes({ dataId: String(data._id), model: embeddingModel });

      const repaired = await findDatasetDataDocById(data._id);
      expect(repaired).toMatchObject({
        indexes: expect.arrayContaining([
          expect.objectContaining({ ...draft, dataId: expect.stringMatching(/.+/) })
        ])
      });
      expect(repaired).not.toHaveProperty('draftIndexes');
      expect(repaired).not.toHaveProperty('indexStatus');
    });

    const cases = [
      { stage: DatasetDataIndexStageEnum.rebuildIndexRunning },
      { stage: DatasetDataIndexStageEnum.rebuildSynonymRunning }
    ];

    const createFailedData = async ({ stage }: (typeof cases)[number]) => {
      const context = await createMongoData({ q: 'old question', a: 'old answer' });
      const { data, collection } = context;
      await connectionMongo.connection.db!.collection('dataset_collections').updateOne(
        { _id: new Types.ObjectId(collection._id) },
        {
          $set: {
            training: { status: 'active', usageId: String(new Types.ObjectId()), revision: 1 }
          }
        }
      );
      await updateOneDatasetDataDoc(
        { _id: data._id },
        {
          $set: {
            indexStatus: stage,
            indexError: true,
            indexErrorMsg: 'rebuild failed',
            synonymVersion: 1,
            synonymRebuildingVersion: 2
          }
        }
      );
      return context;
    };

    const retry = (data: Parameters<typeof toDataItem>[0]) =>
      retryDocumentTrainingWork({
        scope: {
          teamId: String(data.teamId),
          datasetId: String(data.datasetId),
          collectionId: String(data.collectionId)
        },
        taskId: String(data._id)
      });

    it.each(
      cases.flatMap((item) =>
        [true, false].flatMap((synonymEnabled) =>
          (['full', 'system'] as const).map((kind) => ({ ...item, synonymEnabled, kind }))
        )
      )
    )('fully repairs $stage on $kind save (synonym enabled: $synonymEnabled)', async (item) => {
      Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: item.synonymEnabled });
      const { data, collection, root, dataset } = await createFailedData(item);
      if (item.synonymEnabled) {
        await datasetSynonymService.createConfig({
          data: {
            teamId: String(root.teamId),
            datasetId: String(dataset._id),
            version: 3,
            enabled: true,
            schemaVersion: DatasetSynonymSchemaVersion
          }
        });
      }
      const props = { dataId: String(data._id), q: data.q, a: '', model: embeddingModel };
      await (item.kind === 'full'
        ? updateDatasetDataByIndexes({
            ...props,
            indexes: data.indexes.map(({ type, text, dataId }) => ({ type, text, dataId }))
          })
        : updateDatasetDataSystemIndexes(props));
      const repaired = await findDatasetDataDocById(data._id);
      expect(repaired).not.toHaveProperty('indexStatus');
      expect(repaired).toMatchObject({
        q: 'old question',
        a: '',
        synonymVersion: item.synonymEnabled ? 3 : 0,
        indexes: [
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.custom,
            text: 'old custom index'
          }),
          expect.objectContaining({ type: DatasetDataIndexTypeEnum.default, text: 'old question' })
        ],
        history: [expect.objectContaining({ q: 'old question', a: 'old answer' })]
      });
      expect(repaired?.indexErrorMsg).toBeUndefined();
      expect(repaired?.synonymRebuildingVersion).toBeUndefined();
      expect(
        repaired?.indexes?.every(
          ({ dataId }) => !['custom_old', 'default_old'].includes(dataId ?? '')
        )
      ).toBe(true);
      expect(mockGetVectors).toHaveBeenCalledWith(
        expect.objectContaining({
          inputs: [
            { type: 'text', input: 'old custom index' },
            { type: 'text', input: 'old question' }
          ]
        })
      );
      expect(mockVectorDelete).toHaveBeenCalledWith({
        teamId: String(data.teamId),
        datasetId: String(data.datasetId),
        collectionId: String(data.collectionId),
        idList: ['custom_old', 'default_old']
      });
      expect(
        await injectRepo(DatasetCollectionRepoToken).findById({ id: collection._id })
      ).not.toHaveProperty('training');
      // 已清理的失败任务不会再恢复旧答案或重新进入训练。
      await retry(data);
      const completed = await findDatasetDataDocById(data._id);
      expect(completed).not.toHaveProperty('indexStatus');
      expect(completed).toMatchObject({
        a: ''
      });
    });

    it.each(
      cases.flatMap((item) => (['full', 'system'] as const).map((kind) => ({ ...item, kind })))
    )('rejects $kind save when $stage was already retried', async (item) => {
      const { data } = await createFailedData(item);
      await retry(data);
      const props = {
        dataId: String(data._id),
        q: 'edited question',
        a: '',
        model: embeddingModel
      };
      await expect(
        item.kind === 'full'
          ? updateDatasetDataByIndexes({ ...props, indexes: [] })
          : updateDatasetDataSystemIndexes(props)
      ).rejects.toBe(DatasetErrEnum.dataNotIndexed);
      expect(mockGetVectors).not.toHaveBeenCalled();
      expect(mockVectorDelete).not.toHaveBeenCalled();
      expect(await findDatasetDataDocById(data._id)).toMatchObject({
        q: 'old question',
        a: 'old answer',
        indexStatus: item.stage
      });
    });

    it.each(
      cases.flatMap((item) => (['full', 'system'] as const).map((kind) => ({ ...item, kind })))
    )('does not overwrite a concurrent retry of $stage during $kind repair', async (item) => {
      const { kind } = item;
      Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
      const { data } = await createFailedData(item);
      mockGetVectors.mockImplementationOnce(async ({ inputs }) => {
        await retry(data);
        return createMockVectorsResponse(inputs.map((input) => input.input));
      });
      const props = {
        dataId: String(data._id),
        q: 'edited question',
        a: '',
        model: embeddingModel
      };
      const repair =
        kind === 'full'
          ? updateDatasetDataByIndexes({ ...props, indexes: [] })
          : updateDatasetDataSystemIndexes(props);
      await expect(repair).rejects.toThrow('数据已变化');
      expect(await findDatasetDataDocById(data._id)).toMatchObject({
        indexStatus: item.stage,
        q: 'old question'
      });
      expect(mockVectorDelete).not.toHaveBeenCalled();
    });
  });

  describe('createDatasetData', () => {
    it('rejects an in-flight insert when deletion commits after embedding', async () => {
      const { root, dataset, collection } = await createDatasetContext();
      const teamId = String(root.teamId);
      const datasetId = String(dataset._id);
      const collectionId = String(collection._id);
      await expect(
        createDatasetData({
          teamId,
          tmbId: String(root.tmbId),
          datasetId,
          collectionId,
          q: 'in flight',
          embeddingModel,
          commit: async (write) => {
            await runInTransaction((tx) =>
              injectRepo(DatasetCollectionRepoToken).markForDeletion({
                teamId,
                datasetId,
                collectionIds: [collectionId],
                tx
              })
            );
            await runInTransaction(write);
          }
        })
      ).rejects.toBe(DatasetErrEnum.unExistCollection);
      expect(await countDatasetDataDocs({ collectionId })).toBe(0);
    });

    it('does not persist synonym state when the feature is disabled', async () => {
      Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
      const { root, dataset, collection } = await createDatasetContext();
      const findSynonymSpy = vi.spyOn(datasetSynonymService, 'getConfig');

      const { insertId } = await runInTransaction((tx) =>
        createDatasetData({
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId: String(dataset._id),
          collectionId: String(collection._id),
          q: 'plain text',
          embeddingModel,
          tx
        })
      );

      const data = await findDatasetDataDocById(insertId);
      expect(data).not.toHaveProperty('synonymVersion');
      expect(data?.indexStatus).toBeUndefined();
      expect(findSynonymSpy).not.toHaveBeenCalled();
      findSynonymSpy.mockRestore();
    });

    it('persists the synonym version and leaves the completed stage absent', async () => {
      const { root, dataset, collection } = await createDatasetContext();
      const synonym = await datasetSynonymService.createConfig({
        data: {
          teamId: String(root.teamId),
          datasetId: String(dataset._id),
          version: 1,
          enabled: true,
          schemaVersion: DatasetSynonymSchemaVersion
        }
      });
      await datasetSynonymService.createMappings({
        items: [
          {
            teamId: String(root.teamId),
            datasetId: String(dataset._id),
            synonymFileId: synonym._id,
            fileVersion: 1,
            standardizedTerm: '退款',
            normalizedStandardizedTerm: '退款',
            synonymTerms: ['退钱'],
            normalizedSynonymTerms: ['退钱'],
            allTerms: '退款 退钱',
            fingerprint: 'refund'
          }
        ]
      });

      const { insertId } = await runInTransaction((tx) =>
        createDatasetData({
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId: String(dataset._id),
          collectionId: String(collection._id),
          q: '我要退钱',
          embeddingModel,
          tx
        })
      );

      const data = await findDatasetDataDocById(insertId);
      expect(data?.indexStatus).toBeUndefined();
      expect(data?.synonymVersion).toBe(1);
    });

    it('should read and validate the current synonym configuration for every write', async () => {
      const { root, dataset, collection } = await createDatasetContext();
      const findSynonymSpy = vi.spyOn(datasetSynonymService, 'getConfig');

      for (const q of ['first chunk', 'second chunk']) {
        await runInTransaction((tx) =>
          createDatasetData({
            teamId: String(root.teamId),
            tmbId: String(root.tmbId),
            datasetId: String(dataset._id),
            collectionId: String(collection._id),
            q,
            embeddingModel,
            tx
          })
        );
      }

      expect(findSynonymSpy).toHaveBeenCalledTimes(4);
      findSynonymSpy.mockRestore();
    });

    it('should write transformed synonym text to embedding and Milvus full-text inputs', async () => {
      const { root, dataset, collection } = await createDatasetContext();
      const synonym = await datasetSynonymService.createConfig({
        data: {
          teamId: String(root.teamId),
          datasetId: String(dataset._id),
          version: 1,
          enabled: true,
          schemaVersion: DatasetSynonymSchemaVersion
        }
      });
      await datasetSynonymService.createMappings({
        items: [
          {
            teamId: String(root.teamId),
            datasetId: String(dataset._id),
            synonymFileId: synonym._id,
            fileVersion: 1,
            standardizedTerm: '退款',
            normalizedStandardizedTerm: '退款',
            synonymTerms: ['退钱'],
            normalizedSynonymTerms: ['退钱'],
            allTerms: '退款 退钱',
            fingerprint: 'refund'
          }
        ]
      });

      await runInTransaction((tx) =>
        createDatasetData({
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId: String(dataset._id),
          collectionId: String(collection._id),
          q: '我要退钱',
          embeddingModel,
          tx
        })
      );

      expect(mockGetVectors).toHaveBeenCalledWith(
        expect.objectContaining({
          inputs: expect.arrayContaining([{ type: 'text', input: '我要退款' }])
        })
      );
      expect(mockVectorInsert).toHaveBeenCalledWith(
        expect.objectContaining({ texts: expect.arrayContaining(['我要退款']) })
      );
    });

    it('should abort and defer vector cleanup when the synonym snapshot changes during embedding', async () => {
      const { root, dataset, collection } = await createDatasetContext();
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
        runInTransaction((tx) =>
          createDatasetData({
            teamId: String(root.teamId),
            tmbId: String(root.tmbId),
            datasetId: String(dataset._id),
            collectionId: String(collection._id),
            q: '退钱',
            embeddingModel,
            tx
          })
        )
      ).rejects.toThrow('同义词配置已变化');

      await expect(countDatasetDataDocs({ datasetId: dataset._id })).resolves.toBe(0);
      expect(mockVectorDelete).not.toHaveBeenCalled();
    });

    it('should create data, full-text tokens, indexes and remove dataset image ttl', async () => {
      const { root, dataset, collection } = await createDatasetContext();
      const imageId = `dataset/${dataset._id}/image.png`;
      await injectRepo(S3TtlRepoToken).create({
        minioKey: imageId,
        bucketName: S3Buckets.private,
        expiredTime: new Date(Date.now() + 60_000)
      });

      const result = await runInTransaction((tx) =>
        createDatasetData({
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId: String(dataset._id),
          collectionId: String(collection._id),
          q: 'question',
          a: 'answer',
          imageId,
          imageDescMap: { [imageId]: 'image desc' },
          chunkIndex: 2,
          indexes: [
            {
              type: DatasetDataIndexTypeEnum.custom,
              text: 'manual index'
            }
          ],
          embeddingModel,
          indexSize: 50,
          indexPrefix: 'prefix',
          tx
        })
      );

      const data = await findDatasetDataDocById(result.insertId);
      const pendingKeys = await injectRepo(S3TtlRepoToken).findPendingKeys({
        bucketName: S3Buckets.private,
        keys: [imageId]
      });

      expect(result.tokens).toBeGreaterThan(0);
      expect(data).toEqual(
        expect.objectContaining({
          q: 'question',
          a: 'answer',
          imageId,
          chunkIndex: 2,
          imageDescMap: { [imageId]: 'image desc' }
        })
      );
      expect(data?.indexes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.custom,
            text: 'manual index',
            dataId: 'id_1'
          }),
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.default,
            text: 'prefix\nquestion'
          }),
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.default,
            text: 'prefix\nanswer'
          })
        ])
      );
      expect(pendingKeys).toEqual([]);
    });

    it('should not remove TTL when imageId belongs to another dataset', async () => {
      const { root, dataset, collection } = await createDatasetContext();
      const foreignImageId = 'dataset/507f1f77bcf86cd799439099/foreign.png';
      await injectRepo(S3TtlRepoToken).create({
        minioKey: foreignImageId,
        bucketName: S3Buckets.private,
        expiredTime: new Date(Date.now() + 60_000)
      });

      await runInTransaction((tx) =>
        createDatasetData({
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId: String(dataset._id),
          collectionId: String(collection._id),
          q: 'question',
          imageId: foreignImageId,
          embeddingModel,
          tx
        })
      );

      expect(
        await injectRepo(S3TtlRepoToken).findPendingKeys({
          bucketName: S3Buckets.private,
          keys: [foreignImageId]
        })
      ).toEqual([foreignImageId]);
    });

    it('should reject when required fields are missing', async () => {
      const { root, dataset, collection } = await createDatasetContext();

      await expect(
        runInTransaction((tx) =>
          createDatasetData({
            teamId: String(root.teamId),
            tmbId: String(root.tmbId),
            datasetId: String(dataset._id),
            collectionId: String(collection._id),
            q: '',
            embeddingModel,
            tx
          } as any)
        )
      ).rejects.toBe('q, datasetId, collectionId, embeddingModel is required');
    });

    it('should allow empty question text for image data without creating default text index', async () => {
      const { root, dataset, collection } = await createDatasetContext();
      const imageId = `dataset/${dataset._id}/黄芪.png`;
      const result = await runInTransaction((tx) =>
        createDatasetData({
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId: String(dataset._id),
          collectionId: String(collection._id),
          q: '',
          imageId,
          embeddingModel: visionEmbeddingModel,
          indexSize: 50,
          tx
        })
      );

      const data = await findDatasetDataDocById(result.insertId);

      expect(data?.q).toBe('');
      expect(data?.indexes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.imageEmbedding,
            text: imageId
          })
        ])
      );
      expect(data?.indexes).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.default,
            text: ''
          })
        ])
      );
    });
  });

  describe('updateDatasetDataByIndexes', () => {
    beforeEach(() => {
      getTestInstanceConfig().feature.multipleDataToBase64 = true;
    });
    afterEach(() => {
      getTestInstanceConfig().feature.multipleDataToBase64 = originalMultipleDataToBase64;
    });

    it('rejects stale edits even when synonym processing is disabled', async () => {
      Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
      const { data } = await createMongoData();
      const saveSpy = vi.spyOn(getDatasetDataMongoModel().prototype, 'save');
      const concurrentUpdateTime = new Date(Date.now() + 60_000);
      mockGetVectors.mockImplementationOnce(async ({ inputs }) => {
        await updateOneDatasetDataDoc(
          { _id: data._id },
          { $set: { q: 'concurrent question', updateTime: concurrentUpdateTime } }
        );
        return createMockVectorsResponse(inputs.map((input) => input.input));
      });

      await expect(
        updateDatasetDataByIndexes({
          dataId: String(data._id),
          q: 'requested question',
          indexes: [{ type: DatasetDataIndexTypeEnum.custom, text: 'requested index' }],
          model: embeddingModel,
          forceRebuild: true
        })
      ).rejects.toThrow('数据已变化');

      const updatedData = await findDatasetDataDocById(data._id);
      expect(updatedData?.q).toBe('concurrent question');
      expect(updatedData?.updateTime?.getTime()).toBe(concurrentUpdateTime.getTime());
      expect(saveSpy).not.toHaveBeenCalled();
      saveSpy.mockRestore();
    });

    it.each(['edit', 'delete'])(
      'uses real references when a legacy row lacks text or dataId on %s',
      async (mode) => {
        const { data } = await createMongoData({
          indexes: [{ type: DatasetDataIndexTypeEnum.custom, dataId: 'old-1', text: 'ok' }]
        });
        await connectionMongo.connection.collection('dataset_datas').updateOne(
          { _id: data._id },
          {
            $set: {
              indexes: [
                { text: 'ok', dataId: 'old-1', type: DatasetDataIndexTypeEnum.custom },
                { dataId: 'old-2' },
                { text: 'missing id' }
              ]
            }
          }
        );
        if (mode === 'delete') await deleteDatasetData(toDataItem(data));
        else
          await updateDatasetDataByIndexes({
            dataId: String(data._id),
            q: 'edited',
            indexes: [],
            model: embeddingModel
          });
        expect(mockVectorDelete).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ idList: ['old-1', 'old-2'] })
        );
      }
    );

    it('rejects a replaced vector snapshot even when both edits have the same timestamp', async () => {
      Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
      const previous = { type: DatasetDataIndexTypeEnum.custom, text: 'old', dataId: 'original' };
      const { data } = await createMongoData({ indexes: [previous] });
      mockGetVectors.mockImplementationOnce(async ({ inputs }) => {
        await updateOneDatasetDataDoc(
          { _id: data._id },
          { $set: { indexes: [{ ...previous, dataId: 'concurrent' }] } }
        );
        return createMockVectorsResponse(inputs.map((input) => input.input));
      });
      await expect(
        updateDatasetDataByIndexes({
          dataId: String(data._id),
          q: 'stale',
          indexes: [{ ...previous, text: 'edited' }],
          model: embeddingModel,
          forceRebuild: true
        })
      ).rejects.toThrow('数据已变化');
      expect((await findDatasetDataDocById(data._id))?.indexes[0].dataId).toBe('concurrent');
      expect(mockVectorDelete).not.toHaveBeenCalled();
      expect(
        await connectionMongo.connection.collection('vector_tasks').countDocuments({
          type: 'writing',
          collectionId: String(data.collectionId)
        })
      ).toBe(1);
    });

    it('should update q/a, replace full indexes, record history and delete stale vectors', async () => {
      const { data } = await createMongoData({
        q: 'old question',
        a: 'old answer',
        indexes: [
          {
            type: DatasetDataIndexTypeEnum.custom,
            text: 'old custom index',
            dataId: 'custom_old'
          },
          {
            type: DatasetDataIndexTypeEnum.default,
            text: 'old question',
            dataId: 'default_old'
          },
          {
            type: DatasetDataIndexTypeEnum.custom,
            text: 'remove me',
            dataId: 'remove_old'
          }
        ]
      });
      const oldUpdateTime = data.updateTime;

      const result = await updateDatasetDataByIndexes({
        dataId: String(data._id),
        q: 'new question',
        a: 'new answer',
        indexes: [
          {
            type: DatasetDataIndexTypeEnum.custom,
            text: 'new custom index'
          }
        ],
        model: embeddingModel,
        indexSize: 50
      });

      const updatedData = await findDatasetDataDocById(data._id);

      expect(result.tokens).toBeGreaterThan(0);
      expect(updatedData?.q).toBe('new question');
      expect(updatedData?.a).toBe('new answer');
      expect(updatedData?.history?.[0]).toEqual(
        expect.objectContaining({
          q: 'old question',
          a: 'old answer',
          updateTime: oldUpdateTime
        })
      );
      expect(updatedData?.indexes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.custom,
            text: 'new custom index',
            dataId: 'id_1'
          }),
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.default,
            text: 'new question'
          }),
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.default,
            text: 'new answer'
          })
        ])
      );
      expect(updatedData?.indexes).toHaveLength(3);
      const deleteCall = mockVectorDelete.mock.calls[0]?.[0];
      expect(String(deleteCall?.teamId)).toBe(String(data.teamId));
      expect(deleteCall?.idList).toEqual(
        expect.arrayContaining(['custom_old', 'default_old', 'remove_old'])
      );
    });

    it('should rebuild vectors when forceRebuild is enabled even if index text is unchanged', async () => {
      const { data } = await createMongoData({
        q: 'same question',
        a: 'same answer',
        indexes: [
          {
            type: DatasetDataIndexTypeEnum.custom,
            text: 'same custom index',
            dataId: 'custom_old'
          },
          {
            type: DatasetDataIndexTypeEnum.default,
            text: 'same question',
            dataId: 'question_old'
          },
          {
            type: DatasetDataIndexTypeEnum.default,
            text: 'same answer',
            dataId: 'answer_old'
          }
        ]
      });

      const result = await updateDatasetDataByIndexes({
        dataId: String(data._id),
        q: 'same question',
        a: 'same answer',
        indexes: [
          {
            type: DatasetDataIndexTypeEnum.custom,
            text: 'same custom index',
            dataId: 'custom_old'
          }
        ],
        model: embeddingModel,
        indexSize: 50,
        forceRebuild: true
      });

      const updatedData = await findDatasetDataDocById(data._id);
      const deleteCall = mockVectorDelete.mock.calls[0]?.[0];

      expect(result.tokens).toBeGreaterThan(0);
      expect(mockVectorInsert).toHaveBeenCalledTimes(1);
      expect(updatedData?.indexes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.custom,
            text: 'same custom index',
            dataId: 'id_1'
          }),
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.default,
            text: 'same question',
            dataId: 'id_2'
          }),
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.default,
            text: 'same answer',
            dataId: 'id_3'
          })
        ])
      );
      expect(deleteCall?.idList).toEqual(
        expect.arrayContaining(['custom_old', 'question_old', 'answer_old'])
      );
    });

    it('should preserve concurrent edits and clean replacement vectors when rebuild CAS fails', async () => {
      const { root, dataset, data } = await createMongoData();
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
          { $set: { q: 'user edited question', updateTime: new Date(Date.now() + 10_000) } }
        );
        return createMockVectorsResponse(inputs.map((input) => input.input));
      });

      await expect(
        updateDatasetDataByIndexes({
          dataId: String(data._id),
          indexes: data.indexes,
          model: embeddingModel,
          forceRebuild: true
        })
      ).rejects.toThrow('数据已变化');

      await expect(findDatasetDataDocById(data._id)).resolves.toMatchObject({
        q: 'user edited question'
      });
      expect(mockVectorDelete).not.toHaveBeenCalled();
    });

    it('commits failed manual repair and synonym CAS with explicit updateTime: null and rejects concurrent BSON Date edits', async () => {
      const prevSynonym = serviceEnv.DATASET_SYNONYM_ENABLED;
      try {
        Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
        const { data: failedData } = await createMongoData({
          q: 'failed old q',
          a: 'failed old a'
        });
        await updateOneDatasetDataDoc(
          { _id: failedData._id },
          {
            $set: {
              updateTime: null,
              indexStatus: DatasetDataIndexStageEnum.index,
              indexError: true,
              indexErrorMsg: 'old error'
            }
          }
        );

        await updateDatasetDataByIndexes({
          dataId: String(failedData._id),
          q: 'repaired q',
          a: 'repaired a',
          indexes: [{ type: DatasetDataIndexTypeEnum.custom, text: 'repaired custom' }],
          model: embeddingModel
        });

        const repairedDoc = await findDatasetDataDocById(failedData._id);
        expect(repairedDoc?.q).toBe('repaired q');
        expect(repairedDoc?.a).toBe('repaired a');
        expect(repairedDoc?.indexError).toBeUndefined();
        expect(repairedDoc?.history?.[0]).toEqual(
          expect.objectContaining({
            q: 'failed old q',
            a: 'failed old a',
            updateTime: null
          })
        );

        // 失败修复路径并发改写 updateTime 为 BSON Date 时也应拒绝
        const { data: failedRaceData } = await createMongoData({ q: 'failed race q' });
        await updateOneDatasetDataDoc(
          { _id: failedRaceData._id },
          {
            $set: {
              updateTime: null,
              indexStatus: DatasetDataIndexStageEnum.index,
              indexError: true,
              indexErrorMsg: 'old error'
            }
          }
        );
        mockGetVectors.mockImplementationOnce(async ({ inputs }) => {
          await updateOneDatasetDataDoc(
            { _id: failedRaceData._id },
            {
              $set: {
                q: 'concurrent failed repair',
                updateTime: new Date('2025-03-01T00:00:00.000Z')
              }
            }
          );
          return createMockVectorsResponse(inputs.map((input) => input.input));
        });
        await expect(
          updateDatasetDataByIndexes({
            dataId: String(failedRaceData._id),
            q: 'stale failed repair',
            indexes: [{ type: DatasetDataIndexTypeEnum.custom, text: 'stale failed custom' }],
            model: embeddingModel
          })
        ).rejects.toThrow('数据已变化，请重试索引更新');
        expect((await findDatasetDataDocById(failedRaceData._id))?.q).toBe(
          'concurrent failed repair'
        );

        Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
        const { root, dataset, data: synonymData } = await createMongoData({ q: 'synonym null q' });
        await datasetSynonymService.createConfig({
          data: {
            teamId: String(root.teamId),
            datasetId: String(dataset._id),
            version: 1,
            enabled: true,
            schemaVersion: DatasetSynonymSchemaVersion
          }
        });
        await updateOneDatasetDataDoc({ _id: synonymData._id }, { $set: { updateTime: null } });
        await updateDatasetDataByIndexes({
          dataId: String(synonymData._id),
          q: 'synonym null updated',
          indexes: [{ type: DatasetDataIndexTypeEnum.custom, text: 'synonym updated index' }],
          model: embeddingModel
        });
        expect((await findDatasetDataDocById(synonymData._id))?.q).toBe('synonym null updated');

        const { data: synonymRaceData } = await createMongoData({ q: 'synonym race null q' });
        await updateOneDatasetDataDoc({ _id: synonymRaceData._id }, { $set: { updateTime: null } });
        mockGetVectors.mockImplementationOnce(async ({ inputs }) => {
          await updateOneDatasetDataDoc(
            { _id: synonymRaceData._id },
            { $set: { q: 'concurrent edit', updateTime: new Date('2025-03-01T00:00:00.000Z') } }
          );
          return createMockVectorsResponse(inputs.map((input) => input.input));
        });

        await expect(
          updateDatasetDataByIndexes({
            dataId: String(synonymRaceData._id),
            q: 'stale update',
            indexes: [{ type: DatasetDataIndexTypeEnum.custom, text: 'stale index' }],
            model: embeddingModel
          })
        ).rejects.toThrow('数据已变化，请重试索引更新');
        expect((await findDatasetDataDocById(synonymRaceData._id))?.q).toBe('concurrent edit');
        expect(mockVectorDelete).not.toHaveBeenCalledWith(
          expect.objectContaining({ idList: expect.arrayContaining(['id_1']) })
        );
      } finally {
        Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: prevSynonym });
      }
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
      'rejects updateDatasetDataByIndexes CAS and defers vector cleanup on $name (failed repair & synonym)',
      async ({ mutateRaw }) => {
        const prevSynonym = serviceEnv.DATASET_SYNONYM_ENABLED;
        try {
          Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
          const { data: failedData } = await createMongoData({
            q: 'legacy failed q',
            a: 'legacy failed a'
          });
          await mutateRaw(failedData._id);
          await updateOneDatasetDataDoc(
            { _id: failedData._id },
            {
              $set: {
                indexStatus: DatasetDataIndexStageEnum.index,
                indexError: true,
                indexErrorMsg: 'old error'
              }
            }
          );

          await expect(
            updateDatasetDataByIndexes({
              dataId: String(failedData._id),
              q: 'repaired q',
              a: 'repaired a',
              indexes: [{ type: DatasetDataIndexTypeEnum.custom, text: 'repaired custom' }],
              model: embeddingModel
            })
          ).rejects.toThrow('数据已变化，请重试索引更新');
          expect(await findDatasetDataDocById(failedData._id)).toMatchObject({
            q: 'legacy failed q',
            a: 'legacy failed a',
            indexStatus: DatasetDataIndexStageEnum.index,
            indexError: true
          });
          expect(mockVectorDelete).not.toHaveBeenCalled();

          resetVectorMocks();
          mockVectorDelete.mockClear();
          mockVectorInsert.mockImplementation(async ({ vectors }) => ({
            insertIds: vectors.map((_, i) => 'id_' + (i + 1))
          }));

          Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
          const { root, dataset, data: synonymData } = await createMongoData({ q: 'synonym q' });
          await datasetSynonymService.createConfig({
            data: {
              teamId: String(root.teamId),
              datasetId: String(dataset._id),
              version: 1,
              enabled: true,
              schemaVersion: DatasetSynonymSchemaVersion
            }
          });
          await mutateRaw(synonymData._id);

          await expect(
            updateDatasetDataByIndexes({
              dataId: String(synonymData._id),
              q: 'synonym updated',
              indexes: [{ type: DatasetDataIndexTypeEnum.custom, text: 'synonym updated index' }],
              model: embeddingModel
            })
          ).rejects.toThrow('数据已变化，请重试索引更新');
          expect((await findDatasetDataDocById(synonymData._id))?.q).toBe('synonym q');
          expect(mockVectorDelete).not.toHaveBeenCalled();
        } finally {
          Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: prevSynonym });
        }
      }
    );

    it('hydrates missing updateTime to Date in history when non-CAS updateDatasetDataByIndexes runs', async () => {
      const prevSynonym = serviceEnv.DATASET_SYNONYM_ENABLED;
      try {
        Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
        const { data } = await createMongoData({ q: 'missing time q', a: 'missing time a' });
        await updateOneDatasetDataDoc({ _id: data._id }, { $unset: { updateTime: '' } });

        await updateDatasetDataByIndexes({
          dataId: String(data._id),
          q: 'updated q',
          a: 'updated a',
          indexes: [{ type: DatasetDataIndexTypeEnum.custom, text: 'updated custom' }],
          model: embeddingModel
        });

        const updatedDoc = await findDatasetDataDocById(data._id);
        expect(updatedDoc?.history?.[0]?.updateTime).toBeInstanceOf(Date);
      } finally {
        Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: prevSynonym });
      }
    });

    it('should reject invalid update-by-indexes requests', async () => {
      const { data } = await createMongoData();

      await expect(
        updateDatasetDataByIndexes({
          dataId: String(data._id),
          q: 'question',
          indexes: undefined as any,
          model: embeddingModel
        })
      ).rejects.toBe('indexes is required');

      await expect(
        updateDatasetDataByIndexes({
          dataId: String(new Types.ObjectId()),
          q: 'question',
          indexes: [],
          model: embeddingModel
        })
      ).rejects.toBe(DatasetErrEnum.unExistData);
    });

    it('should rebuild image embedding indexes from data content when image index is enabled', async () => {
      const { root, dataset, collection } = await createDatasetContext();
      const mainImage = `dataset/${dataset._id}/main.png`;
      const oldMarkdownImage = `dataset/${dataset._id}/old.png`;
      const newMarkdownImage = `dataset/${dataset._id}/new.png`;
      const data = await insertDatasetDataDoc({
        teamId: root.teamId,
        tmbId: root.tmbId,
        datasetId: dataset._id,
        collectionId: collection._id,
        q: `old question ![old](${oldMarkdownImage})`,
        a: '',
        imageId: mainImage,
        indexes: [
          {
            type: DatasetDataIndexTypeEnum.custom,
            text: 'old custom index',
            dataId: 'custom_old'
          },
          {
            type: DatasetDataIndexTypeEnum.default,
            text: `old question ![old](${oldMarkdownImage})`,
            dataId: 'default_old'
          },
          {
            type: DatasetDataIndexTypeEnum.imageEmbedding,
            text: mainImage,
            dataId: 'main_image_old'
          },
          {
            type: DatasetDataIndexTypeEnum.imageEmbedding,
            text: oldMarkdownImage,
            dataId: 'old_markdown_image'
          }
        ]
      });

      await updateDatasetDataByIndexes({
        dataId: String(data._id),
        q: `new question ![new](${newMarkdownImage})`,
        a: '',
        imageId: mainImage,
        imageIndex: true,
        indexes: [
          {
            type: DatasetDataIndexTypeEnum.custom,
            text: 'new custom index'
          }
        ],
        model: visionEmbeddingModel,
        indexSize: 50
      });

      const updatedData = await findDatasetDataDocById(data._id);
      expect(updatedData?.indexes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.custom,
            text: 'new custom index'
          }),
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.default,
            text: `new question ![new](${newMarkdownImage})`
          }),
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.imageEmbedding,
            text: mainImage,
            dataId: 'main_image_old'
          }),
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.imageEmbedding,
            text: newMarkdownImage
          })
        ])
      );
      expect(
        updatedData?.indexes.find(
          (index) =>
            index.type === DatasetDataIndexTypeEnum.imageEmbedding &&
            index.text === oldMarkdownImage
        )
      ).toBeUndefined();
      expect(mockGetVectors).toHaveBeenCalledWith(
        expect.objectContaining({
          inputs: expect.arrayContaining([
            {
              type: 'image',
              input: `data:image/png;base64,${newMarkdownImage}`
            }
          ])
        })
      );
      expect(mockVectorDelete.mock.calls[0]?.[0].idList).toEqual(
        expect.arrayContaining(['custom_old', 'default_old', 'old_markdown_image'])
      );
    });
  });

  describe('rebuildDatasetDataIndexes', () => {
    /** 同时覆盖受词表影响、不受影响的文本和图片，验证差量清理不会误删复用向量。 */
    const createSynonymRebuildData = async ({
      previousVersion,
      hasHistory = true,
      currentTerm = '退款',
      enabled = true
    }: {
      previousVersion?: number;
      hasHistory?: boolean;
      currentTerm?: string;
      enabled?: boolean;
    }) => {
      const context = await createMongoData({
        indexes: [
          { type: DatasetDataIndexTypeEnum.custom, text: '退钱', dataId: 'old_alias' },
          { type: DatasetDataIndexTypeEnum.default, text: '稳定文本', dataId: 'old_stable' },
          {
            type: DatasetDataIndexTypeEnum.imageEmbedding,
            text: 'https://example.com/image.png',
            dataId: 'old_image'
          }
        ]
      });
      const { root, dataset, data } = context;
      const synonym = await datasetSynonymService.createConfig({
        data: {
          teamId: String(root.teamId),
          datasetId: String(dataset._id),
          version: 2,
          enabled,
          schemaVersion: DatasetSynonymSchemaVersion
        }
      });
      for (const [fileVersion, term] of [
        [1, '返款'],
        [2, currentTerm]
      ] as const) {
        if ((fileVersion === 1 && !hasHistory) || (fileVersion === 2 && !enabled)) continue;
        await datasetSynonymService.createMappings({
          items: [
            {
              teamId: String(root.teamId),
              datasetId: String(dataset._id),
              synonymFileId: synonym._id,
              fileVersion,
              standardizedTerm: term,
              normalizedStandardizedTerm: term,
              synonymTerms: ['退钱'],
              normalizedSynonymTerms: ['退钱'],
              allTerms: `${term} 退钱`,
              fingerprint: `${term}:退钱`
            }
          ]
        });
      }
      await updateOneDatasetDataDoc(
        { _id: data._id },
        {
          $set: {
            ...(previousVersion !== undefined && { synonymVersion: previousVersion }),
            synonymRebuildingVersion: 2,
            indexStatus: DatasetDataIndexStatusEnum.rebuildSynonymRunning,
            indexErrorMsg: 'previous failure'
          }
        }
      );
      return context;
    };

    it.each([
      { name: 'unchanged inputs', previousVersion: 1, currentTerm: '返款', expected: [] },
      { name: 'changed mapping', previousVersion: 1, expected: ['退款'] },
      { name: 'deleted dictionary', previousVersion: 1, enabled: false, expected: ['退钱'] },
      { name: 'first dictionary', previousVersion: 0, expected: ['退款'] },
      {
        name: 'missing snapshot',
        previousVersion: 1,
        hasHistory: false,
        expected: ['退款', '稳定文本']
      },
      { name: 'unrecorded version', previousVersion: undefined, expected: ['退款', '稳定文本'] }
    ])('diffs synonym rebuilds with $name', async ({ expected, ...options }) => {
      const { data } = await createSynonymRebuildData(options);
      const result = await rebuildDatasetDataIndexes({
        dataId: String(data._id),
        model: visionEmbeddingModel,
        diffSynonym: true
      });
      expect(
        mockGetVectors.mock.calls.flatMap(([props]) => props.inputs.map((input) => input.input))
      ).toEqual(expected);
      const updated = await findDatasetDataDocById(data._id);
      expect(updated).not.toHaveProperty('indexStatus');
      expect(updated).toMatchObject({
        synonymVersion: 2,
        q: data.q,
        a: data.a
      });
      expect(updated).not.toHaveProperty('synonymRebuildingVersion');
      expect(updated).not.toHaveProperty('indexErrorMsg');
      expect(updated?.indexes?.map(({ text }) => text)).toEqual(
        data.indexes?.map(({ text }) => text)
      );
      expect(updated?.indexes?.[2]?.dataId).toBe('old_image');
      if (expected.length === 0) {
        expect(result.tokens).toBe(0);
        expect(updated?.indexes?.map(({ dataId }) => dataId)).toEqual([
          'old_alias',
          'old_stable',
          'old_image'
        ]);
        expect(mockVectorInsert).not.toHaveBeenCalled();
        expect(mockVectorDelete).not.toHaveBeenCalled();
      } else {
        expect(updated?.indexes?.[0]?.dataId).toBe('id_1');
        expect(updated?.indexes?.[1]?.dataId).toBe(expected.length === 1 ? 'old_stable' : 'id_2');
        expect(mockVectorDelete).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            idList: expected.length === 1 ? ['old_alias'] : ['old_alias', 'old_stable']
          })
        );
      }
    });

    it('keeps updateTime when synonym rebuild rewrites no index', async () => {
      const { data } = await createSynonymRebuildData({
        previousVersion: 1,
        currentTerm: '返款'
      });
      const oldUpdateTime = new Date('2024-01-01T00:00:00.000Z');
      await updateOneDatasetDataDoc({ _id: data._id }, { $set: { updateTime: oldUpdateTime } });

      await rebuildDatasetDataIndexes({
        dataId: String(data._id),
        model: visionEmbeddingModel,
        diffSynonym: true
      });

      const updated = await findDatasetDataDocById(data._id);
      expect(updated?.synonymVersion).toBe(2);
      expect(updated?.updateTime).toEqual(oldUpdateTime);
      expect(mockPushCollectionUpdateJob).not.toHaveBeenCalled();
    });

    it('refreshes updateTime and collection stats when synonym rebuild rewrites indexes', async () => {
      const { data } = await createSynonymRebuildData({ previousVersion: 1 });
      const oldUpdateTime = new Date('2024-01-01T00:00:00.000Z');
      await updateOneDatasetDataDoc({ _id: data._id }, { $set: { updateTime: oldUpdateTime } });

      await rebuildDatasetDataIndexes({
        dataId: String(data._id),
        model: visionEmbeddingModel,
        diffSynonym: true
      });

      const updated = await findDatasetDataDocById(data._id);
      expect(updated?.updateTime?.getTime()).toBeGreaterThan(oldUpdateTime.getTime());
      expect(mockPushCollectionUpdateJob).toHaveBeenCalledExactlyOnceWith({
        collectionId: String(data.collectionId),
        datasetId: String(data.datasetId),
        teamId: String(data.teamId)
      });
    });

    it.each([
      { name: 'recorded empty vocabulary version', recordEmpty: true, unchanged: true },
      { name: 'unknown historical snapshot', recordEmpty: false, unchanged: false }
    ])(
      'diffs rebuilds against an empty word-list version: $name',
      async ({ recordEmpty, unchanged }) => {
        const { root, dataset, data } = await createMongoData({
          q: 'stable text',
          indexes: [
            { type: DatasetDataIndexTypeEnum.default, text: '稳定文本', dataId: 'old_stable' }
          ]
        });
        const config = await datasetSynonymService.createConfig({
          data: {
            teamId: String(root.teamId),
            datasetId: String(dataset._id),
            version: 3,
            enabled: true,
            schemaVersion: DatasetSynonymSchemaVersion,
            // 版本 2 是删除词表后形成的空版本
            ...(recordEmpty ? { emptyVersions: [2] } : {})
          }
        });
        await datasetSynonymService.createMappings({
          items: [
            {
              teamId: String(root.teamId),
              datasetId: String(dataset._id),
              synonymFileId: config._id,
              fileVersion: 3,
              standardizedTerm: '新标准词',
              normalizedStandardizedTerm: '新标准词',
              synonymTerms: ['新别名'],
              normalizedSynonymTerms: ['新别名'],
              allTerms: '新标准词 新别名',
              fingerprint: '新标准词:新别名'
            }
          ]
        });
        const oldUpdateTime = new Date('2024-01-01T00:00:00.000Z');
        await updateOneDatasetDataDoc(
          { _id: data._id },
          { $set: { synonymVersion: 2, updateTime: oldUpdateTime } }
        );

        await rebuildDatasetDataIndexes({
          dataId: String(data._id),
          model: visionEmbeddingModel,
          diffSynonym: true
        });

        const updated = await findDatasetDataDocById(data._id);
        expect(updated?.synonymVersion).toBe(3);
        if (unchanged) {
          expect(updated?.updateTime).toEqual(oldUpdateTime);
          expect(updated?.indexes?.map((index) => index.dataId)).toEqual(['old_stable']);
          expect(mockVectorInsert).not.toHaveBeenCalled();
        } else {
          expect(updated?.updateTime?.getTime()).toBeGreaterThan(oldUpdateTime.getTime());
          expect(updated?.indexes?.map((index) => index.dataId)).toEqual(['id_1']);
        }
      }
    );

    it('rolls back synonym version changes when the commit aborts', async () => {
      const { data } = await createSynonymRebuildData({ previousVersion: 1 });
      await expect(
        rebuildDatasetDataIndexes({
          dataId: String(data._id),
          model: visionEmbeddingModel,
          diffSynonym: true,
          commit: (write) =>
            runInTransaction(async (tx) => {
              await write(tx);
              throw new Error('abort commit');
            })
        })
      ).rejects.toThrow('abort commit');
      expect((await findDatasetDataDocById(data._id))?.synonymVersion).toBe(1);
    });

    it.each([true, false])(
      'fully rebuilds without diff when switching models or synonyms are disabled (enabled=%s)',
      async (enabled) => {
        const { data } = await createSynonymRebuildData({
          previousVersion: 1,
          currentTerm: '返款'
        });
        Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: enabled });
        const buildPatch = vi.spyOn(DatasetDataIndexOperation.prototype, 'buildPatch');
        const findConfig = vi.spyOn(datasetSynonymService, 'getConfig');
        const findMappings = vi.spyOn(datasetSynonymService, 'getMappings');
        try {
          await rebuildDatasetDataIndexes({
            dataId: String(data._id),
            model: embeddingModel,
            diffSynonym: !enabled
          });
          expect(buildPatch).not.toHaveBeenCalled();
          if (!enabled) {
            expect(findConfig).not.toHaveBeenCalled();
            expect(findMappings).not.toHaveBeenCalled();
          }
        } finally {
          buildPatch.mockRestore();
          findConfig.mockRestore();
          findMappings.mockRestore();
        }
        expect(
          mockGetVectors.mock.calls.flatMap(([props]) => props.inputs.map((input) => input.input))
        ).toEqual([enabled ? '返款' : '退钱', '稳定文本']);
        expect(mockVectorDelete).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ idList: ['old_alias', 'old_stable', 'old_image'] })
        );
      }
    );

    it('defers cleanup of newly generated vectors when a differential rebuild cannot commit', async () => {
      const { data } = await createSynonymRebuildData({ previousVersion: 1 });
      await expect(
        rebuildDatasetDataIndexes({
          dataId: String(data._id),
          model: visionEmbeddingModel,
          diffSynonym: true,
          commit: (write) =>
            runInTransaction(async (tx) => {
              await write(tx);
              throw new Error('lease lost');
            })
        })
      ).rejects.toThrow('lease lost');
      expect(mockVectorDelete).not.toHaveBeenCalled();
      const updated = await findDatasetDataDocById(data._id);
      expect(updated).toMatchObject({
        synonymVersion: 1,
        indexStatus: DatasetDataIndexStatusEnum.rebuildSynonymRunning
      });
      expect(updated?.indexes?.map(({ dataId }) => dataId)).toEqual([
        'old_alias',
        'old_stable',
        'old_image'
      ]);
    });

    it.each([true, false])('uses only the stored image index with vision=%s', async (vision) => {
      const previousBase64 = getTestInstanceConfig().feature.multipleDataToBase64;
      Object.assign(getTestInstanceConfig().feature, { multipleDataToBase64: false });
      try {
        const source = 'https://example.com/saved.png';
        const { data } = await createMongoData({
          q: '![other](https://example.com/body.png)',
          imageId: 'https://example.com/main.png',
          indexes: [
            { type: DatasetDataIndexTypeEnum.imageEmbedding, text: source, dataId: 'old_image' }
          ]
        });
        await rebuildDatasetDataIndexes({
          dataId: String(data._id),
          model: vision ? visionEmbeddingModel : embeddingModel
        });
        const updated = await findDatasetDataDocById(data._id);
        expect(updated?.q).toBe(data.q);
        expect(updated?.imageId).toBe(data.imageId);
        if (vision) {
          expect(updated?.indexes).toMatchObject([
            { type: DatasetDataIndexTypeEnum.imageEmbedding, text: source }
          ]);
          expect(
            mockGetVectors.mock.calls.flatMap(([props]) => props.inputs.map((input) => input.input))
          ).toEqual([source]);
        } else {
          expect(updated?.indexes).toEqual([]);
          expect(mockGetVectors).not.toHaveBeenCalled();
        }
      } finally {
        Object.assign(getTestInstanceConfig().feature, { multipleDataToBase64: previousBase64 });
      }
    });

    it('uses only saved index text and keeps body, metadata and history unchanged', async () => {
      Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
      const storedIndexes = [
        { type: DatasetDataIndexTypeEnum.default, text: 'saved text', dataId: 'old_default' },
        { type: DatasetDataIndexTypeEnum.custom, text: 'saved custom', dataId: 'old_custom' }
      ];
      const { data } = await createMongoData({
        q: 'body is not an index',
        a: 'answer is not an index',
        indexes: storedIndexes,
        history: [{ q: 'previous', a: 'previous answer', updateTime: new Date(0) }]
      });
      await rebuildDatasetDataIndexes({ dataId: String(data._id), model: embeddingModel });
      const updated = await findDatasetDataDocById(data._id);
      expect(updated).toMatchObject({
        q: data.q,
        a: data.a,
        history: [{ q: 'previous', a: 'previous answer' }]
      });
      expect(updated!.indexes!.map(({ type, text }) => ({ type, text }))).toEqual(
        storedIndexes.map(({ type, text }) => ({ type, text }))
      );
      expect(
        mockGetVectors.mock.calls.flatMap(([props]) => props.inputs.map((input) => input.input))
      ).toEqual(storedIndexes.map((index) => index.text));
      expect(mockCountPromptTokens).not.toHaveBeenCalled();
    });

    it('does not generate indexes from a body when the stored indexes are empty', async () => {
      const { data } = await createMongoData({ indexes: [] });
      const result = await rebuildDatasetDataIndexes({
        dataId: String(data._id),
        model: embeddingModel
      });
      expect(result.tokens).toBe(0);
      expect(mockGetVectors).not.toHaveBeenCalled();
      expect(await findDatasetDataDocById(data._id)).toMatchObject({
        q: data.q,
        a: data.a,
        indexes: []
      });
    });

    it('preserves concurrent edits and defers vector cleanup when the index snapshot changes', async () => {
      Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
      const { data } = await createMongoData();
      const replacement = [
        { type: DatasetDataIndexTypeEnum.custom, text: 'concurrent', dataId: 'concurrent_vector' }
      ];
      mockGetVectors.mockImplementationOnce(async ({ inputs }) => {
        await updateOneDatasetDataDoc(
          { _id: data._id },
          {
            $set: { indexes: replacement, updateTime: new Date(Date.now() + 10_000) }
          }
        );
        return createMockVectorsResponse(inputs.map((input) => input.input));
      });
      await expect(
        rebuildDatasetDataIndexes({ dataId: String(data._id), model: embeddingModel })
      ).rejects.toThrow('数据已变化');
      const updated = await findDatasetDataDocById(data._id);
      expect(updated?.indexes).toMatchObject(replacement);
      expect(mockVectorDelete).not.toHaveBeenCalled();
      expect(mockVectorDelete).not.toHaveBeenCalledWith(
        expect.objectContaining({ idList: ['custom_old', 'default_old'] })
      );
    });

    it('transforms saved index text for synonyms without changing its stored text', async () => {
      const { root, dataset, data } = await createMongoData({
        q: 'unrelated body',
        indexes: [{ type: DatasetDataIndexTypeEnum.custom, text: '退钱', dataId: 'old_vector' }]
      });
      const synonym = await datasetSynonymService.createConfig({
        data: {
          teamId: String(root.teamId),
          datasetId: String(dataset._id),
          version: 1,
          enabled: true,
          schemaVersion: DatasetSynonymSchemaVersion
        }
      });
      await datasetSynonymService.createMappings({
        items: [
          {
            teamId: String(root.teamId),
            datasetId: String(dataset._id),
            synonymFileId: synonym._id,
            fileVersion: 1,
            standardizedTerm: '退款',
            normalizedStandardizedTerm: '退款',
            synonymTerms: ['退钱'],
            normalizedSynonymTerms: ['退钱'],
            allTerms: '退款 退钱',
            fingerprint: '退款:退钱'
          }
        ]
      });
      await updateOneDatasetDataDoc({ _id: data._id }, { $set: { synonymRebuildingVersion: 1 } });
      await rebuildDatasetDataIndexes({ dataId: String(data._id), model: embeddingModel });
      expect(
        mockGetVectors.mock.calls.flatMap(([props]) => props.inputs.map((input) => input.input))
      ).toEqual(['退款']);
      expect(await findDatasetDataDocById(data._id)).toMatchObject({
        q: 'unrelated body',
        indexes: [{ text: '退钱' }],
        synonymVersion: 1
      });
      expect(await findDatasetDataDocById(data._id)).not.toHaveProperty('synonymRebuildingVersion');
    });

    it('rolls back rebuilt indexes when the synonym snapshot changes during embedding', async () => {
      const { root, dataset, data } = await createMongoData();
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
        rebuildDatasetDataIndexes({ dataId: String(data._id), model: embeddingModel })
      ).rejects.toThrow('同义词配置已变化');
      expect((await findDatasetDataDocById(data._id))?.indexes).toMatchObject(
        data.indexes!.map(({ type, text, dataId }) => ({ type, text, dataId }))
      );
      expect(mockVectorDelete).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: 'missing updateTime',
        mutateRaw: (id: Types.ObjectId) =>
          updateOneDatasetDataDoc({ _id: id }, { $unset: { updateTime: '' } })
      },
      {
        name: 'explicit null updateTime',
        mutateRaw: (id: Types.ObjectId) =>
          updateOneDatasetDataDoc({ _id: id }, { $set: { updateTime: null } })
      }
    ])(
      'commits rebuildIndexes for legacy records with $name and still rejects concurrent edits',
      async ({ mutateRaw }) => {
        Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
        const { data } = await createMongoData();
        await mutateRaw(data._id);
        await updateOneDatasetDataDoc(
          { _id: data._id },
          { $set: { indexStatus: DatasetDataIndexStatusEnum.rebuildIndexRunning } }
        );

        await rebuildDatasetDataIndexes({ dataId: String(data._id), model: embeddingModel });

        const updated = await findDatasetDataDocById(data._id);
        expect(updated).not.toHaveProperty('indexStatus');
        expect(updated?.indexes?.map(({ dataId }) => dataId)).toEqual(['id_1', 'id_2']);
        expect(mockVectorDelete).toHaveBeenCalledWith(
          expect.objectContaining({ idList: ['custom_old', 'default_old'] })
        );

        // 并发修改写入 BSON Date 后，未带新快照的空时间戳 CAS 应拒绝发布，保留登记
        resetVectorMocks();
        mockVectorInsert.mockResolvedValue({ insertIds: ['id_3', 'id_4'] });
        const { data: racedData } = await createMongoData();
        await mutateRaw(racedData._id);
        mockGetVectors.mockImplementationOnce(async ({ inputs }) => {
          await updateOneDatasetDataDoc(
            { _id: racedData._id },
            { $set: { q: 'concurrent update', updateTime: new Date('2025-03-01T00:00:00.000Z') } }
          );
          return createMockVectorsResponse(inputs.map((input) => input.input));
        });
        await expect(
          rebuildDatasetDataIndexes({ dataId: String(racedData._id), model: embeddingModel })
        ).rejects.toThrow('数据已变化');
        expect((await findDatasetDataDocById(racedData._id))?.q).toBe('concurrent update');
        expect(mockVectorDelete).not.toHaveBeenCalledWith(
          expect.objectContaining({ idList: expect.arrayContaining(['id_3']) })
        );
      }
    );

    it('matches baseline Mongoose CAS by rejecting string-typed updateTime in rebuildIndexes', async () => {
      Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
      const { data } = await createMongoData();
      await updateOneDatasetDataDoc(
        { _id: data._id },
        { $set: { updateTime: '2025-02-02T00:00:00.000Z' } }
      );

      await expect(
        rebuildDatasetDataIndexes({ dataId: String(data._id), model: embeddingModel })
      ).rejects.toThrow('数据已变化');
      expect(mockVectorDelete).not.toHaveBeenCalled();
    });
  });

  describe('updateDatasetDataSystemIndexes', () => {
    it.each([false, true])(
      'merges manual additions committed during a system update (synonym %s)',
      async (enabled) => {
        Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: enabled });
        const { data } = await createMongoData({
          q: 'old question',
          a: '',
          indexes: [
            {
              type: DatasetDataIndexTypeEnum.custom,
              text: 'old custom index',
              dataId: 'custom_old'
            },
            {
              type: DatasetDataIndexTypeEnum.default,
              text: 'old question',
              dataId: 'default_old'
            }
          ]
        });
        // 在正文向量尚未生成时，通过真实入口先保存手工索引，连同修改时间一起提交。
        mockVectorInsert.mockResolvedValueOnce({ insertIds: ['custom_concurrent'] });
        mockGetVectors.mockImplementationOnce(async ({ inputs }) => {
          await createDatasetDataIndex({
            data: toDataItem(data),
            type: DatasetDataIndexTypeEnum.custom,
            text: 'concurrent custom index',
            model: embeddingModel
          });
          return createMockVectorsResponse(inputs.map((input) => input.input));
        });
        await updateDatasetDataSystemIndexes({
          dataId: String(data._id),
          q: 'new question',
          a: '',
          model: embeddingModel,
          indexSize: 512
        });

        const updatedData = await findDatasetDataDocById(data._id);
        expect(updatedData?.q).toBe('new question');
        expect(updatedData?.indexes).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: DatasetDataIndexTypeEnum.custom,
              text: 'old custom index',
              dataId: 'custom_old'
            }),
            expect.objectContaining({
              type: DatasetDataIndexTypeEnum.custom,
              text: 'concurrent custom index',
              dataId: 'custom_concurrent'
            }),
            expect.objectContaining({
              type: DatasetDataIndexTypeEnum.default,
              text: 'new question'
            })
          ])
        );
        expect(
          updatedData?.indexes.filter((index) => index.type === DatasetDataIndexTypeEnum.default)
        ).toHaveLength(1);
        expect(mockVectorInsert).toHaveBeenCalledTimes(2);
        expect(mockVectorDelete).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ idList: ['default_old'] })
        );
        expect(
          await connectionMongo.connection
            .collection('vector_tasks')
            .countDocuments({ collectionId: String(data.collectionId) })
        ).toBe(0);
      }
    );

    it.each([
      { name: 'content', change: { q: 'a newer question' } },
      { name: 'system vector', change: { 'indexes.0.dataId': 'new-system-id' } },
      {
        name: 'training state',
        change: { indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending }
      }
    ])('rejects a concurrent $name change even with the same timestamp', async ({ change }) => {
      Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
      const { data } = await createMongoData({
        indexes: [
          { type: DatasetDataIndexTypeEnum.default, text: 'old question', dataId: 'default_old' }
        ]
      });
      mockGetVectors.mockImplementationOnce(async ({ inputs }) => {
        await updateOneDatasetDataDoc({ _id: data._id }, { $set: change });
        return createMockVectorsResponse(inputs.map((input) => input.input));
      });
      await expect(
        updateDatasetDataSystemIndexes({
          dataId: String(data._id),
          q: 'edited',
          a: '',
          model: embeddingModel
        })
      ).rejects.toThrow('数据已变化');
      expect(mockVectorInsert).toHaveBeenCalledTimes(1);
      expect(mockVectorDelete).not.toHaveBeenCalled();
      expect((await findDatasetDataDocById(data._id))?.q).not.toBe('edited');
    });

    it('should keep history unchanged when q and a do not change', async () => {
      const history = [
        {
          q: 'previous question',
          a: 'previous answer',
          updateTime: new Date('2024-01-01T00:00:00.000Z')
        }
      ];
      const { data } = await createMongoData({
        q: 'same question',
        a: 'same answer',
        history,
        indexes: [
          {
            type: DatasetDataIndexTypeEnum.custom,
            text: 'custom index',
            dataId: 'custom_old'
          },
          {
            type: DatasetDataIndexTypeEnum.default,
            text: 'same question',
            dataId: 'default_q'
          },
          {
            type: DatasetDataIndexTypeEnum.default,
            text: 'same answer',
            dataId: 'default_a'
          }
        ]
      });

      const result = await updateDatasetDataSystemIndexes({
        dataId: String(data._id),
        q: 'same question',
        a: 'same answer',
        model: embeddingModel,
        indexSize: 50
      });

      const updatedData = await findDatasetDataDocById(data._id);
      expect(result.tokens).toBe(0);
      expect(updatedData?.history).toEqual([expect.objectContaining(history[0])]);
      expect(mockVectorInsert).not.toHaveBeenCalled();
      expect(mockVectorDelete).not.toHaveBeenCalled();
    });

    it('should preserve concurrent data edits and defer vector cleanup', async () => {
      const { root, dataset, data } = await createMongoData({ q: 'old question', a: '' });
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
        updateDatasetDataSystemIndexes({
          dataId: String(data._id),
          q: 'requested question',
          a: '',
          model: embeddingModel
        })
      ).rejects.toThrow('数据已变化');

      await expect(findDatasetDataDocById(data._id)).resolves.toMatchObject({
        q: 'concurrent question',
        indexes: expect.arrayContaining([
          expect.objectContaining({ dataId: 'default_old', text: 'old question' })
        ])
      });
      expect(mockVectorDelete).not.toHaveBeenCalled();
    });

    it('should reject stale system vectors when the synonym matcher changes', async () => {
      const { root, dataset, data } = await createMongoData({ q: '退钱', a: '' });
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
        updateDatasetDataSystemIndexes({
          dataId: String(data._id),
          q: '我要退钱',
          a: '',
          model: embeddingModel
        })
      ).rejects.toThrow('同义词配置已变化');

      await expect(findDatasetDataDocById(data._id)).resolves.toMatchObject({
        q: '退钱',
        indexes: expect.arrayContaining([expect.objectContaining({ dataId: 'default_old' })])
      });
      expect(mockVectorDelete).not.toHaveBeenCalled();
    });

    it('should reject when data does not exist', async () => {
      await expect(
        updateDatasetDataSystemIndexes({
          dataId: String(new Types.ObjectId()),
          q: 'question',
          model: embeddingModel
        })
      ).rejects.toBe(DatasetErrEnum.unExistData);
    });

    it('normalizes string ids for vector insert and swallows post-write collection update rejection', async () => {
      const { data } = await createMongoData({ q: 'old question', a: '' });
      mockPushCollectionUpdateJob.mockRejectedValueOnce(new Error('Redis runtime is closing'));

      await updateDatasetDataSystemIndexes({
        dataId: String(data._id),
        q: 'updated question',
        a: '',
        model: embeddingModel
      });

      expect(mockVectorInsert).toHaveBeenCalledWith(
        expect.objectContaining({
          teamId: String(data.teamId),
          datasetId: String(data.datasetId),
          collectionId: String(data.collectionId)
        })
      );
      // 刷新微任务队列，确认写后通知失败不会冒泡为 unhandledRejection。
      await Promise.resolve();
    });

    it('commits failed system index repair and synonym CAS with explicit updateTime: null and rejects concurrent BSON Date edits', async () => {
      const prevSynonym = serviceEnv.DATASET_SYNONYM_ENABLED;
      try {
        Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
        const { data: failedData } = await createMongoData({
          q: 'failed sys old q',
          a: 'failed sys old a'
        });
        await updateOneDatasetDataDoc(
          { _id: failedData._id },
          {
            $set: {
              updateTime: null,
              indexStatus: DatasetDataIndexStageEnum.index,
              indexError: true,
              indexErrorMsg: 'sys error'
            }
          }
        );

        await updateDatasetDataSystemIndexes({
          dataId: String(failedData._id),
          q: 'repaired sys q',
          a: 'repaired sys a',
          model: embeddingModel
        });

        const repairedDoc = await findDatasetDataDocById(failedData._id);
        expect(repairedDoc?.q).toBe('repaired sys q');
        expect(repairedDoc?.a).toBe('repaired sys a');
        expect(repairedDoc?.indexError).toBeUndefined();
        expect(repairedDoc?.history?.[0]).toEqual(
          expect.objectContaining({
            q: 'failed sys old q',
            a: 'failed sys old a',
            updateTime: null
          })
        );

        // 系统索引失败修复并发改写 updateTime 为 BSON Date 时也应拒绝
        const { data: failedRaceData } = await createMongoData({ q: 'failed sys race q' });
        await updateOneDatasetDataDoc(
          { _id: failedRaceData._id },
          {
            $set: {
              updateTime: null,
              indexStatus: DatasetDataIndexStageEnum.index,
              indexError: true,
              indexErrorMsg: 'sys error'
            }
          }
        );
        mockGetVectors.mockImplementationOnce(async ({ inputs }) => {
          await updateOneDatasetDataDoc(
            { _id: failedRaceData._id },
            {
              $set: {
                q: 'concurrent failed sys edit',
                updateTime: new Date('2025-03-01T00:00:00.000Z')
              }
            }
          );
          return createMockVectorsResponse(inputs.map((input) => input.input));
        });
        await expect(
          updateDatasetDataSystemIndexes({
            dataId: String(failedRaceData._id),
            q: 'stale failed sys',
            a: '',
            model: embeddingModel
          })
        ).rejects.toThrow('数据已变化，请重试索引更新');
        expect((await findDatasetDataDocById(failedRaceData._id))?.q).toBe(
          'concurrent failed sys edit'
        );

        Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
        const {
          root,
          dataset,
          data: synonymData
        } = await createMongoData({
          q: 'sys synonym null q'
        });
        await datasetSynonymService.createConfig({
          data: {
            teamId: String(root.teamId),
            datasetId: String(dataset._id),
            version: 1,
            enabled: true,
            schemaVersion: DatasetSynonymSchemaVersion
          }
        });
        await updateOneDatasetDataDoc({ _id: synonymData._id }, { $set: { updateTime: null } });
        await updateDatasetDataSystemIndexes({
          dataId: String(synonymData._id),
          q: 'sys synonym updated',
          a: '',
          model: embeddingModel
        });
        expect((await findDatasetDataDocById(synonymData._id))?.q).toBe('sys synonym updated');

        const { data: synonymRaceData } = await createMongoData({ q: 'sys synonym race null q' });
        await updateOneDatasetDataDoc({ _id: synonymRaceData._id }, { $set: { updateTime: null } });
        mockGetVectors.mockImplementationOnce(async ({ inputs }) => {
          await updateOneDatasetDataDoc(
            { _id: synonymRaceData._id },
            {
              $set: {
                q: 'concurrent sys edit',
                updateTime: new Date('2025-03-01T00:00:00.000Z')
              }
            }
          );
          return createMockVectorsResponse(inputs.map((input) => input.input));
        });

        await expect(
          updateDatasetDataSystemIndexes({
            dataId: String(synonymRaceData._id),
            q: 'stale sys update',
            a: '',
            model: embeddingModel
          })
        ).rejects.toThrow('数据已变化，请重试索引更新');
        expect((await findDatasetDataDocById(synonymRaceData._id))?.q).toBe('concurrent sys edit');
        expect(mockVectorDelete).not.toHaveBeenCalledWith(
          expect.objectContaining({ idList: expect.arrayContaining(['id_1']) })
        );
      } finally {
        Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: prevSynonym });
      }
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
      'rejects updateDatasetDataSystemIndexes CAS and defers vector cleanup on $name (failed repair & synonym)',
      async ({ mutateRaw }) => {
        const prevSynonym = serviceEnv.DATASET_SYNONYM_ENABLED;
        try {
          Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
          const { data: failedData } = await createMongoData({
            q: 'sys legacy failed q',
            a: 'sys legacy failed a'
          });
          await mutateRaw(failedData._id);
          await updateOneDatasetDataDoc(
            { _id: failedData._id },
            {
              $set: {
                indexStatus: DatasetDataIndexStageEnum.index,
                indexError: true,
                indexErrorMsg: 'sys error'
              }
            }
          );

          await expect(
            updateDatasetDataSystemIndexes({
              dataId: String(failedData._id),
              q: 'repaired sys q',
              a: 'repaired sys a',
              model: embeddingModel
            })
          ).rejects.toThrow('数据已变化，请重试索引更新');
          expect(await findDatasetDataDocById(failedData._id)).toMatchObject({
            q: 'sys legacy failed q',
            a: 'sys legacy failed a',
            indexStatus: DatasetDataIndexStageEnum.index,
            indexError: true
          });
          expect(mockVectorDelete).not.toHaveBeenCalled();

          resetVectorMocks();
          mockVectorDelete.mockClear();
          mockVectorInsert.mockImplementation(async ({ vectors }) => ({
            insertIds: vectors.map((_, i) => 'id_' + (i + 1))
          }));

          Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
          const {
            root,
            dataset,
            data: synonymData
          } = await createMongoData({
            q: 'sys synonym q',
            a: ''
          });
          await datasetSynonymService.createConfig({
            data: {
              teamId: String(root.teamId),
              datasetId: String(dataset._id),
              version: 1,
              enabled: true,
              schemaVersion: DatasetSynonymSchemaVersion
            }
          });
          await mutateRaw(synonymData._id);

          await expect(
            updateDatasetDataSystemIndexes({
              dataId: String(synonymData._id),
              q: 'sys synonym updated',
              a: '',
              model: embeddingModel
            })
          ).rejects.toThrow('数据已变化，请重试索引更新');
          expect((await findDatasetDataDocById(synonymData._id))?.q).toBe('sys synonym q');
          expect(mockVectorDelete).not.toHaveBeenCalled();
        } finally {
          Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: prevSynonym });
        }
      }
    );

    it('hydrates missing updateTime to Date in history when non-CAS updateDatasetDataSystemIndexes runs', async () => {
      const prevSynonym = serviceEnv.DATASET_SYNONYM_ENABLED;
      try {
        Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
        const { data } = await createMongoData({ q: 'sys missing q', a: 'sys missing a' });
        await updateOneDatasetDataDoc({ _id: data._id }, { $unset: { updateTime: '' } });

        await updateDatasetDataSystemIndexes({
          dataId: String(data._id),
          q: 'sys updated q',
          a: 'sys updated a',
          model: embeddingModel
        });

        const updatedDoc = await findDatasetDataDocById(data._id);
        expect(updatedDoc?.history?.[0]?.updateTime).toBeInstanceOf(Date);
      } finally {
        Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: prevSynonym });
      }
    });
  });

  describe('updateDatasetDataSystemIndexes with image embedding', () => {
    it('should replace only default and image embedding indexes without touching manual indexes', async () => {
      const { data } = await createMongoData({
        q: 'old question',
        a: '',
        indexes: [
          {
            type: DatasetDataIndexTypeEnum.custom,
            text: 'manual custom',
            dataId: 'custom_old'
          },
          {
            type: DatasetDataIndexTypeEnum.question,
            text: 'manual question',
            dataId: 'question_old'
          },
          {
            type: DatasetDataIndexTypeEnum.summary,
            text: 'manual summary',
            dataId: 'summary_old'
          },
          {
            type: DatasetDataIndexTypeEnum.image,
            text: 'manual image summary',
            dataId: 'image_old'
          },
          {
            type: DatasetDataIndexTypeEnum.default,
            text: 'old question',
            dataId: 'default_old'
          },
          {
            type: DatasetDataIndexTypeEnum.imageEmbedding,
            text: 'dataset/team/old.png',
            dataId: 'image_embedding_old'
          }
        ]
      });
      const nextImage = `dataset/${data.datasetId}/new.png`;

      await updateDatasetDataSystemIndexes({
        dataId: String(data._id),
        q: `new question ![new](${nextImage})`,
        a: '',
        imageIndex: true,
        model: visionEmbeddingModel,
        indexSize: 50
      });

      const updatedData = await findDatasetDataDocById(data._id);
      expect(updatedData?.indexes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.custom,
            text: 'manual custom',
            dataId: 'custom_old'
          }),
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.question,
            text: 'manual question',
            dataId: 'question_old'
          }),
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.summary,
            text: 'manual summary',
            dataId: 'summary_old'
          }),
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.image,
            text: 'manual image summary',
            dataId: 'image_old'
          }),
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.default,
            text: `new question ![new](${nextImage})`
          }),
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.imageEmbedding,
            text: nextImage
          })
        ])
      );
      expect(
        updatedData?.indexes.find(
          (index) =>
            index.type === DatasetDataIndexTypeEnum.imageEmbedding &&
            index.text === 'dataset/team/old.png'
        )
      ).toBeUndefined();
      const deleteCall = mockVectorDelete.mock.calls[0]?.[0];
      expect(String(deleteCall?.teamId)).toBe(String(data.teamId));
      expect(deleteCall?.idList).toEqual(['default_old', 'image_embedding_old']);
      expect(mockVectorDelete).not.toHaveBeenCalledWith(
        expect.objectContaining({
          idList: expect.arrayContaining(['custom_old', 'question_old', 'summary_old', 'image_old'])
        })
      );
    });
  });

  describe('deleteDatasetData', () => {
    /** 查询私有桶中仍处于 TTL 待回收状态的对象 key。 */
    const findPendingPrivateTtlKeys = (key: string) =>
      injectRepo(S3TtlRepoToken).findPendingKeys({ bucketName: S3Buckets.private, keys: [key] });

    it('should delete data, full-text data, vectors, and schedule 60s S3 TTL in the same transaction', async () => {
      const { data } = await createMongoData({
        indexes: [
          {
            type: DatasetDataIndexTypeEnum.custom,
            text: 'custom',
            dataId: 'custom_id'
          },
          {
            type: DatasetDataIndexTypeEnum.default,
            text: 'default',
            dataId: 'default_id'
          }
        ]
      });
      data.imageId = `dataset/${data.datasetId}/image.png`;
      await updateOneDatasetDataDoc({ _id: data._id }, { $set: { imageId: data.imageId } });
      const dataItem = toDataItem(data);

      await deleteDatasetData(dataItem);

      expect(await findDatasetDataDocById(data._id)).toBeNull();
      expect(await findPendingPrivateTtlKeys(data.imageId)).toEqual([data.imageId]);
      expect(mockVectorDelete).toHaveBeenCalledWith({
        teamId: String(data.teamId),
        datasetId: String(data.datasetId),
        collectionId: String(data.collectionId),
        idList: ['custom_id', 'default_id']
      });
    });

    it('should roll back S3 TTL registration when the transaction aborts', async () => {
      const { data } = await createMongoData({
        indexes: [
          {
            type: DatasetDataIndexTypeEnum.default,
            text: 'default',
            dataId: 'rollback_vec_id'
          }
        ]
      });
      data.imageId = `dataset/${data.datasetId}/rollback-image.png`;
      await updateOneDatasetDataDoc({ _id: data._id }, { $set: { imageId: data.imageId } });

      await expect(
        runInTransaction(async (tx) => {
          await deleteDatasetData(toDataItem(data), tx);
          throw new Error('tx abort after delete');
        })
      ).rejects.toThrow('tx abort after delete');

      expect(await findDatasetDataDocById(data._id)).not.toBeNull();
      expect(await findPendingPrivateTtlKeys(data.imageId)).toEqual([]);
    });

    it('should skip image deletion and vector deletion for non-dataset image and empty indexes', async () => {
      const { data } = await createMongoData({ indexes: [] });
      data.imageId = 'chat/app/file.png';
      await updateOneDatasetDataDoc({ _id: data._id }, { $set: { imageId: data.imageId } });

      await deleteDatasetData(toDataItem(data));

      expect(await findPendingPrivateTtlKeys(data.imageId)).toEqual([]);
      expect(mockVectorDelete).not.toHaveBeenCalled();
    });

    it('should skip image deletion when the imageId belongs to another dataset', async () => {
      const { data } = await createMongoData({ indexes: [] });
      // 脏数据：图片来源 key 属于另一个 dataset
      data.imageId = 'dataset/507f1f77bcf86cd799439099/foreign.png';
      await updateOneDatasetDataDoc({ _id: data._id }, { $set: { imageId: data.imageId } });

      await deleteDatasetData(toDataItem(data));

      // 外库 key 不得登记删除 TTL 或触发物理删除
      expect(await findPendingPrivateTtlKeys(data.imageId)).toEqual([]);
    });
  });

  describe('unknown persisted indexes and draftIndexes protection', () => {
    it('rejects full index replacement (empty or overwrite by dataId) when chunk has unknown index while keeping content-only edit safe', async () => {
      const { data } = await createMongoData({
        q: 'original q',
        indexes: [
          { type: DatasetDataIndexTypeEnum.default, dataId: 'default-1', text: 'original q' }
        ]
      });
      await connectionMongo.connection.collection('dataset_datas').updateOne(
        { _id: data._id },
        {
          $set: {
            indexes: [
              { type: 'futureIndex', dataId: 'future-1', text: 'future-text' },
              { type: DatasetDataIndexTypeEnum.default, dataId: 'default-1', text: 'original q' }
            ]
          }
        }
      );

      // 1. 显式传空 indexes 数组（旧版整组替换）必须拒绝，原未知索引不被删除
      await expect(
        updateDatasetDataByIndexes({
          dataId: String(data._id),
          q: 'attempt empty',
          indexes: [],
          model: embeddingModel
        })
      ).rejects.toBe('Unsupported dataset data index type cannot be updated');

      // 2. 按原 dataId 提交 type: custom 企图覆盖未知索引必须拒绝
      await expect(
        updateDatasetDataByIndexes({
          dataId: String(data._id),
          q: 'attempt overwrite',
          indexes: [
            {
              dataId: 'future-1',
              type: DatasetDataIndexTypeEnum.custom,
              text: 'overwrite-as-custom'
            }
          ],
          model: embeddingModel
        })
      ).rejects.toBe('Unsupported dataset data index type cannot be updated');

      expect(mockVectorInsert).not.toHaveBeenCalled();
      expect(mockVectorDelete).not.toHaveBeenCalled();
      const rawAfterReject = await connectionMongo.connection
        .collection('dataset_datas')
        .findOne({ _id: data._id });
      expect(rawAfterReject?.indexes).toEqual([
        { type: 'futureIndex', dataId: 'future-1', text: 'future-text' },
        { type: DatasetDataIndexTypeEnum.default, dataId: 'default-1', text: 'original q' }
      ]);

      // 3. 省略 indexes 仅改正文：安全路径只更新系统索引，原未知索引必须原样保留在库中
      await updateDatasetDataSystemIndexes({
        dataId: String(data._id),
        q: 'updated q only',
        model: embeddingModel
      });
      const rawAfterContentEdit = await connectionMongo.connection
        .collection('dataset_datas')
        .findOne({ _id: data._id });
      expect(rawAfterContentEdit?.q).toBe('updated q only');
      expect(rawAfterContentEdit?.indexes).toEqual(
        expect.arrayContaining([
          { type: 'futureIndex', dataId: 'future-1', text: 'future-text' },
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.default,
            text: 'updated q only'
          })
        ])
      );
    });

    it('rejects both content-only and explicit-indexes recovery when failed initial training chunk has unknown draftIndexes', async () => {
      const { data } = await createMongoData({
        q: 'failed draft chunk',
        indexes: []
      });
      await connectionMongo.connection.collection('dataset_datas').updateOne(
        { _id: data._id },
        {
          $set: {
            indexStatus: DatasetDataIndexStageEnum.index,
            indexError: true,
            indexErrorMsg: 'embedding failed',
            draftIndexes: [{ type: 'futureDraft', text: 'future-draft-text' }]
          }
        }
      );

      // 1. 省略 indexes 仅改正文恢复失败分块：禁止清除未知草稿和失败状态
      await expect(
        updateDatasetDataSystemIndexes({
          dataId: String(data._id),
          q: 'edited q',
          model: embeddingModel
        })
      ).rejects.toBe('Unsupported dataset data index type cannot be updated');

      // 2. 显式传空 indexes 数组恢复失败分块：同样禁止清除未知草稿和失败状态
      await expect(
        updateDatasetDataByIndexes({
          dataId: String(data._id),
          q: 'edited q',
          indexes: [],
          model: embeddingModel
        })
      ).rejects.toBe('Unsupported dataset data index type cannot be updated');

      expect(mockVectorInsert).not.toHaveBeenCalled();
      expect(mockVectorDelete).not.toHaveBeenCalled();
      const rawAfterReject = await connectionMongo.connection
        .collection('dataset_datas')
        .findOne({ _id: data._id });
      expect(rawAfterReject?.draftIndexes).toEqual([
        { type: 'futureDraft', text: 'future-draft-text' }
      ]);
      expect(rawAfterReject?.indexStatus).toBe(DatasetDataIndexStageEnum.index);
      expect(rawAfterReject?.indexError).toBe(true);
    });
  });

  describe('synonym transaction repo declarations', () => {
    it.each([true, false])(
      'declares DatasetSynonymRepoToken iff DATASET_SYNONYM_ENABLED is %s across all four write entrypoints',
      async (enabled) => {
        const { root, dataset, collection, data } = await createMongoData({
          q: 'repo declaration q',
          a: 'repo declaration a'
        });
        const capturedRepos: unknown[][] = [];
        const origRunInTransaction = dalTransaction.runInTransaction;
        const txSpy = vi
          .spyOn(dalTransaction, 'runInTransaction')
          .mockImplementation((fn, opts) => {
            capturedRepos.push([...((opts?.repos as unknown[]) ?? [])]);
            return origRunInTransaction(fn, opts);
          });

        const prevEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;
        Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: enabled });
        try {
          // 1. insertData (createDatasetData)
          capturedRepos.length = 0;
          await createDatasetData({
            teamId: root.teamId,
            tmbId: root.tmbId,
            datasetId: String(dataset._id),
            collectionId: String(collection._id),
            q: 'inserted synonym chunk',
            a: 'inserted answer',
            embeddingModel
          });
          expect(capturedRepos).toHaveLength(1);
          if (enabled) {
            expect(capturedRepos[0]).toContain(DatasetSynonymRepoToken);
          } else {
            expect(capturedRepos[0]).not.toContain(DatasetSynonymRepoToken);
          }

          // 2. updateData (updateDatasetDataByIndexes)
          capturedRepos.length = 0;
          await updateDatasetDataByIndexes({
            dataId: String(data._id),
            q: 'updated synonym chunk',
            a: 'updated answer',
            indexes: [
              {
                type: DatasetDataIndexTypeEnum.custom,
                text: 'custom index v2'
              }
            ],
            model: embeddingModel
          });
          expect(capturedRepos).toHaveLength(1);
          if (enabled) {
            expect(capturedRepos[0]).toContain(DatasetSynonymRepoToken);
          } else {
            expect(capturedRepos[0]).not.toContain(DatasetSynonymRepoToken);
          }

          // 3. rebuildIndexes (rebuildDatasetDataIndexes)
          capturedRepos.length = 0;
          await rebuildDatasetDataIndexes({
            dataId: String(data._id),
            model: embeddingModel
          });
          expect(capturedRepos).toHaveLength(1);
          if (enabled) {
            expect(capturedRepos[0]).toContain(DatasetSynonymRepoToken);
          } else {
            expect(capturedRepos[0]).not.toContain(DatasetSynonymRepoToken);
          }

          // 4. updateSystemIndexes (updateDatasetDataSystemIndexes)
          capturedRepos.length = 0;
          await updateDatasetDataSystemIndexes({
            dataId: String(data._id),
            q: 'system updated synonym chunk',
            model: embeddingModel
          });
          expect(capturedRepos).toHaveLength(1);
          if (enabled) {
            expect(capturedRepos[0]).toContain(DatasetSynonymRepoToken);
          } else {
            expect(capturedRepos[0]).not.toContain(DatasetSynonymRepoToken);
          }
        } finally {
          txSpy.mockRestore();
          Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: prevEnabled });
        }
      }
    );
  });

  describe('media chunk default index assembly', () => {
    it('stores pure body in q while assembling [mm:ss - mm:ss] title into default index and rebuilding when title changes', async () => {
      const { root, dataset, collection } = await createMongoData({
        q: 'seed chunk',
        a: ''
      });
      const datasetDataRepo = injectRepo(DatasetDataRepoToken);

      const { insertId } = await createDatasetData({
        teamId: root.teamId,
        tmbId: root.tmbId,
        datasetId: String(dataset._id),
        collectionId: String(collection._id),
        q: '纯正文内容，不包含时间前缀',
        a: '',
        metadata: {
          startSeconds: 65,
          endSeconds: 125,
          title: '初始章节标题'
        },
        embeddingModel
      });

      const created = await datasetDataRepo.findById({ id: insertId });
      expect(created?.q).toBe('纯正文内容，不包含时间前缀');
      expect(created?.metadata).toEqual({
        startSeconds: 65,
        endSeconds: 125,
        title: '初始章节标题'
      });
      const createdDefaultIndex = created?.indexes.find(
        (idx) => idx.type === DatasetDataIndexTypeEnum.default
      );
      expect(createdDefaultIndex?.text).toBe(
        '[01:05 - 02:05] 初始章节标题\n纯正文内容，不包含时间前缀'
      );

      const vectorInsertsBeforeTitleUpdate = mockVectorInsert.mock.calls.length;
      // Updating ONLY metadata.title without changing q must rebuild the default index text
      // while preserving pure body q and locked time bounds.
      await updateDatasetDataSystemIndexes({
        dataId: insertId,
        q: '纯正文内容，不包含时间前缀',
        a: '',
        metadata: {
          startSeconds: 65,
          endSeconds: 125,
          title: '修订后的章节标题'
        },
        model: embeddingModel
      });

      const updated = await datasetDataRepo.findById({ id: insertId });
      expect(updated?.q).toBe('纯正文内容，不包含时间前缀');
      expect(updated?.metadata).toEqual({
        startSeconds: 65,
        endSeconds: 125,
        title: '修订后的章节标题'
      });
      const updatedDefaultIndex = updated?.indexes.find(
        (idx) => idx.type === DatasetDataIndexTypeEnum.default
      );
      expect(updatedDefaultIndex?.text).toBe(
        '[01:05 - 02:05] 修订后的章节标题\n纯正文内容，不包含时间前缀'
      );
      expect(mockVectorInsert.mock.calls.length).toBeGreaterThan(vectorInsertsBeforeTitleUpdate);
      expect(mockGetVectors).toHaveBeenLastCalledWith(
        expect.objectContaining({
          inputs: [
            {
              input: '[01:05 - 02:05] 修订后的章节标题\n纯正文内容，不包含时间前缀',
              type: 'text'
            }
          ]
        })
      );
    });
  });
  describe('systemPageRange 失效判定（QA 拆分集合只改答案保留页码）', () => {
    const setCollectionTrainingType = async (collectionId: string, trainingType: string) => {
      await connectionMongo.connection
        .db!.collection('dataset_collections')
        .updateOne({ _id: new Types.ObjectId(collectionId) }, { $set: { trainingType } });
    };
    const setSystemPageRange = async (dataId: Types.ObjectId) => {
      await connectionMongo.connection
        .db!.collection('dataset_datas')
        .updateOne(
          { _id: dataId },
          { $set: { systemPageRange: { pageStart: 2, pageEnd: 2 }, metadata: { pageStart: 42 } } }
        );
    };
    const save =
      (kind: 'full' | 'system', dataId: Types.ObjectId) => (q: string, a: string) =>
        kind === 'full'
          ? updateDatasetDataByIndexes({
              dataId: String(dataId),
              q,
              a,
              model: embeddingModel,
              indexes: []
            })
          : updateDatasetDataSystemIndexes({ dataId: String(dataId), q, a, model: embeddingModel });

    it.each(['full', 'system'] as const)(
      '%s 保存：QA 只改答案保留 systemPageRange，改问题才清除',
      async (kind) => {
        const { collection, data } = await createMongoData();
        await setCollectionTrainingType(collection._id, 'qa');
        await setSystemPageRange(data._id);

        await save(kind, data._id)('old question', 'new answer');
        let saved = await findDatasetDataDocById(data._id);
        expect(saved).toMatchObject({ a: 'new answer' });
        expect(saved?.systemPageRange).toEqual({ pageStart: 2, pageEnd: 2 });
        expect(saved?.metadata).toEqual({ pageStart: 42 });

        await save(kind, data._id)('changed question', 'new answer');
        saved = await findDatasetDataDocById(data._id);
        expect(saved?.q).toBe('changed question');
        expect(saved?.systemPageRange).toBeUndefined();
        expect(saved?.metadata).toEqual({ pageStart: 42 });
      }
    );

    it.each(['full', 'system'] as const)(
      '%s 保存：普通分块改答案同样清掉 systemPageRange',
      async (kind) => {
        const { data } = await createMongoData();
        await setSystemPageRange(data._id);
        await save(kind, data._id)('old question', 'new answer');
        const saved = await findDatasetDataDocById(data._id);
        expect(saved?.systemPageRange).toBeUndefined();
      }
    );
  });

});
