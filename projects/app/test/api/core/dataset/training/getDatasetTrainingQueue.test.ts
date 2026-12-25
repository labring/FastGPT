import detail from '@/pages/api/core/dataset/detail';
import handler from '@/pages/api/core/dataset/training/getDatasetTrainingQueue';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import {
  insertDatasetDataDoc,
  insertDatasetDataDocs,
  updateDatasetDataDocs
} from '@test/utils/datasetDataFixture';
import { datasetQaTrainingService } from '@fastgpt/service/core/dataset/training/qaService';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetDataIndexStatusEnum } from '@fastgpt/global/core/dataset/data/constants';
import { createDatasetCollectionFixture } from '@test/datas/dataset';
import { getRootUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { expect, it } from 'vitest';

it.each([
  DatasetDataIndexStatusEnum.rebuildIndexFailed,
  DatasetDataIndexStatusEnum.rebuildSynonymFailed
])('reports %s in the training status', async (indexStatus) => {
  const { root, dataset, scope } = await createDatasetCollectionFixture();
  await insertDatasetDataDoc({ ...scope, q: 'failed rebuild', indexStatus });

  expect(await Call(handler, { auth: root, query: { datasetId: dataset._id } })).toMatchObject({
    code: 200,
    data: { hasTrainingTask: true }
  });
});

it('returns only task existence, using data for rebuilds and excluding stale or out-of-scope records', async () => {
  const root = await getRootUser();
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      name: 'queue-counts',
      teamId: String(root.teamId),
      tmbId: String(root.tmbId)
    }
  });
  const scope = {
    teamId: root.teamId,
    tmbId: root.tmbId,
    datasetId: dataset._id,
    collectionId: createEntityId()
  };
  await insertDatasetDataDocs(
    [
      DatasetDataIndexStatusEnum.rebuildIndexPending,
      DatasetDataIndexStatusEnum.rebuildIndexRunning,
      DatasetDataIndexStatusEnum.rebuildIndexFailed,
      DatasetDataIndexStatusEnum.indexed
    ].map((indexStatus) => ({ ...scope, q: 'saved', indexStatus }))
  );
  await insertDatasetDataDoc({
    ...scope,
    datasetId: createEntityId(),
    q: 'outside',
    indexStatus: DatasetDataIndexStatusEnum.rebuildIndexRunning
  });
  await insertDatasetDataDoc({
    ...scope,
    teamId: createEntityId(),
    indexStatus: DatasetDataIndexStatusEnum.rebuildSynonymFailed
  });
  const [qa] = await datasetQaTrainingService.createMany({
    items: [
      {
        teamId: String(scope.teamId),
        tmbId: String(scope.tmbId),
        datasetId: String(scope.datasetId),
        collectionId: String(scope.collectionId),
        q: 'pending',
        status: 'active'
      }
    ]
  });
  const res = await Call(handler, { auth: root, query: { datasetId: dataset._id } });
  expect(res.code).toBe(200);
  expect(res.data).toEqual({ hasTrainingTask: true });

  // 索引结束后 QA 仍算在途；两处都完成以后解除拦截。
  await updateDatasetDataDocs(
    { teamId: root.teamId, datasetId: dataset._id },
    { $set: { indexStatus: DatasetDataIndexStatusEnum.indexed } }
  );
  expect((await Call(handler, { auth: root, query: { datasetId: dataset._id } })).data).toEqual({
    hasTrainingTask: true
  });
  await datasetQaTrainingService.deleteOne({ id: qa._id });
  expect((await Call(handler, { auth: root, query: { datasetId: dataset._id } })).data).toEqual({
    hasTrainingTask: false
  });
});

it.each([true, false])('刷新详情与轮询都只暴露权限任务方向 %s，完成后恢复正常', async (enable) => {
  const { root, dataset, scope } = await createDatasetCollectionFixture();
  const repo = injectRepo(DatasetRepoToken);
  const task = { enable, progress: { runId: 'test', step: 0 } };
  await repo.advancePermissionTask({ ...scope, next: task });
  const request = { auth: root, query: { datasetId: dataset._id } };
  const response = await Call(detail, { auth: root, query: { id: dataset._id } });
  expect(response.data.collectionPermissionTask).toEqual({ enable });
  expect((await Call(handler, request)).data).toEqual({
    hasTrainingTask: false,
    collectionPermissionTask: { enable }
  });
  await repo.advancePermissionTask({ ...scope, expected: task });
  expect((await Call(handler, request)).data).toEqual({
    hasTrainingTask: false,
    ...(enable ? { collectionPermissionEnabled: true } : {})
  });
});
