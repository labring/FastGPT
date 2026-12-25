import detailHandler from '@/pages/api/core/dataset/collection/detail';
import pushHandler from '@/pages/api/core/dataset/data/pushData';
import trainingErrorHandler from '@/pages/api/core/dataset/training/getTrainingError';
import hasTrainingErrorHandler from '@/pages/api/core/dataset/training/hasDatasetTrainingError';
import updateTrainingHandler from '@/pages/api/core/dataset/training/updateTrainingData';
import { initDatasetTrainingWorker } from '@/service/core/dataset/training/documentWorker';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
import { datasetTrainingMQService } from '@fastgpt/dal/redis/bullmq/services/datasetTraining';
import modelErrs, { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import {
  CollectionTrainingStatusEnum,
  DatasetCollectionDataProcessModeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import {
  AdminDatasetTrainingEnhanceBodySchema,
  AdminDatasetTrainingEnhanceResponseSchema
} from '@fastgpt/global/openapi/admin/dataset/training/api';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { getSystemConfigRuntimeState } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { findDatasetDataDocById, updateOneDatasetDataDoc } from '@test/utils/datasetDataFixture';
import { createDatasetCollectionFixture } from '@test/datas/dataset';
import { countLegacyDatasetTrainingDocs } from '@test/utils/legacyDatasetTrainingFixture';
import { addModelTestModel, getModelTestDefaults } from '@test/modelCache';
import { getTestInstanceConfig, setTestLicenseActive } from '@test/utils/instanceConfigSnapshot';
import { Call } from '@test/utils/request';
import { expect, it, vi } from 'vitest';
import { openTrainingQueue } from '../../../../utils/datasetTrainingQueue';

vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));

const { postToPro } = vi.hoisted(() => ({ postToPro: vi.fn() }));
vi.mock('@fastgpt/service/thirdProvider/fastgptPro/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/thirdProvider/fastgptPro/api')>()),
  postDatasetTrainingEnhance: postToPro
}));

const redisUrl = process.env.FASTGPT_TEST_REDIS_URL;

