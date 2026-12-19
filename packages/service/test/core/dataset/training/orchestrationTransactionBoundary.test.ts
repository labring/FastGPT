import { afterEach, describe, expect, it, vi } from 'vitest';
import * as dalContainer from '@fastgpt/dal/db/container';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { DatasetQaTrainingRepoToken } from '@fastgpt/dal/db/repos/datasetQaTraining/repo';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import { closeDbRuntime } from '@fastgpt/dal/db/runtime';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  ChunkSettingModeEnum,
  ChunkTriggerConfigTypeEnum,
  DataChunkSplitModeEnum,
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import {
  appendDatasetIndexTraining,
  appendDatasetQaTraining,
  ensureDatasetCollectionTraining,
  markDatasetDocumentRebuild,
  switchDatasetEmbeddingModel
} from '@fastgpt/service/core/dataset/training/orchestration';
import { getFakeUsers } from '@test/datas/users';
import { getModelTestDefaults } from '@test/modelCache';
import { spyOnRunInTransaction } from '@test/utils/dalTransactionSpy';

const restoreMongoRuntime = async () => {
  await closeDbRuntime();
  configureDalRuntime({ dialect: 'mongo' });
};

const withHybridRuntime = async (fn: () => Promise<void>) => {
  await closeDbRuntime();
  try {
    configureDalRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_training_boundary',
      requireLegacyMongo: true,
      transactionRunner: async ({ execute }) => execute({ engine: 'oceanbase-hybrid' })
    });
    await fn();
  } finally {
    await restoreMongoRuntime();
  }
};

const createSeedDatasetAndCollection = async () => {
  const { owner } = await getFakeUsers(1);
  const defaults = getModelTestDefaults();
  const teamId = String(owner.teamId);
  const tmbId = String(owner.tmbId);
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      teamId,
      tmbId,
      name: 'training-tx-boundary',
      agentModelId: defaults.llm!.modelId,
      vectorModelId: defaults.embedding!.modelId
    }
  });
  const datasetId = String(dataset._id);
  const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [
      {
        teamId,
        tmbId,
        datasetId,
        name: 'doc.txt',
        nameSortKey: buildDatasetCollectionNameSortKey('doc.txt'),
        type: DatasetCollectionTypeEnum.virtual,
        trainingType: DatasetCollectionDataProcessModeEnum.chunk,
        chunkSettingMode: ChunkSettingModeEnum.auto,
        chunkTriggerType: ChunkTriggerConfigTypeEnum.minSize,
        chunkSplitMode: DataChunkSplitModeEnum.size,
        chunkSize: 512,
        indexSize: 512,
        chunkSplitter: '',
        qaPrompt: ''
      }
    ]
  });
  const collectionId = String(collection._id);
  await injectRepo(DatasetDataRepoToken).createMany({
    items: [
      {
        teamId,
        tmbId,
        datasetId,
        collectionId,
        q: 'hello world',
        a: 'answer',
        chunkIndex: 0
      }
    ]
  });
  return {
    teamId,
    tmbId,
    datasetId,
    collectionId,
    vectorModelId: defaults.embedding!.modelId,
    nextVectorModelId: createEntityId(),
    agentModel: defaults.llm!
  };
};

