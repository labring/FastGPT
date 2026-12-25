import updateTrainingHandler from '@/pages/api/core/dataset/training/updateTrainingData';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import { datasetQaTrainingService } from '@fastgpt/service/core/dataset/training/qaService';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { insertDatasetDataDocs } from '@test/utils/datasetDataFixture';
import { createDatasetCollectionFixture } from '@test/datas/dataset';
import { Call } from '@test/utils/request';
import { expect, it, vi } from 'vitest';

vi.unmock(import('@fastgpt/service/common/logger'));
vi.unmock(import('@fastgpt/service/common/response'));
vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));

it('QA retry clears systemPageRange only when q actually changes (a-only / same q keep it)', async () => {
  const { scope, root } = await createDatasetCollectionFixture();
  await connectionMongo.connection
    .db!.collection('dataset_collections')
    .updateOne(
      { _id: new Types.ObjectId(scope.collectionId) },
      { $set: { training: { status: 'active', usageId: String(new Types.ObjectId()), revision: 1 } } }
    );
  const common = {
    teamId: String(scope.teamId),
    tmbId: String(root.tmbId),
    datasetId: String(scope.datasetId),
    collectionId: String(scope.collectionId)
  };
  const [qa] = await datasetQaTrainingService.createMany({
    items: [
      {
        ...common,
        q: '原问题',
        chunkIndex: 1,
        systemPageRange: { pageStart: 2, pageEnd: 2 },
        dataMetadata: { pageStart: 42 }
      }
    ]
  });
  const qaCol = connectionMongo.connection.db!.collection('dataset_qa_trainings');
  const qaOid = new Types.ObjectId(String(qa._id));
  const resetError = () =>
    qaCol.updateOne({ _id: qaOid }, { $set: { status: 'error', errorMsg: 'boom' } });
  const readQa = async () => (await qaCol.findOne({ _id: qaOid })) as Record<string, any>;

  // 只传 a（QA 分支不写 a）：q 未变 → 不得清页码
  await resetError();
  expect(
    await Call(updateTrainingHandler, { auth: root, body: { dataId: String(qa._id), a: '补充' } })
  ).toMatchObject({ code: 200 });
  let doc = await readQa();
  expect(doc.q).toBe('原问题');
  expect(doc.a).toBeUndefined();
  expect(doc.systemPageRange).toEqual({ pageStart: 2, pageEnd: 2 });
  expect(doc.dataMetadata).toEqual({ pageStart: 42 });

  // 原 q + 非空 a：q 未变 → 保留
  await resetError();
  expect(
    await Call(updateTrainingHandler, {
      auth: root,
      body: { dataId: String(qa._id), q: '原问题', a: '补充' }
    })
  ).toMatchObject({ code: 200 });
  doc = await readQa();
  expect(doc.systemPageRange).toEqual({ pageStart: 2, pageEnd: 2 });

  // 改 q → 清
  await resetError();
  expect(
    await Call(updateTrainingHandler, {
      auth: root,
      body: { dataId: String(qa._id), q: '改过的问题' }
    })
  ).toMatchObject({ code: 200 });
  doc = await readQa();
  expect(doc.q).toBe('改过的问题');
  expect(doc.systemPageRange).toBeUndefined();
  expect(doc.dataMetadata).toEqual({ pageStart: 42 });
});

it('data retry keeps systemPageRange on same content and clears it when a changes', async () => {
  const { scope, root } = await createDatasetCollectionFixture();
  await connectionMongo.connection
    .db!.collection('dataset_collections')
    .updateOne(
      { _id: new Types.ObjectId(scope.collectionId) },
      { $set: { training: { status: 'active', usageId: String(new Types.ObjectId()), revision: 1 } } }
    );
  const common = {
    teamId: String(scope.teamId),
    tmbId: String(root.tmbId),
    datasetId: String(scope.datasetId),
    collectionId: String(scope.collectionId)
  };
  const [chunk] = await insertDatasetDataDocs([
    {
      ...common,
      q: '原文',
      a: '原答案',
      indexStatus: DatasetDataIndexStageEnum.index,
      indexError: true,
      indexErrorMsg: 'failed'
    } as any
  ]);
  const dataCol = connectionMongo.connection.db!.collection('dataset_datas');
  const cid = new Types.ObjectId(String(chunk._id));
  await dataCol.updateOne(
    { _id: cid },
    { $set: { systemPageRange: { pageStart: 2, pageEnd: 2 }, metadata: { pageStart: 42 } } }
  );
  const resetError = () =>
    dataCol.updateOne(
      { _id: cid },
      {
        $set: {
          indexStatus: DatasetDataIndexStageEnum.index,
          indexError: true,
          indexErrorMsg: 'failed'
        }
      }
    );
  const readData = async () => (await dataCol.findOne({ _id: cid })) as Record<string, any>;

  await resetError();
  expect(
    await Call(updateTrainingHandler, {
      auth: root,
      body: { dataId: String(chunk._id), q: '原文', a: '原答案' }
    })
  ).toMatchObject({ code: 200 });
  let doc = await readData();
  expect(doc.systemPageRange).toEqual({ pageStart: 2, pageEnd: 2 });
  expect(doc.metadata).toEqual({ pageStart: 42 });

  await resetError();
  expect(
    await Call(updateTrainingHandler, {
      auth: root,
      body: { dataId: String(chunk._id), a: '新答案' }
    })
  ).toMatchObject({ code: 200 });
  doc = await readData();
  expect(doc.systemPageRange).toBeUndefined();
  expect(doc.metadata).toEqual({ pageStart: 42 });
});