it.skipIf(!redisUrl).each([
  {
    scenario: 'uses the Pro RPC to enhance and index a pushed document',
    enhancement: 'completed',
    expectedModes: ['auto']
  },
  {
    scenario: 'indexes the original text after automatic enhancement exhausts its retries',
    enhancement: 'failedAuto',
    expectedModes: ['auto', 'auto', 'auto']
  },
  {
    scenario: 'indexes the original text when the Pro license expires after enqueue',
    enhancement: 'expiredLicense',
    expectedModes: []
  },
  {
    scenario: 'skips all enhancement when Pro reports an unavailable license at the image stage',
    enhancement: 'proLicense',
    expectedModes: ['image']
  },
  {
    scenario: 'still tries automatic enhancement when only the image stage is skipped',
    enhancement: 'skipImage',
    expectedModes: ['image', 'auto']
  },
  {
    scenario: 'does not retry the image stage on permanent 403 image download RPC failure',
    enhancement: 'permanentImageDownload403',
    expectedModes: ['image', 'auto']
  },
  {
    scenario: 'retries the image stage on transient 500 image download RPC failure',
    enhancement: 'transientImageDownload500',
    expectedModes: ['image', 'image', 'image', 'auto']
  }
])('$scenario', async ({ enhancement, expectedModes }) => {
  const redis = await openTrainingQueue(redisUrl);
  const { license } = getTestInstanceConfig();
  const { frontendContext } = getSystemConfigRuntimeState();
  const previousLicense = license.data;
  const previousCommercialService = frontendContext.commercialService;
  setTestLicenseActive(true);
  frontendContext.commercialService = true;
  try {
    const { root, collection, scope } = await createDatasetCollectionFixture();
    const { llm, embedding } = getModelTestDefaults();
    if (!llm || !embedding) throw new Error('Default test models are not initialized');
    const vlmModel = {
      ...llm,
      modelId: '507f1f77bcf86cd799439024',
      model: 'dataset-enhance-vlm',
      name: 'dataset-enhance-vlm',
      config: { ...llm.config, vision: true }
    };
    const usesImageStage =
      enhancement === 'proLicense' ||
      enhancement === 'skipImage' ||
      enhancement === 'permanentImageDownload403' ||
      enhancement === 'transientImageDownload500';
    if (usesImageStage) {
      addModelTestModel(vlmModel);
    }
    await injectRepo(DatasetRepoToken).updateEmbeddingModel({
      teamId: scope.teamId,
      datasetId: scope.datasetId,
      vectorModelId: embedding.modelId
    });
    await injectRepo(DatasetRepoToken).updateConfigById({
      id: scope.datasetId,
      data: {
        agentModelId: llm.modelId,
        ...(usesImageStage && {
          vlmModelId: vlmModel.modelId
        })
      }
    });
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne({ _id: new Types.ObjectId(collection._id) }, { $set: { autoIndexes: true } });
    postToPro.mockReset().mockImplementation(async (request) => {
      const parsed = AdminDatasetTrainingEnhanceBodySchema.parse(request);
      const nextIndexStatus =
        parsed.mode === DatasetDataIndexStageEnum.image && parsed.autoIndexes
          ? DatasetDataIndexStageEnum.auto
          : DatasetDataIndexStageEnum.index;
      await updateOneDatasetDataDoc(
        {
          _id: parsed.dataId,
          teamId: parsed.teamId,
          datasetId: parsed.datasetId,
          collectionId: parsed.collectionId,
          indexStatus: parsed.mode
        },
        {
          $set: { indexStatus: nextIndexStatus },
          $push: {
            draftIndexes: {
              $each: [
                { type: DatasetDataIndexTypeEnum.question, text: 'What is in this document?' },
                { type: DatasetDataIndexTypeEnum.summary, text: 'Summary of its content' }
              ]
            }
          }
        }
      );
      return AdminDatasetTrainingEnhanceResponseSchema.parse({ status: 'committed' });
    });

    const sourceText = 'This source text is eligible for automatic enhancement.';
    const draft = { type: DatasetDataIndexTypeEnum.custom, text: 'User supplied index' };
    const pushed = await Call(pushHandler, {
      auth: root,
      body: {
        collectionId: scope.collectionId,
        trainingType: DatasetCollectionDataProcessModeEnum.chunk,
        autoIndexes: true,
        data: [{ q: sourceText, indexes: [draft] }]
      }
    });
    expect(pushed.code).toBe(200);
    const [dataId] = pushed.data.dataIds;
    expect(dataId).toEqual(expect.any(String));
    expect(await findDatasetDataDocById(dataId)).toMatchObject({
      indexStatus: DatasetDataIndexStageEnum.auto,
      draftIndexes: [draft],
      indexes: []
    });
    const queue = datasetTrainingMQService.getQueue();
    expect(
      (await queue.getJobs(['waiting', 'prioritized', 'active']))
        .filter(({ data }) => data.collectionId === scope.collectionId)
        .map(({ data }) => data)
    ).toEqual([{ collectionId: scope.collectionId }]);
    expect(await countLegacyDatasetTrainingDocs({ collectionId: scope.collectionId })).toBe(0);

    if (enhancement === 'failedAuto') {
      postToPro.mockReset().mockRejectedValue(new Error('Automatic enhancement failed'));
    }
    if (enhancement === 'expiredLicense') {
      if (!license.data) throw new Error('Expected an active test license before enqueue');
      license.data.expiredTime = '2001-01-01T00:00:00.000Z';
    }
    if (enhancement === 'proLicense' || enhancement === 'skipImage') {
      await updateOneDatasetDataDoc(
        { _id: dataId },
        { $set: { indexStatus: DatasetDataIndexStageEnum.image } }
      );
      postToPro.mockReset().mockResolvedValue({
        status: 'skipped',
        ...(enhancement === 'proLicense' && { reason: 'license' })
      });
    }
    if (
      enhancement === 'permanentImageDownload403' ||
      enhancement === 'transientImageDownload500'
    ) {
      await updateOneDatasetDataDoc(
        { _id: dataId },
        { $set: { indexStatus: DatasetDataIndexStageEnum.image } }
      );
      postToPro.mockReset().mockImplementation(async (request) => {
        if (request.mode === 'image') {
          if (enhancement === 'permanentImageDownload403') {
            throw {
              code: modelErrs[ModelErrEnum.imageDownloadFailed].code,
              statusText: ModelErrEnum.imageDownloadFailed,
              message: '模型拉取图片失败，请检查图片访问状态或稍后重试',
              data: null,
              retryable: false
            };
          }
          throw {
            code: 500,
            statusText: 'error',
            message:
              '400 Error while downloading: https://example.com/a.png, status code: 500 Request id: req-500',
            data: null
          };
        }
        return AdminDatasetTrainingEnhanceResponseSchema.parse({ status: 'skipped' });
      });
    }
    await initDatasetTrainingWorker();
    await vi.waitFor(
      async () => {
        expect(
          await Call(detailHandler, { auth: root, query: { id: scope.collectionId } })
        ).toMatchObject({
          code: 200,
          data: {
            activeTrainingAmount: 0,
            finalErrorAmount: 0,
            slowestTrainingStatus: CollectionTrainingStatusEnum.ready
          }
        });
        expect(
          await injectRepo(DatasetCollectionRepoToken).findById({
            id: scope.collectionId,
            teamId: scope.teamId,
            datasetId: scope.datasetId
          })
        ).not.toBeNull();
        // findById 会将 training: null 归一为 undefined，而 touchTrainingRound 仍按 $exists: true 匹配；
        // 保留原始存储断言以回归确认 training 字段已被物理移除。
        expect(
          await connectionMongo.connection.db!.collection('dataset_collections').findOne({
            _id: new Types.ObjectId(scope.collectionId),
            training: { $exists: true }
          })
        ).toBeNull();
      },
      { timeout: 10_000 }
    );

    const trained = await findDatasetDataDocById(dataId);
    expect(trained).toMatchObject({
      indexes: expect.arrayContaining([
        expect.objectContaining({ ...draft, dataId: expect.stringMatching(/.+/) })
      ])
    });
    expect(trained).not.toHaveProperty('draftIndexes');
    const usagePage = await injectRepo(UsageRepoToken).findTeamPage({
      teamId: scope.teamId,
      scope: { kind: 'all' },
      dateStart: new Date(0),
      dateEnd: new Date('2999-12-31T23:59:59.999Z'),
      offset: 0,
      limit: 10
    });
    const bills = usagePage.list;
    expect(usagePage.total).toBe(1);
    expect(postToPro.mock.calls.map(([request]) => request.mode)).toEqual(expectedModes);
    if (enhancement !== 'completed') {
      expect(trained).toMatchObject({
        q: sourceText,
        indexes: expect.arrayContaining([
          expect.objectContaining({
            type: DatasetDataIndexTypeEnum.default,
            text: sourceText,
            dataId: expect.stringMatching(/.+/)
          })
        ])
      });
      expect(trained?.indexes).toHaveLength(2);
      await vi.waitFor(async () => {
        const pending = await connectionMongo.connection
          .db!.collection('usage_tasks')
          .find({ 'payload.usageId': String(bills[0]._id) })
          .toArray();
        if (enhancement === 'expiredLicense') {
          expect(pending).toHaveLength(0);
          return;
        }
        expect(pending).toHaveLength(1);
        expect(pending[0]?.payload).toMatchObject({
          detailMode: 'aggregate',
          items: [{ itemType: UsageItemTypeEnum.training_vector }]
        });
      });
      return;
    }

    const [request] = postToPro.mock.calls[0];
    expect(AdminDatasetTrainingEnhanceBodySchema.parse(request)).toMatchObject({
      teamId: scope.teamId,
      datasetId: scope.datasetId,
      collectionId: scope.collectionId,
      dataId,
      runId: expect.any(String),
      modelId: llm.modelId,
      usageId: String(bills[0]._id),
      mode: 'auto',
      q: sourceText
    });
    expect(trained).toMatchObject({
      indexes: expect.arrayContaining([
        expect.objectContaining({
          type: DatasetDataIndexTypeEnum.question,
          text: 'What is in this document?',
          dataId: expect.any(String)
        }),
        expect.objectContaining({
          type: DatasetDataIndexTypeEnum.summary,
          text: 'Summary of its content',
          dataId: expect.any(String)
        })
      ])
    });
    await vi.waitFor(async () => {
      const pending = await connectionMongo.connection
        .db!.collection('usage_tasks')
        .find({ 'payload.usageId': String(bills[0]._id) })
        .toArray();
      expect(pending).toHaveLength(1);
      expect(pending[0]?.payload).toMatchObject({
        detailMode: 'aggregate',
        items: [{ itemType: UsageItemTypeEnum.training_vector }]
      });
    });
  } finally {
    try {
      await redis.close();
    } finally {
      license.data = previousLicense;
      frontendContext.commercialService = previousCommercialService;
    }
  }
});

