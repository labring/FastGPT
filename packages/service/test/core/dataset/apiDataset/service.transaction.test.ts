import { describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';

// 全局 mock 会把事务降级成无 session 的普通执行；这里验证真实事务的提交/回滚语义。
vi.unmock('@fastgpt/service/common/mongo/sessionRun');

const { disableApiDatasetSyncAllInSession } =
  await import('@fastgpt/service/core/dataset/apiDataset/service');

const seedSyncAllDatasetFixture = async () => {
  const teamId = String(new Types.ObjectId());
  const tmbId = String(new Types.ObjectId());
  const datasetId = String(new Types.ObjectId());

  await injectRepo(DatasetRepoToken).create({
    data: {
      _id: datasetId,
      teamId,
      tmbId,
      name: 'sync-all-dataset',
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

  return { teamId, tmbId, datasetId };
};

describe('disableApiDatasetSyncAllInSession transaction boundary', () => {
  it('rolls back dataset syncAll and syncScopeVersion when only tx is passed and transaction aborts', async () => {
    const { teamId, datasetId } = await seedSyncAllDatasetFixture();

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
  });

  it('commits dataset syncAll=false and increments syncScopeVersion atomically when only tx is passed', async () => {
    const { teamId, datasetId } = await seedSyncAllDatasetFixture();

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
  });
});
