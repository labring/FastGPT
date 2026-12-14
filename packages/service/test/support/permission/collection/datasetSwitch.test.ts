import { describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import {
  getDatasetCollectionPermissionEnabled,
  lockDatasetCollectionPermissionState,
  setDatasetCollectionPermissionEnabled,
  assertDatasetCollectionPermissionEnabled,
  assertCollectionPermissionEditable
} from '@fastgpt/service/support/permission/collection/datasetSwitch';

const rawDatasets = () => connectionMongo.connection.collection('datasets');

const createDataset = async (enabled: boolean) => {
  const teamId = String(new Types.ObjectId());
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      teamId,
      tmbId: String(new Types.ObjectId()),
      name: 'permissions',
      type: DatasetTypeEnum.dataset,
      collectionPermissionEnabled: enabled
    }
  });
  return { teamId, datasetId: String(dataset._id) };
};
const realTransaction = async <T>(
  run: Parameters<typeof import('@fastgpt/service/common/mongo/sessionRun').mongoSessionRun<T>>[0]
) => {
  const { mongoSessionRun } = await vi.importActual<
    typeof import('@fastgpt/service/common/mongo/sessionRun')
  >('@fastgpt/service/common/mongo/sessionRun');
  return mongoSessionRun(run);
};

describe('getDatasetCollectionPermissionEnabled', () => {
  it.each([false, true])('读取真实开关状态：%s', async (enabled) => {
    expect(await getDatasetCollectionPermissionEnabled(await createDataset(enabled))).toBe(enabled);
  });
  it('不存在的知识库按关闭态返回', async () => {
    expect(
      await getDatasetCollectionPermissionEnabled({
        teamId: String(new Types.ObjectId()),
        datasetId: String(new Types.ObjectId())
      })
    ).toBe(false);
  });
});

describe('lockDatasetCollectionPermissionState', () => {
  it.each([false, true])('锁定并返回当前状态：%s；内部版本递增且不改变开关', async (enabled) => {
    const props = await createDataset(enabled);
    for (let version = 1; version <= 2; version++) {
      expect(
        await realTransaction((session) =>
          lockDatasetCollectionPermissionState({ ...props, session })
        )
      ).toBe(enabled);
      expect(
        await rawDatasets().findOne(
          { _id: new Types.ObjectId(props.datasetId) },
          { projection: { collectionPermissionEnabled: 1, collectionPermissionVersion: 1 } }
        )
      ).toMatchObject({
        collectionPermissionEnabled: enabled,
        collectionPermissionVersion: version
      });
    }
  });
  it('历史记录缺少版本字段时首次锁定自动初始化，无需迁移', async () => {
    const props = await createDataset(false);
    await rawDatasets().updateOne(
      { _id: new Types.ObjectId(props.datasetId) },
      { $unset: { collectionPermissionVersion: 1 } }
    );
    await realTransaction((session) => lockDatasetCollectionPermissionState({ ...props, session }));
    expect(await rawDatasets().findOne({ _id: new Types.ObjectId(props.datasetId) })).toMatchObject(
      { collectionPermissionVersion: 1 }
    );
  });
  it('不存在或跨团队的知识库不能获取锁', async () => {
    const props = await createDataset(false);
    for (const candidate of [
      { ...props, teamId: String(new Types.ObjectId()) },
      { ...props, datasetId: String(new Types.ObjectId()) }
    ]) {
      await expect(
        realTransaction((session) =>
          lockDatasetCollectionPermissionState({ ...candidate, session })
        )
      ).rejects.toBe(DatasetErrEnum.unExist);
    }
  });
});

