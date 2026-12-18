import getTrainingDataDetailHandler from '@/pages/api/core/dataset/training/getTrainingDataDetail';
import updateTrainingHandler, {
  handler as updateTrainingRawHandler
} from '@/pages/api/core/dataset/training/updateTrainingData';
import { apiI18n } from '@/service/middleware/i18n';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { FASTGPT_LANGUAGE_HEADER } from '@fastgpt/global/common/system/constants';
import { TrainingModeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { NextApiRequest, NextApiResponse } from '@fastgpt/next/type';
import { isApiHttpError } from '@fastgpt/service/common/http/apiError';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import {
  findDatasetDataDocById,
  getDatasetDataMongoModel,
  insertDatasetDataDocs
} from '@test/utils/datasetDataFixture';
import { datasetQaTrainingService } from '@fastgpt/service/core/dataset/training/qaService';
import { createDatasetCollectionFixture } from '@test/datas/dataset';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { Call } from '@test/utils/request';
import { expect, it, vi } from 'vitest';

vi.unmock(import('@fastgpt/service/common/logger'));
vi.unmock(import('@fastgpt/service/common/response'));
vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));
vi.mock(import('@fastgpt/service/support/permission/teamLimit'), async (importOriginal) => {
  const { TeamErrEnum } = await import('@fastgpt/global/common/error/code/team');
  return {
    ...(await importOriginal()),
    checkTeamAIPoints: vi.fn().mockRejectedValue(TeamErrEnum.aiPointsNotEnough)
  };
});

it('saves permitted edits to pending training work while the document is still unpaid', async () => {
  const { scope, root } = await createDatasetCollectionFixture();
  const pausedAt = new Date();
  const usageId = String(new Types.ObjectId());
  await connectionMongo.connection
    .db!.collection('dataset_collections')
    .updateOne(
      { _id: new Types.ObjectId(scope.collectionId) },
      { $set: { training: { status: 'paused_unpaid', pausedAt, usageId, revision: 1 } } }
    );
  const common = { ...scope, tmbId: root.tmbId };
  const [qa] = await datasetQaTrainingService.createMany({
    items: [
      {
        teamId: String(common.teamId),
        tmbId: String(common.tmbId),
        datasetId: String(common.datasetId),
        collectionId: String(common.collectionId),
        q: 'Original QA source'
      }
    ]
  });
  const [chunk, image, rebuild] = await insertDatasetDataDocs([
    { ...common, q: 'Original text', indexStatus: DatasetDataIndexStageEnum.index },
    { ...common, imageId: 'example.png', indexStatus: DatasetDataIndexStageEnum.imageParse },
    { ...common, q: 'Indexed text', indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending }
  ]);
  const retry = (dataId: string, q: string) =>
    Call(updateTrainingHandler, {
      auth: root,
      body: { dataId, q, a: 'Edited answer', chunkIndex: 3 }
    });

  expect(await retry(String(qa._id), 'Edited QA source')).toMatchObject({ code: 200 });
  expect(await retry(String(chunk._id), 'Edited text')).toMatchObject({ code: 200 });
  const datasetDataModel = getDatasetDataMongoModel();
  const updateOne = vi.spyOn(datasetDataModel, 'updateOne');
  const updateMany = vi.spyOn(datasetDataModel, 'updateMany');
  try {
    expect(await retry(String(image._id), 'Image transcription')).toMatchObject({ code: 200 });
    expect(updateOne).toHaveBeenCalledTimes(1);
    expect(updateMany).not.toHaveBeenCalled();
  } finally {
    updateOne.mockRestore();
    updateMany.mockRestore();
  }
  expect((await retry(String(rebuild._id), 'Disallowed edit')).code).not.toBe(200);

  const updatedQa = await datasetQaTrainingService.findById({ id: qa._id });
  expect(updatedQa).toMatchObject({ q: 'Edited QA source', chunkIndex: 3, status: 'active' });
  expect(updatedQa).not.toHaveProperty('a');
  expect(await findDatasetDataDocById(chunk._id)).toMatchObject({
    q: 'Edited text',
    a: 'Edited answer',
    chunkIndex: 3,
    indexStatus: DatasetDataIndexStageEnum.index
  });
  expect(await findDatasetDataDocById(image._id)).toMatchObject({
    q: 'Image transcription',
    a: 'Edited answer',
    chunkIndex: 3,
    indexStatus: DatasetDataIndexStageEnum.index
  });
  expect(await findDatasetDataDocById(rebuild._id)).toMatchObject({ q: 'Indexed text' });
  expect(
    await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId })
  ).toMatchObject({
    training: { status: 'paused_unpaid', pausedAt, usageId }
  });
});

