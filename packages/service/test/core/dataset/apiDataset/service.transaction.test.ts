import { describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { PerResourceTypeEnum, ReadRoleVal } from '@fastgpt/global/support/permission/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { LEGACY_SYSTEM_ROOT_API_FILE_ID } from '@fastgpt/service/core/dataset/apiDataset/utils';

// 全局 mock 会把事务降级成无 session 的普通执行；这里验证真实事务的提交/回滚语义。
vi.unmock('@fastgpt/service/common/mongo/sessionRun');

const { disableApiDatasetSyncAllInSession } =
  await import('@fastgpt/service/core/dataset/apiDataset/service');
const { buildDatasetCollectionNameSortKey } =
  await import('@fastgpt/service/core/dataset/collection/sortKey');
const { countResourcePermissionDocs, insertResourcePermissionDoc } =
  await import('@test/utils/resourcePermissionFixture');

const seedLegacySystemRootFixture = async () => {
  const teamId = String(new Types.ObjectId());
  const tmbId = String(new Types.ObjectId());
  const datasetId = String(new Types.ObjectId());
  const sentinelId = String(new Types.ObjectId());
  const childId = String(new Types.ObjectId());

  await injectRepo(DatasetRepoToken).create({
    data: {
      _id: datasetId,
      teamId,
      tmbId,
      name: 'legacy-system-root-dataset',
      type: DatasetTypeEnum.apiDataset,
      syncAll: true,
      collectionPermissionEnabled: true,
      apiDatasetServer: {
        apiServer: { baseUrl: 'https://example.com' }
      }
    }
  });
  await connectionMongo.connection
    .collection('datasets')
    .updateOne({ _id: new Types.ObjectId(datasetId) }, { $set: { syncScopeVersion: 1 } });

  await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [
      {
        _id: sentinelId,
        teamId,
        tmbId,
        datasetId,
        name: 'SYSTEM_ROOT',
        nameSortKey: buildDatasetCollectionNameSortKey('SYSTEM_ROOT'),
        type: DatasetCollectionTypeEnum.folder,
        apiFileId: LEGACY_SYSTEM_ROOT_API_FILE_ID,
        inheritPermission: false
      },
      {
        _id: childId,
        teamId,
        tmbId,
        datasetId,
        parentId: sentinelId,
        name: 'child-doc',
        nameSortKey: buildDatasetCollectionNameSortKey('child-doc'),
        type: DatasetCollectionTypeEnum.apiFile,
        apiFileId: 'file-1',
        apiFileParentId: LEGACY_SYSTEM_ROOT_API_FILE_ID,
        inheritPermission: true
      }
    ]
  });

  await insertResourcePermissionDoc({
    teamId,
    resourceType: PerResourceTypeEnum.collection,
    resourceId: sentinelId,
    tmbId,
    permission: ReadRoleVal
  });

  return { teamId, tmbId, datasetId, sentinelId, childId };
};

describe('disableApiDatasetSyncAllInSession transaction boundary', () => {
  it('rolls back dataset syncAll and all legacy SYSTEM_ROOT cleanup when only tx is passed and transaction aborts', async () => {
    const { teamId, datasetId, sentinelId, childId } = await seedLegacySystemRootFixture();

    await expect(
      runInTransaction(async (tx) => {
        await disableApiDatasetSyncAllInSession({
          teamId,
          datasetId,
          tx
        });
        throw new Error('abort outer transaction');
      })
    ).rejects.toThrow('abort outer transaction');

    const dataset = await connectionMongo.connection
      .collection('datasets')
      .findOne({ _id: new Types.ObjectId(datasetId) });
    expect(dataset?.syncAll).toBe(true);
    expect(dataset?.syncScopeVersion).toBe(1);

    const sentinel = await injectRepo(DatasetCollectionRepoToken).findById({ id: sentinelId });
    expect(sentinel).not.toBeNull();

    const child = await injectRepo(DatasetCollectionRepoToken).findById({ id: childId });
    expect(String(child?.parentId)).toBe(sentinelId);
    expect(child?.inheritPermission).toBe(true);
    expect(child?.apiFileParentId).toBe(LEGACY_SYSTEM_ROOT_API_FILE_ID);

    const sentinelAclCount = await countResourcePermissionDocs({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceId: sentinelId
    });
    expect(sentinelAclCount).toBe(1);
  });

  it('commits dataset syncAll=false and legacy SYSTEM_ROOT cleanup atomically when only tx is passed', async () => {
    const { teamId, datasetId, sentinelId, childId } = await seedLegacySystemRootFixture();

    await runInTransaction(async (tx) => {
      await disableApiDatasetSyncAllInSession({
        teamId,
        datasetId,
        tx
      });
    });

    const dataset = await connectionMongo.connection
      .collection('datasets')
      .findOne({ _id: new Types.ObjectId(datasetId) });
    expect(dataset?.syncAll).toBe(false);
    expect(dataset?.syncScopeVersion).toBe(2);

    const sentinel = await injectRepo(DatasetCollectionRepoToken).findById({ id: sentinelId });
    expect(sentinel).toBeNull();

    const child = await injectRepo(DatasetCollectionRepoToken).findById({ id: childId });
    expect(child?.parentId).toBeNull();
    expect(child?.inheritPermission).toBe(false);
    expect(child?.apiFileParentId).toBeUndefined();

    const sentinelAclCount = await countResourcePermissionDocs({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceId: sentinelId
    });
    expect(sentinelAclCount).toBe(0);
  });
});