describe('setDatasetCollectionPermissionEnabled / assertDatasetCollectionPermissionEnabled', () => {
  it('启停只改变开关，断言不允许隐式开启', async () => {
    const props = await createDataset(false);
    await expect(assertDatasetCollectionPermissionEnabled(props)).rejects.toBe(
      DatasetErrEnum.collectionPermissionDisabled
    );
    await realTransaction((session) =>
      setDatasetCollectionPermissionEnabled({ datasetId: props.datasetId, enabled: true, session })
    );
    await expect(assertDatasetCollectionPermissionEnabled(props)).resolves.toBeUndefined();
    await realTransaction((session) =>
      setDatasetCollectionPermissionEnabled({ datasetId: props.datasetId, enabled: false, session })
    );
    expect(await getDatasetCollectionPermissionEnabled(props)).toBe(false);
  });
});

describe('assertCollectionPermissionEditable', () => {
  const enablePermissionSync = (datasetId: string) =>
    rawDatasets().updateOne(
      { _id: new Types.ObjectId(datasetId) },
      {
        $set: {
          'apiDatasetServer.apiServer': { baseUrl: 'https://example.com' },
          'apiDatasetServer.permissionSync': true
        }
      }
    );

  it('无 session 时只读断言托管状态', async () => {
    const props = await createDataset(false);
    await expect(assertCollectionPermissionEditable(props)).resolves.toBeUndefined();

    await enablePermissionSync(props.datasetId);
    await expect(assertCollectionPermissionEditable(props)).rejects.toBe(
      DatasetErrEnum.permissionSyncManaged
    );
    await expect(
      assertCollectionPermissionEditable({
        teamId: props.teamId,
        datasetId: String(new Types.ObjectId())
      })
    ).rejects.toBe(DatasetErrEnum.unExist);
  });

  it('事务内递增版本作为锁点；托管拒绝时整笔事务回滚，版本不变', async () => {
    const props = await createDataset(false);
    await realTransaction((session) => assertCollectionPermissionEditable({ ...props, session }));
    expect(
      await rawDatasets().findOne(
        { _id: new Types.ObjectId(props.datasetId) },
        { projection: { collectionPermissionVersion: 1 } }
      )
    ).toMatchObject({ collectionPermissionVersion: 1 });

    await enablePermissionSync(props.datasetId);
    await expect(
      realTransaction((session) => assertCollectionPermissionEditable({ ...props, session }))
    ).rejects.toBe(DatasetErrEnum.permissionSyncManaged);
    expect(
      await rawDatasets().findOne(
        { _id: new Types.ObjectId(props.datasetId) },
        { projection: { collectionPermissionVersion: 1 } }
      )
    ).toMatchObject({ collectionPermissionVersion: 1 });
  });

  it('与开启托管的事务互斥：守卫持锁期间开启事务无法提交', async () => {
    const props = await createDataset(false);
    let markGuardPassed!: () => void;
    let releaseCollaborator!: () => void;
    const guardPassed = new Promise<void>((resolve) => (markGuardPassed = resolve));
    const collaboratorGate = new Promise<void>((resolve) => (releaseCollaborator = resolve));

    const collaboratorTx = realTransaction(async (session) => {
      await assertCollectionPermissionEditable({ ...props, session });
      markGuardPassed();
      await collaboratorGate;
    });

    await guardPassed;

    // 修正前守卫是只读查询：开启托管的事务会在协作者事务仍打开时提交，
    // 已放行的 ACL 写入随后照常落地。现在两者争用同一 dataset 文档的写锁。
    const enableTx = realTransaction((session) =>
      rawDatasets().updateOne(
        { _id: new Types.ObjectId(props.datasetId) },
        { $set: { 'apiDatasetServer.permissionSync': true } },
        { session }
      )
    );
    const raced = await Promise.race([
      enableTx.then(() => 'committed'),
      new Promise((resolve) => setTimeout(() => resolve('waiting'), 300))
    ]);
    expect(raced).toBe('waiting');

    releaseCollaborator();
    await collaboratorTx;
    await expect(enableTx).resolves.toMatchObject({ acknowledged: true });

    // 托管已生效：之后新开的写事务重试后读到新状态并被拒绝
    await expect(
      realTransaction((session) => assertCollectionPermissionEditable({ ...props, session }))
    ).rejects.toBe(DatasetErrEnum.permissionSyncManaged);
  });
});