it('preserves read access while rejecting paused edits or retries on QA tasks with unknown future status', async () => {
  const { scope, root } = await createDatasetCollectionFixture();
  const pausedAt = new Date();
  const usageId = String(new Types.ObjectId());
  await connectionMongo.connection
    .db!.collection('dataset_collections')
    .updateOne(
      { _id: new Types.ObjectId(scope.collectionId) },
      { $set: { training: { status: 'paused_unpaid', pausedAt, usageId, revision: 1 } } }
    );

  const [normalQa] = await datasetQaTrainingService.createMany({
    items: [
      {
        teamId: String(scope.teamId),
        tmbId: String(root.tmbId),
        datasetId: String(scope.datasetId),
        collectionId: String(scope.collectionId),
        q: 'Normal paused QA'
      }
    ]
  });

  const unknownQaId = new Types.ObjectId();
  const qaCollection = connectionMongo.connection.db!.collection('dataset_qa_trainings');
  await qaCollection.insertOne({
    _id: unknownQaId,
    teamId: new Types.ObjectId(scope.teamId),
    tmbId: new Types.ObjectId(root.tmbId),
    datasetId: new Types.ObjectId(scope.datasetId),
    collectionId: new Types.ObjectId(scope.collectionId),
    q: 'original',
    chunkIndex: 1,
    status: 'paused_v2',
    createTime: pausedAt,
    updateTime: pausedAt
  });

  // 读详情入口保持容错，可继续只读查看高版本未知状态任务
  const detailRes = await Call(getTrainingDataDetailHandler, {
    auth: root,
    body: { collectionId: String(scope.collectionId), dataId: String(unknownQaId) }
  });
  expect(detailRes).toMatchObject({
    code: 200,
    data: {
      _id: String(unknownQaId),
      mode: TrainingModeEnum.qa,
      q: 'original'
    }
  });

  // 编辑与单条重试均须显式抛出 409 ApiHttpError（带静态 i18n key），且原始 Mongo 文档原样保留
  const expectedErrorKey = i18nT('dataset:training.unknown_status_not_editable');
  const editRes = await Call(updateTrainingHandler, {
    auth: root,
    body: { dataId: String(unknownQaId), q: 'edited', chunkIndex: 2 }
  });
  expect(isApiHttpError(editRes.error)).toBe(true);
  if (isApiHttpError(editRes.error)) {
    expect(editRes.error.statusCode).toBe(409);
    expect(editRes.error.message).toBe(expectedErrorKey);
  }

  const retryOnlyRes = await Call(updateTrainingHandler, {
    auth: root,
    body: { dataId: String(unknownQaId) }
  });
  expect(isApiHttpError(retryOnlyRes.error)).toBe(true);
  if (isApiHttpError(retryOnlyRes.error)) {
    expect(retryOnlyRes.error.statusCode).toBe(409);
    expect(retryOnlyRes.error.message).toBe(expectedErrorKey);
  }

  // 验证真实 createApiEntry + apiI18n 管线对中英文请求均返回 HTTP 409、code=409 与已翻译文案
  const { createApiEntry } = await vi.importActual<
    typeof import('@fastgpt/service/common/http/entry')
  >('@fastgpt/service/common/http/entry');
  const wrapped = createApiEntry<NextApiRequest, NextApiResponse>({ requestI18n: apiI18n })(
    updateTrainingRawHandler
  );
  for (const [locale, expectedMessage] of [
    ['zh-CN', '不支持操作未知状态的训练任务'],
    ['en', 'Operations on training tasks with an unknown status are not supported']
  ] as const) {
    for (const body of [
      { dataId: String(unknownQaId), q: 'edited', chunkIndex: 2 },
      { dataId: String(unknownQaId) }
    ]) {
      const ctx = createNextHttpContext({
        method: 'PUT',
        url: '/api/core/dataset/training/updateTrainingData',
        headers: { [FASTGPT_LANGUAGE_HEADER]: locale },
        body
      });
      await wrapped(Object.assign(ctx.req, { auth: root }), ctx.res);
      expect(ctx.res.statusCode).toBe(409);
      expect(ctx.res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 409,
          message: expectedMessage
        })
      );
    }
  }

  const rawUnknownDoc = await qaCollection.findOne({ _id: unknownQaId });
  expect(rawUnknownDoc).toMatchObject({
    q: 'original',
    chunkIndex: 1,
    status: 'paused_v2'
  });

  // 同一暂停集合中的正常 QA 任务仍可正常编辑
  expect(
    await Call(updateTrainingHandler, {
      auth: root,
      body: { dataId: String(normalQa._id), q: 'Edited normal QA', chunkIndex: 4 }
    })
  ).toMatchObject({ code: 200 });
  expect(await datasetQaTrainingService.findById({ id: normalQa._id })).toMatchObject({
    q: 'Edited normal QA',
    chunkIndex: 4,
    status: 'active'
  });
});
