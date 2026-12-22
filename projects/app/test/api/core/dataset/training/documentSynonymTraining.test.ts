import detailHandler from '@/pages/api/core/dataset/collection/detail';
import uploadHandler from '@/pages/api/core/dataset/synonym/upload';
import {
  initDatasetTrainingWorker,
  reconcileDatasetTraining
} from '@/service/core/dataset/training/documentWorker';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { collectionUpdateMQService } from '@fastgpt/dal/redis/bullmq/services/collectionUpdate';
import { datasetTrainingMQService } from '@fastgpt/dal/redis/bullmq/services/datasetTraining';
import {
  CollectionTrainingStatusEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  DatasetDataIndexStatusEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { findDatasetDataDocById, insertDatasetDataDoc } from '@test/utils/datasetDataFixture';
import { datasetSynonymService } from '@fastgpt/service/core/dataset/synonym/service';
import { datasetQaTrainingService } from '@fastgpt/service/core/dataset/training/qaService';
import { serviceEnv } from '@fastgpt/service/env';
import { createDatasetCollectionFixture } from '@test/datas/dataset';
import { countLegacyDatasetTrainingDocs } from '@test/utils/legacyDatasetTrainingFixture';
import { mockGetVectors } from '@test/mocks/core/ai/embedding';
import { getModelTestDefaults } from '@test/modelCache';
import { Call } from '@test/utils/request';
import { expect, it, vi } from 'vitest';
import { openTrainingQueue } from '../../../../utils/datasetTrainingQueue';

vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));

it('reclaims the old synonym version on reconciliation while a QA error remains', async () => {
  const previousSynonymEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;
  Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
  try {
    const { collection, scope } = await createDatasetCollectionFixture();
    const { teamId, datasetId, collectionId } = scope;
    const config = await datasetSynonymService.createConfig({
      data: { teamId: String(teamId), datasetId: String(datasetId), version: 2 }
    });
    await datasetSynonymService.createMappings({
      items: [
        {
          teamId: String(teamId),
          datasetId: String(datasetId),
          synonymFileId: config._id,
          fileVersion: 1,
          standardizedTerm: '退款',
          normalizedStandardizedTerm: '退款',
          synonymTerms: ['退钱'],
          normalizedSynonymTerms: ['退钱'],
          allTerms: '退款 退钱',
          fingerprint: 'old-version'
        }
      ]
    });
    await insertDatasetDataDoc({ ...scope, q: '如何退钱', synonymVersion: 2 });
    const [failedQa] = await datasetQaTrainingService.createMany({
      items: [
        {
          teamId: String(scope.teamId),
          tmbId: String(scope.tmbId),
          datasetId: String(scope.datasetId),
          collectionId: String(scope.collectionId),
          q: '未完成的问答',
          status: 'error'
        }
      ]
    });
    const training = { status: 'active', revision: 1, usageId: String(new Types.ObjectId()) };
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne({ _id: new Types.ObjectId(collection._id) }, { $set: { training } });

    await reconcileDatasetTraining(collectionId);

    await expect(
      datasetSynonymService.getMappings({
        teamId: String(teamId),
        datasetId: String(datasetId),
        fileVersion: 1
      })
    ).resolves.toEqual([]);
    expect(await datasetQaTrainingService.exists({ id: failedQa._id })).toBe(true);
    expect(
      (await injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId }))?.training
    ).toMatchObject({
      status: 'active',
      usageId: training.usageId
    });
  } finally {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: previousSynonymEnabled });
  }
});

const redisUrl = process.env.FASTGPT_TEST_REDIS_URL;