describe('dataset training orchestration transaction dialect boundaries', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await restoreMongoRuntime();
  });

  it('declares full participating repos and fails closed before callback in hybrid mode across all 5 training entries', async () => {
    const seed = await createSeedDatasetAndCollection();
    const txSpy = spyOnRunInTransaction();

    await withHybridRuntime(async () => {
      await expect(
        ensureDatasetCollectionTraining({
          teamId: seed.teamId,
          tmbId: seed.tmbId,
          datasetId: seed.datasetId,
          collectionId: seed.collectionId,
          vectorModelId: seed.vectorModelId
        })
      ).rejects.toThrow(DbConfigurationError);

      await expect(
        appendDatasetIndexTraining({
          teamId: seed.teamId,
          tmbId: seed.tmbId,
          datasetId: seed.datasetId,
          collectionId: seed.collectionId,
          vectorModelId: seed.vectorModelId,
          data: [{ q: 'chunk 1' }]
        })
      ).rejects.toThrow(DbConfigurationError);

      await expect(
        appendDatasetQaTraining({
          teamId: seed.teamId,
          tmbId: seed.tmbId,
          datasetId: seed.datasetId,
          collectionId: seed.collectionId,
          vectorModelId: seed.vectorModelId,
          agentModel: seed.agentModel,
          data: [{ q: 'qa source 1' }]
        })
      ).rejects.toThrow(DbConfigurationError);

      await expect(
        markDatasetDocumentRebuild({
          teamId: seed.teamId,
          tmbId: seed.tmbId,
          datasetId: seed.datasetId,
          vectorModelId: seed.vectorModelId,
          indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending
        })
      ).rejects.toThrow(DbConfigurationError);

      await expect(
        switchDatasetEmbeddingModel({
          teamId: seed.teamId,
          tmbId: seed.tmbId,
          datasetId: seed.datasetId,
          vectorModelId: seed.nextVectorModelId,
          supportsImageEmbedding: false,
          computeModelIssues: () => []
        })
      ).rejects.toThrow(DbConfigurationError);
    });

    expect(txSpy.calls).toHaveLength(5);
    expect(txSpy.calls[0]?.repos).toEqual([
      DatasetCollectionRepoToken,
      UsageRepoToken,
      UsageItemRepoToken
    ]);
    expect(txSpy.calls[1]?.repos).toEqual([
      DatasetCollectionRepoToken,
      UsageRepoToken,
      UsageItemRepoToken,
      DatasetDataRepoToken
    ]);
    expect(txSpy.calls[2]?.repos).toEqual([
      DatasetCollectionRepoToken,
      UsageRepoToken,
      UsageItemRepoToken,
      DatasetQaTrainingRepoToken
    ]);
    expect(txSpy.calls[3]?.repos).toEqual([
      DatasetDataRepoToken,
      DatasetCollectionRepoToken,
      UsageRepoToken,
      UsageItemRepoToken
    ]);
    expect(txSpy.calls[4]?.repos).toEqual([
      DatasetRepoToken,
      DatasetCollectionRepoToken,
      DatasetDataRepoToken,
      DatasetQaTrainingRepoToken,
      UsageRepoToken,
      UsageItemRepoToken
    ]);
    expect(txSpy.calls.every((call) => call.callbackRan === false)).toBe(true);
  });

  it('preserves atomic rollback in pure Mongo mode for markDatasetDocumentRebuild and switchDatasetEmbeddingModel', async () => {
    const seed = await createSeedDatasetAndCollection();
    const collectionRepo = injectRepo(DatasetCollectionRepoToken);
    const datasetRepo = injectRepo(DatasetRepoToken);
    const origInjectRepo = dalContainer.injectRepo;
    let shouldFailBulkUpdate = true;

    vi.spyOn(dalContainer, 'injectRepo').mockImplementation(((token: unknown) => {
      const resolved = origInjectRepo(token as typeof DatasetCollectionRepoToken);
      if (token === DatasetCollectionRepoToken && shouldFailBulkUpdate) {
        return new Proxy(resolved, {
          get(target, prop, receiver) {
            if (prop === 'bulkUpdateTrainingForRebuild') {
              return async (params: Parameters<typeof target.bulkUpdateTrainingForRebuild>[0]) => {
                await target.bulkUpdateTrainingForRebuild(params);
                shouldFailBulkUpdate = false;
                throw new Error('forced rollback in dataset training tx');
              };
            }
            return Reflect.get(target, prop, receiver);
          }
        });
      }
      return resolved;
    }) as typeof dalContainer.injectRepo);

    await expect(
      markDatasetDocumentRebuild({
        teamId: seed.teamId,
        tmbId: seed.tmbId,
        datasetId: seed.datasetId,
        vectorModelId: seed.vectorModelId,
        indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending
      })
    ).rejects.toThrow('forced rollback in dataset training tx');

    const afterRebuildFail = await collectionRepo.findTrainingAdmissionById({
      id: seed.collectionId,
      teamId: seed.teamId,
      datasetId: seed.datasetId
    });
    expect(afterRebuildFail?.training).toBeUndefined();

    shouldFailBulkUpdate = true;
    await expect(
      switchDatasetEmbeddingModel({
        teamId: seed.teamId,
        tmbId: seed.tmbId,
        datasetId: seed.datasetId,
        vectorModelId: seed.nextVectorModelId,
        supportsImageEmbedding: false,
        computeModelIssues: () => []
      })
    ).rejects.toThrow('forced rollback in dataset training tx');

    const afterSwitchFail = await datasetRepo.findActiveForEmbeddingSwitch({
      teamId: seed.teamId,
      datasetId: seed.datasetId,
      excludeFolder: false,
      includeLegacyModelNames: true
    });
    expect(afterSwitchFail?.vectorModelId?.toString()).toBe(seed.vectorModelId);
  });
});
