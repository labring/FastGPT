import { runRebuild } from '@fastgpt/service/core/dataset/training/rebuild';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
// 同义词开关已接管实例配置（94ae033d7）：assertDatasetSynonymEnabled → isDatasetSynonymEnabled
// 读快照叶子 ?? serviceEnv。本文件通过改写 serviceEnv.DATASET_SYNONYM_ENABLED 驱动，
// 预置"域存在、叶子缺省"种子快照走兜底分支。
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

import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  DatasetSynonymMutationTypeEnum,
  DatasetSynonymSchemaVersion,
  type NormalizedSynonymMappingType
} from '@fastgpt/global/core/dataset/synonym';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { DatasetCollectionTagRepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTag/repo';
import { selectCoreOceanBaseDdls } from '#fastgpt/app/test/utils/hybridAuthOceanBaseFixture';
import {
  countDatasetDataDocs,
  findDatasetDataDocById,
  insertDatasetDataDoc,
  insertDatasetDataDocs,
  updateDatasetDataDocs
} from '@test/utils/datasetDataFixture';
import {
  datasetSynonymService,
  getDatasetSynonymMatcher,
  invalidateDatasetSynonymMatcherCache
} from '@fastgpt/service/core/dataset/synonym/service';
import { countLegacyDatasetTrainingDocs } from '@test/utils/legacyDatasetTrainingFixture';
import { serviceEnv } from '@fastgpt/service/env';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import {
  createHybridOceanBaseRuntime,
  withHybridOceanBaseMongoRuntime
} from '@test/utils/hybridOceanBaseMongoFixture';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));

const { mockAuthDataset, mockCreateTrainingUsages, mockEnqueue } = vi.hoisted(() => ({
  mockAuthDataset: vi.fn(),
  mockCreateTrainingUsages: vi.fn(),
  mockEnqueue: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDataset: mockAuthDataset
}));
vi.mock('@fastgpt/service/support/wallet/usage/controller', () => ({
  createTrainingUsages: mockCreateTrainingUsages
}));
vi.mock('@fastgpt/service/core/dataset/training/runtime', () => ({
  enqueueDatasetTrainingBatch: mockEnqueue
}));
vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => {
  const getModelData = (_ref: unknown, options?: { type?: string; vision?: boolean }) => {
    if (options?.vision) {
      return {
        modelId: '507f1f77bcf86cd799439022',
        name: 'VLM',
        model: 'vlm-model',
        config: { vision: true }
      };
    }
    if (options?.type === 'embedding') {
      return {
        modelId: '507f1f77bcf86cd799439021',
        name: 'Embedding',
        model: 'embedding',
        config: { maxToken: 8192 }
      };
    }
    return {
      modelId: '507f1f77bcf86cd799439023',
      name: 'Agent',
      model: 'agent-model',
      config: {}
    };
  };
  return {
    isImageEmbeddingModel: (model?: { config?: { vision?: boolean } }) => !!model?.config?.vision,
    getSystemModelHandle: async () => ({
      getModelData
    }),
    getTeamModelHandle: async () => ({
      getModelData
    })
  };
});

import { createDatasetSynonymMutation } from '@/service/core/dataset/synonym/mutation';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum
} from '@fastgpt/global/core/dataset/data/constants';
import { cleanupUnusedDatasetSynonymMappings } from '@fastgpt/service/core/dataset/synonym/controller';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { createNextHttpContext } from '@test/utils/httpFixture';

const teamId = new Types.ObjectId();
const tmbId = new Types.ObjectId();
const datasetId = new Types.ObjectId();
const collectionId = new Types.ObjectId();
const trainingUsageId = String(new Types.ObjectId());

const createMapping = (
  standardizedTerm = '退款',
  synonymTerm = '退钱'
): NormalizedSynonymMappingType => ({
  standardizedTerm,
  normalizedStandardizedTerm: standardizedTerm.toLowerCase(),
  synonymTerms: [synonymTerm],
  normalizedSynonymTerms: [synonymTerm.toLowerCase()],
  allTerms: `${standardizedTerm} ${synonymTerm}`,
  fingerprint: `${standardizedTerm}:${synonymTerm}`,
  sourceRows: [1]
});