it.skipIf(!redisUrl).each([
  {
    scenario: 'the VLM fails on every retry',
    expiredLicense: false
  },
  {
    scenario: 'the Pro license expires before execution',
    expiredLicense: true
  }
])(
  'applies the expected training result when a pure image is queued and $scenario',
  async ({ expiredLicense }) => {
    const redis = await openTrainingQueue(redisUrl);
    const { license } = getTestInstanceConfig();
    const { frontendContext } = getSystemConfigRuntimeState();
    const previousLicense = license.data;
    const previousCommercialService = frontendContext.commercialService;
    setTestLicenseActive(true);

    try {
      const { root, scope } = await createDatasetCollectionFixture();
      const { llm, embedding } = getModelTestDefaults();
      if (!llm || !embedding) throw new Error('Default test models are not initialized');
      const vlm = {
        ...llm,
        modelId: '507f1f77bcf86cd799439025',
        model: 'failing-image-parse-vlm',
        name: 'failing-image-parse-vlm',
        config: { ...llm.config, vision: true }
      };
      addModelTestModel(vlm);
      await injectRepo(DatasetRepoToken).updateEmbeddingModel({
        teamId: scope.teamId,
        datasetId: scope.datasetId,
        vectorModelId: embedding.modelId
      });
      await injectRepo(DatasetRepoToken).updateConfigById({
        id: scope.datasetId,
        data: {
          agentModelId: llm.modelId,
          vlmModelId: vlm.modelId
        }
      });
      const message = 'Image description request returned HTTP 500';
      postToPro
        .mockReset()
        .mockRejectedValue(Object.assign(new Error(message), { response: { status: 500 } }));

      const pushed = await Call(pushHandler, {
        auth: root,
        body: {
          collectionId: scope.collectionId,
          trainingType: DatasetCollectionDataProcessModeEnum.imageParse,
          data: [{ imageId: `dataset/${scope.datasetId}/file/image.png` }]
        }
      });
      expect(pushed).toMatchObject({ code: 200, data: { insertLen: 1 } });
      const [dataId] = pushed.data.dataIds;
      expect(await findDatasetDataDocById(dataId)).toMatchObject({
        indexStatus: DatasetDataIndexStageEnum.imageParse
      });

      const queue = datasetTrainingMQService.getQueue();
      const waitForJob = () =>
        vi.waitFor(
          async () => expect(await queue.getDeduplicationJobId(scope.collectionId)).toBeNull(),
          { timeout: 8_000 }
        );
      const getErrors = () =>
        Call(trainingErrorHandler, {
          auth: root,
          body: { collectionId: scope.collectionId, pageSize: 10, offset: 0 }
        });
      const hasErrors = () =>
        Call(hasTrainingErrorHandler, { auth: root, query: { datasetId: scope.datasetId } });

      if (expiredLicense) {
        if (!license.data) throw new Error('Expected an active test license before enqueue');
        license.data.expiredTime = '2001-01-01T00:00:00.000Z';
      }
      await initDatasetTrainingWorker();
      await waitForJob();

      if (expiredLicense) {
        expect(postToPro).not.toHaveBeenCalled();
        const completed = await findDatasetDataDocById(dataId);
        expect(completed).not.toHaveProperty('indexStatus');
        expect(completed).not.toHaveProperty('indexError');
        expect(await getErrors()).toMatchObject({ code: 200, data: { total: 0 } });
        expect(await hasErrors()).toMatchObject({ code: 200, data: { hasError: false } });
        return;
      }

      expect(postToPro.mock.calls.map(([work]) => work.mode)).toEqual([
        'imageParse',
        'imageParse',
        'imageParse'
      ]);
      expect(await findDatasetDataDocById(dataId)).toMatchObject({
        q: '',
        indexStatus: DatasetDataIndexStageEnum.imageParse,
        indexError: true,
        indexErrorMsg: message,
        indexes: []
      });
      expect(await getErrors()).toMatchObject({
        code: 200,
        data: { total: 1, list: [{ _id: dataId, mode: 'imageParse', errorMsg: message }] }
      });
      expect(await hasErrors()).toMatchObject({ code: 200, data: { hasError: true } });

      expect(
        await Call(updateTrainingHandler, { auth: root, body: { datasetId: scope.datasetId } })
      ).toMatchObject({ code: 200 });
      await waitForJob();
      expect(postToPro).toHaveBeenCalledTimes(6);
      expect(await hasErrors()).toMatchObject({ code: 200, data: { hasError: true } });

      const q = 'Manually supplied image description';
      expect(await Call(updateTrainingHandler, { auth: root, body: { dataId, q } })).toMatchObject({
        code: 200
      });
      await waitForJob();

      const indexed = await findDatasetDataDocById(dataId);
      expect(indexed).toMatchObject({
        q,
        indexes: [{ type: DatasetDataIndexTypeEnum.default, text: q, dataId: expect.any(String) }]
      });
      expect(indexed).not.toHaveProperty('indexStatus');
      expect(indexed).not.toHaveProperty('indexError');
      expect(postToPro).toHaveBeenCalledTimes(6);
      expect(await hasErrors()).toMatchObject({ code: 200, data: { hasError: false } });
    } finally {
      postToPro.mockReset();
      license.data = previousLicense;
      frontendContext.commercialService = previousCommercialService;
      await redis.close();
    }
  }
);