it.skipIf(!redisUrl)('rebuilds changed indexes after a legacy synonym failure', async () => {
  const redis = await openTrainingQueue(redisUrl);
  mockGetVectors.mockClear();
  const previousSynonymEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;
  Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });

  try {
    const { root, scope } = await createDatasetCollectionFixture();
    const { llm, embedding } = getModelTestDefaults();
    if (!llm || !embedding) throw new Error('Default test models are not initialized');
    await injectRepo(DatasetRepoToken).updateEmbeddingModel({
      teamId: scope.teamId,
      datasetId: scope.datasetId,
      vectorModelId: embedding.modelId
    });
    await injectRepo(DatasetRepoToken).updateConfigById({
      id: scope.datasetId,
      data: { agentModelId: llm.modelId }
    });
    const data = await insertDatasetDataDoc({
      ...scope,
      q: '如何退钱',
      indexStatus: DatasetDataIndexStatusEnum.rebuildSynonymFailed,
      synonymVersion: 0,
      indexes: [
        { type: DatasetDataIndexTypeEnum.custom, text: '如何退钱', dataId: 'old-refund-vector' },
        { type: DatasetDataIndexTypeEnum.custom, text: '营业时间', dataId: 'unchanged-vector' }
      ]
    });
    const detail = () => Call(detailHandler, { auth: root, query: { id: scope.collectionId } });

    expect(
      await Call(uploadHandler, {
        auth: root,
        body: {
          datasetId: scope.datasetId,
          mappings: [{ standardizedTerm: '退款', synonymTerms: ['退钱'] }]
        }
      })
    ).toMatchObject({ code: 200, data: { affectedDataCount: 1, fileVersion: 1 } });
    expect(await detail()).toMatchObject({
      code: 200,
      data: {
        slowestTrainingMode: TrainingModeEnum.rebuildSynonym,
        slowestTrainingStatus: CollectionTrainingStatusEnum.running
      }
    });
    const queue = datasetTrainingMQService.getQueue();
    const collectionUpdates = collectionUpdateMQService.getQueue();
    expect(
      (await queue.getJobs(['waiting', 'prioritized', 'active']))
        .filter(({ data }) => data.collectionId === scope.collectionId)
        .map(({ data }) => data)
    ).toEqual([{ collectionId: scope.collectionId }]);
    expect(await countLegacyDatasetTrainingDocs({ collectionId: scope.collectionId })).toBe(0);

    await initDatasetTrainingWorker();
    await vi.waitFor(
      async () => {
        expect(await detail()).toMatchObject({
          code: 200,
          data: {
            finalErrorAmount: 0,
            slowestTrainingStatus: CollectionTrainingStatusEnum.ready
          }
        });
        expect(
          (await queue.getDeduplicationJobId(scope.collectionId)) ?? undefined
        ).toBeUndefined();
        expect(
          (await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId }))
            ?.training
        ).toBeUndefined();
        expect(await collectionUpdates.getJobs(['delayed', 'waiting'])).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              data: expect.objectContaining({ collectionId: scope.collectionId })
            })
          ])
        );
      },
      { timeout: 10_000 }
    );
    expect(mockGetVectors).toHaveBeenCalledOnce();
    expect(mockGetVectors).toHaveBeenCalledWith(
      expect.objectContaining({ inputs: [{ type: 'text', input: '如何退款' }] })
    );
    const indexed = await findDatasetDataDocById(data._id);
    expect(indexed).toMatchObject({
      synonymVersion: 1,
      indexes: [
        { text: '如何退钱', dataId: expect.any(String) },
        { text: '营业时间', dataId: 'unchanged-vector' }
      ]
    });
    expect(indexed?.indexStatus).toBeUndefined();
    expect(indexed?.indexes?.[0].dataId).not.toBe('old-refund-vector');
    expect(
      await connectionMongo.connection.db
        ?.collection('usages')
        .countDocuments({ teamId: new Types.ObjectId(scope.teamId) })
    ).toBe(1);
  } finally {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: previousSynonymEnabled });
    await redis.close();
  }
});