const synonymHybridTables = [
  'datasets',
  'dataset_ancestors',
  'dataset_collections',
  'dataset_collection_tag_values',
  'dataset_datas',
  'dataset_data_indexes',
  'dataset_qa_trainings',
  'dataset_synonyms',
  'dataset_synonym_mappings',
  'usages',
  'usage_items',
  'vector_tasks'
] as const;
const synonymHybridRuntime = createHybridOceanBaseRuntime({
  tables: synonymHybridTables,
  ddls: selectCoreOceanBaseDdls(synonymHybridTables)
});

describe('createDatasetSynonymMutation', () => {
  beforeAll(async () => {
    await synonymHybridRuntime.setup();
    // 该套件执行真实事务，先等相关集合和索引建完，避免首个事务与后台建索引争锁。
    await Promise.all([
      injectRepo(DatasetRepoToken).findById({ id: String(datasetId) }),
      injectRepo(DatasetCollectionRepoToken).findById({ id: String(collectionId) }),
      injectRepo(DatasetDataRepoToken).findById({ id: String(datasetId) }),
      datasetSynonymService.getConfig({ teamId: String(teamId), datasetId: String(datasetId) }),
      datasetSynonymService.countMappings({
        teamId: String(teamId),
        datasetId: String(datasetId)
      })
    ]);
  });

  afterAll(async () => {
    await synonymHybridRuntime.teardown();
  });

  beforeEach(async () => {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
    vi.clearAllMocks();
    invalidateDatasetSynonymMatcherCache({ teamId: String(teamId), datasetId: String(datasetId) });
    getSystemInstanceConfig().performance.dataset.documentMaxProcess = 1;
    mockAuthDataset.mockResolvedValue({
      teamId: String(teamId),
      tmbId: String(tmbId),
      dataset: { name: 'Dataset', vectorModel: 'embedding', vlmModel: 'vlm-model' }
    });
    mockCreateTrainingUsages.mockReset();
    mockCreateTrainingUsages.mockResolvedValue([trainingUsageId]);
    await injectRepo(DatasetRepoToken).create({
      data: {
        _id: String(datasetId),
        teamId: String(teamId),
        tmbId: String(tmbId),
        name: 'Dataset',
        vectorModel: 'embedding',
        agentModel: 'agent-model'
      }
    });
    await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          _id: String(collectionId),
          teamId: String(teamId),
          tmbId: String(tmbId),
          datasetId: String(datasetId),
          name: 'Collection',
          nameSortKey: buildDatasetCollectionNameSortKey('Collection'),
          type: DatasetCollectionTypeEnum.file
        }
      ]
    });
  });

  it('marks every indexed chunk for one document job and leaves first-time indexing alone', async () => {
    const datas = await insertDatasetDataDocs(
      Array.from({ length: 7 }, (_, i) => ({
        teamId,
        tmbId,
        datasetId,
        collectionId,
        q: `original-${i}`,
        a: '',
        indexes: [],
        indexStatus:
          i === 6 ? DatasetDataIndexStatusEnum.indexing : DatasetDataIndexStatusEnum.indexed
      }))
    );
    const result = await createDatasetSynonymMutation({
      req: createNextHttpContext({ url: '/api/core/dataset/synonym/upload' }).req,
      datasetId: String(datasetId),
      mappings: [createMapping()],
      fileName: 'all.csv',
      size: 10,
      type: DatasetSynonymMutationTypeEnum.upload
    });
    expect(result.affectedDataCount).toBe(6);
    expect(
      await countDatasetDataDocs({
        datasetId,
        indexStatus: DatasetDataIndexStageEnum.rebuildSynonymPending
      })
    ).toBe(6);
    expect(await countLegacyDatasetTrainingDocs({ datasetId })).toBe(0);
    expect(mockEnqueue).toHaveBeenCalledOnce();
    expect(mockEnqueue).toHaveBeenCalledWith({
      teamId: String(teamId),
      collectionIds: [String(collectionId)]
    });
    expect(await findDatasetDataDocById(datas[6]._id)).toMatchObject({
      indexStatus: DatasetDataIndexStatusEnum.indexing,
      q: 'original-6',
      a: '',
      indexes: []
    });
  });

  it('atomically activates mappings and opens a billed document rebuild', async () => {
    const data = await insertDatasetDataDoc({
      teamId,
      tmbId,
      datasetId,
      collectionId,
      q: '不包含同义词的数据也参与全量重建',
      imageId: 'dataset/team/image.png',
      indexes: [
        {
          type: 'imageEmbedding',
          text: 'dataset/team/image.png',
          dataId: 'image_vector_id'
        }
      ]
    });

    const result = await createDatasetSynonymMutation({
      req: createNextHttpContext({ url: '/api/core/dataset/synonym/upload' }).req,
      datasetId: String(datasetId),
      mappings: [createMapping()],
      fileName: '../synonyms.csv',
      size: 10,
      type: DatasetSynonymMutationTypeEnum.upload
    });

    await expect(
      datasetSynonymService.getConfig({ teamId: String(teamId), datasetId: String(datasetId) })
    ).resolves.toMatchObject({
      enabled: true,
      version: 1,
      fileName: 'synonyms.csv',
      schemaVersion: DatasetSynonymSchemaVersion
    });
    await expect(
      datasetSynonymService.getMappings({
        teamId: String(teamId),
        datasetId: String(datasetId),
        fileVersion: 1
      })
    ).resolves.toMatchObject([{ fileVersion: 1 }]);
    await expect(findDatasetDataDocById(data._id)).resolves.toMatchObject({
      indexStatus: DatasetDataIndexStageEnum.rebuildSynonymPending
    });
    await expect(
      injectRepo(DatasetCollectionRepoToken).findById({ id: String(collectionId) })
    ).resolves.toMatchObject({
      training: { status: 'active', usageId: trainingUsageId }
    });
    expect(mockCreateTrainingUsages).toHaveBeenCalledWith(
      expect.objectContaining({
        vectorModelId: '507f1f77bcf86cd799439021',
        bills: [{ appName: 'Collection', trainingCollectionId: String(collectionId) }]
      }),
      expect.anything()
    );
    expect(result.affectedDataCount).toBe(1);
  });

  it.each(['null', 'missing'] as const)(
    'allows initial upload when legacy dataset_synonyms config has %s enabled',
    async (variant) => {
      const db = connectionMongo.connection.db;
      if (!db) {
        throw new Error('MongoDB test connection is not ready');
      }

      const legacySynonymId = new Types.ObjectId();
      await db.collection('dataset_synonyms').insertOne({
        _id: legacySynonymId,
        teamId,
        datasetId,
        version: 1,
        ...(variant === 'null' ? { enabled: null } : {}),
        updateTime: new Date('2026-01-01T00:00:00.000Z')
      });

      await createDatasetSynonymMutation({
        req: createNextHttpContext({ url: '/api/core/dataset/synonym/upload' }).req,
        datasetId: String(datasetId),
        mappings: [createMapping()],
        fileName: 'synonyms.csv',
        size: 12,
        type: DatasetSynonymMutationTypeEnum.upload
      });

      await expect(
        datasetSynonymService.getConfig({ teamId: String(teamId), datasetId: String(datasetId) })
      ).resolves.toMatchObject({
        _id: String(legacySynonymId),
        enabled: true,
        version: 2
      });
    }
  );

  it.each([true, false])(
    'retains the old snapshot only while data references it (hasData=%s)',
    async (hasData) => {
      const synonym = await datasetSynonymService.createConfig({
        data: {
          teamId: String(teamId),
          datasetId: String(datasetId),
          version: 1,
          enabled: true,
          schemaVersion: DatasetSynonymSchemaVersion
        }
      });
      await datasetSynonymService.createMappings({
        items: [
          {
            teamId: String(teamId),
            datasetId: String(datasetId),
            synonymFileId: synonym._id,
            fileVersion: 1,
            ...createMapping('旧标准词', '旧同义词')
          }
        ]
      });
      if (hasData) {
        await insertDatasetDataDoc({
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: '旧同义词',
          indexes: [],
          synonymVersion: 1
        });
      }

      const result = await createDatasetSynonymMutation({
        req: createNextHttpContext({ url: '/api/core/dataset/synonym/upload' }).req,
        datasetId: String(datasetId),
        mappings: [createMapping('新标准词', '新同义词')],
        fileName: 'new.csv',
        size: 20,
        expectedSynonymId: synonym._id,
        expectedFileVersion: 1,
        type: DatasetSynonymMutationTypeEnum.update
      });

      expect(result.fileVersion).toBe(2);
      await expect(
        datasetSynonymService.countMappings({
          teamId: String(teamId),
          datasetId: String(datasetId)
        })
      ).resolves.toBe(hasData ? 2 : 1);
      await expect(
        datasetSynonymService.getMappings({
          teamId: String(teamId),
          datasetId: String(datasetId),
          fileVersion: 2
        })
      ).resolves.toMatchObject([
        {
          fileVersion: 2,
          standardizedTerm: '新标准词'
        }
      ]);
      const context = { teamId: String(teamId), datasetId: String(datasetId) };
      if (hasData) {
        // 失败数据也需要保留旧快照用于手动重试，不能按 training 是否为空回收。
        await updateDatasetDataDocs(
          { datasetId },
          { $set: { indexStatus: DatasetDataIndexStatusEnum.rebuildSynonymFailed } }
        );
        await cleanupUnusedDatasetSynonymMappings(context);
        expect((await getDatasetSynonymMatcher({ ...context, fileVersion: 1 })).hasMappings).toBe(
          true
        );
        await updateDatasetDataDocs(
          { datasetId },
          { $set: { synonymVersion: 2, indexStatus: DatasetDataIndexStatusEnum.indexed } }
        );
        await cleanupUnusedDatasetSynonymMappings(context);
        expect((await getDatasetSynonymMatcher({ ...context, fileVersion: 1 })).hasMappings).toBe(
          false
        );
        await expect(
          datasetSynonymService.countMappings({
            teamId: String(teamId),
            datasetId: String(datasetId)
          })
        ).resolves.toBe(1);
      }
    }
  );

  it('disables the dictionary but keeps its snapshot until all data is rebuilt', async () => {
    const synonym = await datasetSynonymService.createConfig({
      data: {
        teamId: String(teamId),
        datasetId: String(datasetId),
        version: 1,
        enabled: true,
        schemaVersion: DatasetSynonymSchemaVersion
      }
    });
    await datasetSynonymService.createMappings({
      items: [
        {
          teamId: String(teamId),
          datasetId: String(datasetId),
          synonymFileId: synonym._id,
          fileVersion: 1,
          ...createMapping()
        }
      ]
    });
    await insertDatasetDataDoc({
      teamId,
      tmbId,
      datasetId,
      collectionId,
      q: '退钱',
      indexes: [],
      synonymVersion: 1
    });

    await createDatasetSynonymMutation({
      req: createNextHttpContext({ url: '/api/core/dataset/synonym/upload' }).req,
      datasetId: String(datasetId),
      mappings: [],
      fileName: '',
      size: 0,
      expectedSynonymId: synonym._id,
      expectedFileVersion: 1,
      type: DatasetSynonymMutationTypeEnum.delete
    });

    await expect(datasetSynonymService.getConfigById({ id: synonym._id })).resolves.toMatchObject({
      enabled: false,
      version: 2,
      emptyVersions: [2]
    });
    await expect(
      datasetSynonymService.countMappings({ teamId: String(teamId), datasetId: String(datasetId) })
    ).resolves.toBe(1);
    await updateDatasetDataDocs({ datasetId }, { $set: { synonymVersion: 2 } });
    await cleanupUnusedDatasetSynonymMappings({
      teamId: String(teamId),
      datasetId: String(datasetId)
    });
    await expect(
      datasetSynonymService.countMappings({ teamId: String(teamId), datasetId: String(datasetId) })
    ).resolves.toBe(0);
    // 当前空版本仍被数据引用，必须保留，供下一次上传做差量比较。
    await expect(datasetSynonymService.getConfigById({ id: synonym._id })).resolves.toMatchObject({
      emptyVersions: [2]
    });
  });

  it('rejects updates while the existing rebuild queue is busy', async () => {
    const synonym = await datasetSynonymService.createConfig({
      data: {
        teamId: String(teamId),
        datasetId: String(datasetId),
        version: 1,
        enabled: true,
        schemaVersion: DatasetSynonymSchemaVersion
      }
    });
    await insertDatasetDataDoc({
      teamId,
      tmbId,
      datasetId,
      collectionId,
      q: 'pending',
      indexes: [],
      indexStatus: 'rebuildIndexPending'
    });

    const busyMutation = createDatasetSynonymMutation({
      req: createNextHttpContext({ url: '/api/core/dataset/synonym/upload' }).req,
      datasetId: String(datasetId),
      mappings: [],
      fileName: '',
      size: 0,
      expectedSynonymId: String(synonym._id),
      expectedFileVersion: 1,
      type: DatasetSynonymMutationTypeEnum.delete
    });
    await expect(busyMutation).rejects.toBeInstanceOf(ApiHttpError);
    await expect(busyMutation).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('知识库正在训练或者重建中')
    });
    expect(mockCreateTrainingUsages).not.toHaveBeenCalled();
  });

  it('rolls back mappings, config and data markers when the transaction fails', async () => {
    const data = await insertDatasetDataDoc({
      teamId,
      tmbId,
      datasetId,
      collectionId,
      q: 'original',
      indexes: []
    });
    const duplicateMappings = [createMapping(), createMapping()];

    await expect(
      createDatasetSynonymMutation({
        req: createNextHttpContext({ url: '/api/core/dataset/synonym/upload' }).req,
        datasetId: String(datasetId),
        mappings: duplicateMappings,
        fileName: 'synonyms.csv',
        size: 10,
        type: DatasetSynonymMutationTypeEnum.upload
      })
    ).rejects.toThrow();

    await expect(
      datasetSynonymService.getConfig({ teamId: String(teamId), datasetId: String(datasetId) })
    ).resolves.toBeNull();
    await expect(
      datasetSynonymService.countMappings({ teamId: String(teamId), datasetId: String(datasetId) })
    ).resolves.toBe(0);
    await expect(findDatasetDataDocById(data._id)).resolves.not.toHaveProperty('rebuilding');
  });

  it('keeps the registered matcher and resumes the rolled back billing page exactly once', async () => {
    const data = await insertDatasetDataDoc({
      teamId,
      tmbId,
      datasetId,
      collectionId,
      q: 'original',
      indexes: []
    });
    mockCreateTrainingUsages.mockRejectedValueOnce(new Error('training billing failed'));

    await expect(
      createDatasetSynonymMutation({
        req: createNextHttpContext({ url: '/api/core/dataset/synonym/upload' }).req,
        datasetId: String(datasetId),
        mappings: [createMapping()],
        fileName: 'synonyms.csv',
        size: 10,
        type: DatasetSynonymMutationTypeEnum.upload
      })
    ).rejects.toThrow('training billing failed');

    const config = await datasetSynonymService.getConfig({
      teamId: String(teamId),
      datasetId: String(datasetId)
    });
    expect(config).toMatchObject({ version: 1 });
    await expect(
      datasetSynonymService.countMappings({ teamId: String(teamId), datasetId: String(datasetId) })
    ).resolves.toBe(1);
    await expect(countLegacyDatasetTrainingDocs({ datasetId })).resolves.toBe(0);
    expect(mockEnqueue).not.toHaveBeenCalled();
    await expect(findDatasetDataDocById(data._id)).resolves.not.toHaveProperty('indexStatus');
    const scope = { teamId: String(teamId), datasetId: String(datasetId) };
    const repo = injectRepo(DatasetRepoToken);
    const task = await repo.findRebuildTask(scope);
    if (!task) throw new Error('expected persisted rebuild');
    expect(task).toMatchObject({ kind: 'synonym', synonymVersion: 1, step: 0 });
    const activate = vi.spyOn(datasetSynonymService, 'activateVersion');
    const write = vi.spyOn(datasetSynonymService, 'createMappings');
    try {
      await expect(
        createDatasetSynonymMutation({
          req: createNextHttpContext({ url: '/api/core/dataset/synonym/upload' }).req,
          datasetId: scope.datasetId,
          mappings: [createMapping('新词', '同义词')],
          fileName: 'new.csv',
          size: 10,
          expectedSynonymId: config!._id,
          expectedFileVersion: 1,
          type: DatasetSynonymMutationTypeEnum.update
        })
      ).rejects.toThrow('知识库正在训练或者重建中');
      expect(activate).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    } finally {
      activate.mockRestore();
      write.mockRestore();
    }
    await expect(runRebuild({ scope, task })).resolves.toBe(1);
    await expect(repo.findRebuildTask(scope)).resolves.toBeUndefined();
    expect(mockEnqueue).toHaveBeenCalledTimes(1);
    await expect(findDatasetDataDocById(data._id)).resolves.toMatchObject({
      indexStatus: 'rebuildSynonymPending'
    });
  });

  it.each([
    { label: 'distinct terms', terms: ['term-a', 'term-b'] as const },
    { label: 'identical standardized term', terms: ['same-term', 'same-term'] as const }
  ])(
    'allows only one concurrent upload to activate a mapping snapshot ($label)',
    async ({ terms }) => {
      const createMutation = (term: string) =>
        createDatasetSynonymMutation({
          req: createNextHttpContext({ url: '/api/core/dataset/synonym/upload' }).req,
          datasetId: String(datasetId),
          mappings: [createMapping(term, `${term}-alias`)],
          fileName: 'synonyms.csv',
          size: 10,
          type: DatasetSynonymMutationTypeEnum.upload
        });

      const results = await Promise.allSettled([
        createMutation(terms[0]),
        createMutation(terms[1])
      ]);

      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      );
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(ApiHttpError);
      expect(rejected[0].reason).toMatchObject({
        statusCode: 409,
        message: '同义词配置已变化，请刷新页面后重试'
      });
      const config = await datasetSynonymService.getConfig({
        teamId: String(teamId),
        datasetId: String(datasetId)
      });
      expect(config).not.toBeNull();
      const mappings = await datasetSynonymService.getMappings({
        teamId: String(teamId),
        datasetId: String(datasetId),
        fileVersion: config!.version
      });
      expect(mappings).toHaveLength(1);
      expect(mappings[0].synonymFileId).toBe(config?._id);
    }
  );

  it('routes synonym upload into OceanBase in hybrid mode and leaves companion Mongo untouched when dataset is missing', async () => {
    const data = await insertDatasetDataDoc({
      teamId,
      tmbId,
      datasetId,
      collectionId,
      q: 'original',
      indexes: []
    });

    await withHybridOceanBaseMongoRuntime(
      async ({ oceanBaseTxSpy, mongoStartSessionSpy, hasCallbackExecuted }) => {
        const missingDatasetMutation = createDatasetSynonymMutation({
          req: createNextHttpContext({ url: '/api/core/dataset/synonym/upload' }).req,
          datasetId: String(datasetId),
          mappings: [createMapping('mixed-term', 'mixed-alias')],
          fileName: 'mixed.csv',
          size: 12,
          type: DatasetSynonymMutationTypeEnum.upload
        });
        await expect(missingDatasetMutation).rejects.toBeInstanceOf(ApiHttpError);
        await expect(missingDatasetMutation).rejects.toMatchObject({
          statusCode: 404,
          message: 'Dataset not found'
        });

        expect(oceanBaseTxSpy).toHaveBeenCalledTimes(1);
        expect(hasCallbackExecuted()).toBe(true);
        expect(mongoStartSessionSpy).not.toHaveBeenCalled();
        expect(mockCreateTrainingUsages).not.toHaveBeenCalled();
        expect(mockEnqueue).not.toHaveBeenCalled();
      }
    );

    expect(
      await datasetSynonymService.getConfig({
        teamId: String(teamId),
        datasetId: String(datasetId)
      })
    ).toBeNull();
    expect(
      await datasetSynonymService.countMappings({
        teamId: String(teamId),
        datasetId: String(datasetId)
      })
    ).toBe(0);
    expect(await findDatasetDataDocById(data._id)).not.toHaveProperty('indexStatus');
  });

  it('fails closed before callback when a transaction mixes OceanBase-capable and Mongo-only repositories', async () => {
    await withHybridOceanBaseMongoRuntime(
      async ({ oceanBaseTxSpy, mongoStartSessionSpy, hasCallbackExecuted }) => {
        await expect(
          dalTransaction.runInTransaction(async () => 'should-not-run', {
            repos: [DatasetDataRepoToken, DatasetCollectionTagRepoToken]
          })
        ).rejects.toSatisfy(
          (error: unknown) =>
            error instanceof DbConfigurationError &&
            error.message.includes('Cannot mix oceanbase-capable and mongo-only repositories')
        );

        expect(hasCallbackExecuted()).toBe(false);
        expect(oceanBaseTxSpy).not.toHaveBeenCalled();
        expect(mongoStartSessionSpy).not.toHaveBeenCalled();
      }
    );
  });

  it.runIf(Boolean(process.env.FASTGPT_TEST_OCEANBASE_URI?.trim()))(
    'commits synonym upload and rebuild registration on real OceanBase without writing companion Mongo',
    async () => {
      const mongoData = await insertDatasetDataDoc({
        teamId,
        tmbId,
        datasetId,
        collectionId,
        q: 'companion-mongo-chunk',
        indexes: [],
        indexStatus: DatasetDataIndexStatusEnum.indexed
      });
      const obDataId = String(new Types.ObjectId());
      const mongoStartSessionSpy = vi.spyOn(connectionMongo, 'startSession');

      try {
        await synonymHybridRuntime.withHybridRuntime(async ({ isRealOceanBase }) => {
          expect(isRealOceanBase).toBe(true);
          await injectRepo(DatasetRepoToken).create({
            data: {
              _id: String(datasetId),
              teamId: String(teamId),
              tmbId: String(tmbId),
              name: 'OB Dataset',
              vectorModel: 'embedding',
              agentModel: 'agent-model'
            }
          });
          await injectRepo(DatasetCollectionRepoToken).createMany({
            items: [
              {
                _id: String(collectionId),
                teamId: String(teamId),
                tmbId: String(tmbId),
                datasetId: String(datasetId),
                name: 'OB Collection',
                nameSortKey: buildDatasetCollectionNameSortKey('OB Collection'),
                type: DatasetCollectionTypeEnum.file
              }
            ]
          });
          await injectRepo(DatasetDataRepoToken).createMany({
            items: [
              {
                _id: obDataId,
                teamId: String(teamId),
                tmbId: String(tmbId),
                datasetId: String(datasetId),
                collectionId: String(collectionId),
                q: 'ob-original',
                a: '',
                indexes: [],
                indexStatus: DatasetDataIndexStatusEnum.indexed
              }
            ]
          });

          const result = await createDatasetSynonymMutation({
            req: createNextHttpContext({ url: '/api/core/dataset/synonym/upload' }).req,
            datasetId: String(datasetId),
            mappings: [createMapping('ob-term', 'ob-alias')],
            fileName: 'ob.csv',
            size: 16,
            type: DatasetSynonymMutationTypeEnum.upload
          });

          expect(result.fileVersion).toBe(1);
          expect(result.affectedDataCount).toBe(1);
          expect(mockCreateTrainingUsages).toHaveBeenCalledTimes(1);
          expect(mockEnqueue).toHaveBeenCalledExactlyOnceWith({
            teamId: String(teamId),
            collectionIds: [String(collectionId)]
          });
          expect(mongoStartSessionSpy).not.toHaveBeenCalled();

          const obConfig = await datasetSynonymService.getConfig({
            teamId: String(teamId),
            datasetId: String(datasetId)
          });
          expect(obConfig?.version).toBe(1);
          expect(
            await datasetSynonymService.countMappings({
              teamId: String(teamId),
              datasetId: String(datasetId)
            })
          ).toBe(1);
          const obChunk = await injectRepo(DatasetDataRepoToken).findById({ id: obDataId });
          expect(obChunk?.indexStatus).toBe(DatasetDataIndexStageEnum.rebuildSynonymPending);
        });
      } finally {
        mongoStartSessionSpy.mockRestore();
      }

      expect(
        await datasetSynonymService.getConfig({
          teamId: String(teamId),
          datasetId: String(datasetId)
        })
      ).toBeNull();
      expect(
        await datasetSynonymService.countMappings({
          teamId: String(teamId),
          datasetId: String(datasetId)
        })
      ).toBe(0);
      expect(await findDatasetDataDocById(mongoData._id)).toMatchObject({
        indexStatus: DatasetDataIndexStatusEnum.indexed
      });
    }
  );
});