it('fails closed before callback in mixed mode after OB-19 regardless of synonym flag', async () => {
  const previousSynonymEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;
  const origRunInTransaction = dalTransaction.runInTransaction;
  let mockCollectionRow: Record<string, unknown> = {};
  let mockDatasetRow: Record<string, unknown> = {};
  const mockOb = createMockOceanBaseKysely((compiled) => {
    if (compiled.sql.includes('`dataset_collections`')) {
      return { rows: [mockCollectionRow] };
    }
    if (compiled.sql.includes('`datasets`')) {
      return { rows: [mockDatasetRow] };
    }
    return { rows: [] };
  });
  const oceanBaseTxSpy = vi.fn(async ({ execute }) => execute(mockOb.db));

  try {
    const { collection, scope } = await createDatasetCollectionFixture();
    const training = { status: 'active', revision: 1, usageId: String(new Types.ObjectId()) };
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne({ _id: new Types.ObjectId(collection._id) }, { $set: { training } });
    mockCollectionRow = {
      _id: String(collection._id),
      team_id: String(scope.teamId),
      dataset_id: String(scope.datasetId),
      training_status: 'active',
      training_paused_at: null,
      training_revision: 1,
      training_run_id: null,
      training_usage_id: training.usageId,
      training_parse_status: null,
      training_parse_run_id: null,
      training_parse_clear_before_promote: null,
      training_parse_next_promote_seq: null,
      training_parse_raw_text_s3_key: null,
      training_json: JSON.stringify(training)
    };
    mockDatasetRow = {
      _id: String(scope.datasetId),
      parent_id: null,
      ancestor_ids_json: JSON.stringify([]),
      user_id: null,
      team_id: String(scope.teamId),
      tmb_id: String(scope.tmbId),
      type: 'dataset',
      avatar: null,
      name: 'reconcile-dataset',
      intro: '',
      create_time: new Date(),
      update_time: new Date(),
      vector_model: null,
      vector_model_id: null,
      agent_model: null,
      agent_model_id: null,
      vlm_model: null,
      vlm_model_id: null,
      model_issues_json: null,
      has_model_issues: 0,
      website_config_json: null,
      website_rebuild_pending: null,
      chunk_settings_json: null,
      sangfor_file_parse_config_json: null,
      inherit_permission: 1,
      collection_permission_enabled: 0,
      collection_permission_task_enable: null,
      collection_permission_task_run_id: null,
      collection_permission_task_step: null,
      collection_permission_task_json: null,
      collection_permission_task_updated_at: null,
      collection_permission_version: 0,
      rebuild_task_json: null,
      rebuild_task_run_id: null,
      rebuild_task_step: null,
      rebuild_task_updated_at: null,
      sync_scope_version: 0,
      vector_data_json: null,
      api_dataset_server_json: null,
      delete_time: null,
      auto_sync: null,
      next_sync_at: null,
      sync_all: 0,
      external_read_url: null,
      default_permission: null,
      api_server_json: null,
      feishu_server_json: null,
      yuque_server_json: null,
      dingtalk_server_json: null
    };

    await closeDbRuntime();
    const mongoDeps = createMongoRuntimeDeps({ getMainClient: () => connectionMongo });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => mockOb.db,
      transactionRunner: oceanBaseTxSpy,
      fallbackMongo: {
        mainWriteUrl: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/fastgpt',
        mongoModelBinder: mongoDeps.mongoModelBinder,
        transactionRunner: mongoDeps.transactionRunner
      }
    });

    // 1. 启用同义词：必须在进入回调前 fail-closed 拒绝，且训练状态不被清除
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
    let callbackExecuted = false;
    vi.spyOn(dalTransaction, 'runInTransaction').mockImplementationOnce((callback, options) =>
      origRunInTransaction(async (tx) => {
        callbackExecuted = true;
        return callback(tx);
      }, options)
    );
    await expect(reconcileDatasetTraining(scope.collectionId)).rejects.toThrow(
      DbConfigurationError
    );
    expect(callbackExecuted).toBe(false);
    expect(oceanBaseTxSpy).not.toHaveBeenCalled();

    // 2. 关闭同义词：因 DatasetCollectionRepoToken 已具备 OB 能力而 DatasetDataRepoToken 仍为 Mongo-only，同样在回调前 fail-closed
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
    await expect(reconcileDatasetTraining(scope.collectionId)).rejects.toThrow(
      DbConfigurationError
    );
    expect(oceanBaseTxSpy).not.toHaveBeenCalled();
  } finally {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: previousSynonymEnabled });
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  }
});
