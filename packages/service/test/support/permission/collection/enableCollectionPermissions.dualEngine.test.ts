import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal
} from '@fastgpt/global/support/permission/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { closeDbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import { createOceanBaseTestHarness, type OceanBaseTestHarness } from '@fastgpt/dal/testing';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import {
  createResourceDefaultCollaborators,
  getResourceOwnedClbs
} from '@fastgpt/service/support/permission/controller';
import {
  beginPermissionSwitch,
  disableDatasetCollectionPermissions,
  enableDatasetCollectionPermissions,
  recoverPermissionSwitches,
  runPermissionSwitch
} from '@fastgpt/service/support/permission/collection/enable';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const requiredTables = [
  'datasets',
  'dataset_ancestors',
  'dataset_collections',
  'dataset_collection_tag_values',
  'resource_permissions'
] as const;
const obDdls = coreOceanBaseDdls.filter((ddl) =>
  requiredTables.some((table) => ddl.includes(`\`${table}\``))
);
const obUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim() ?? '';
if (process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1' && obUri.length === 0) {
  throw new DbConfigurationError(
    'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires FASTGPT_TEST_OCEANBASE_URI'
  );
}

type BackendDialect = 'mongo' | 'oceanbase';
const backends: BackendDialect[] = obUri.length > 0 ? ['mongo', 'oceanbase'] : ['mongo'];

const toPermissionMap = (collaborators: { tmbId?: string; permission: number }[]) =>
  new Map(
    collaborators.map((collaborator) => [String(collaborator.tmbId), collaborator.permission])
  );

describe.each(backends)('权限开关服务双库回归 (%s)', (dialect) => {
  let obHarness: OceanBaseTestHarness | undefined;

  const restoreMongoRuntime = async () => {
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  };

  const agePermissionTask = async (datasetId: string) => {
    if (dialect === 'mongo') {
      await connectionMongo.connection
        .collection('datasets')
        .updateOne(
          { _id: new Types.ObjectId(datasetId) },
          { $set: { 'collectionPermissionTask.updatedAt': new Date(0) } }
        );
      return;
    }
    await obHarness?.db
      .updateTable('datasets')
      .set({ collection_permission_task_updated_at: new Date(0) })
      .where('_id', '=', datasetId)
      .executeTakeFirst();
  };

  beforeAll(async () => {
    if (dialect === 'oceanbase') {
      obHarness = await createOceanBaseTestHarness({
        uri: obUri,
        tables: [...requiredTables],
        ddls: obDdls
      });
    } else {
      await restoreMongoRuntime();
    }
  }, 60_000);

  beforeEach(async () => {
    if (dialect === 'oceanbase') {
      await obHarness?.clearAll();
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await obHarness?.close();
    await restoreMongoRuntime();
  }, 60_000);

  const createScope = async ({
    collectionCount = 1,
    datasetCollaborators = true
  }: {
    collectionCount?: number;
    datasetCollaborators?: boolean;
  } = {}) => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const readerTmbId = createEntityId();
    const datasetRepo = injectRepo(DatasetRepoToken);
    const collectionRepo = injectRepo(DatasetCollectionRepoToken);
    const resourcePermissionRepo = injectRepo(ResourcePermissionRepoToken);

    const { dataset, collections } = await runInTransaction(
      async (tx) => {
        const createdDataset = await datasetRepo.create({
          data: {
            teamId,
            tmbId,
            type: DatasetTypeEnum.dataset,
            name: 'dual-engine-permission-switch'
          },
          tx
        });
        const createdCollections = await collectionRepo.createMany({
          items: Array.from({ length: collectionCount }, (_, index) => ({
            teamId,
            tmbId,
            datasetId: createdDataset._id,
            type: DatasetCollectionTypeEnum.file,
            name: `file-${index}`,
            nameSortKey: buildDatasetCollectionNameSortKey(`file-${index}`),
            inheritPermission: true
          })),
          tx
        });
        await createResourceDefaultCollaborators({
          resource: {
            _id: String(createdDataset._id),
            type: createdDataset.type,
            teamId
          },
          resourceType: PerResourceTypeEnum.dataset,
          tmbId,
          tx
        });
        if (datasetCollaborators) {
          await resourcePermissionRepo.upsertResourceCollaborators({
            teamId,
            resourceType: PerResourceTypeEnum.dataset,
            entries: [
              {
                resourceId: createdDataset._id,
                collaborator: { tmbId: readerTmbId },
                permission: ReadRoleVal
              }
            ],
            tx
          });
        }
        return { dataset: createdDataset, collections: createdCollections };
      },
      withMongoCommitTimeout([
        DatasetRepoToken,
        DatasetCollectionRepoToken,
        ResourcePermissionRepoToken
      ])
    );

    return { teamId, tmbId, readerTmbId, dataset, collections };
  };

  it('启用与停用权限开关在真实数据源上发布并清理全部集合 ACL', async () => {
    const { teamId, tmbId, readerTmbId, dataset, collections } = await createScope({
      collectionCount: 2
    });
    const scope = { teamId, datasetId: dataset._id };

    await enableDatasetCollectionPermissions(scope);

    const flagEnabled = await injectRepo(DatasetRepoToken).findCollectionPermissionFlag(scope);
    expect(flagEnabled).toEqual({
      _id: dataset._id,
      collectionPermissionEnabled: true
    });
    const expectedClbs = new Map([
      [tmbId, OwnerRoleVal],
      [readerTmbId, ReadRoleVal]
    ]);
    for (const collection of collections) {
      const clbs = await getResourceOwnedClbs({
        teamId,
        resourceId: collection._id,
        resourceType: PerResourceTypeEnum.collection
      });
      expect(toPermissionMap(clbs)).toEqual(expectedClbs);
    }

    await disableDatasetCollectionPermissions(scope);

    expect(await injectRepo(DatasetRepoToken).findCollectionPermissionFlag(scope)).toEqual({
      _id: dataset._id,
      collectionPermissionEnabled: false
    });
    for (const collection of collections) {
      expect(
        await getResourceOwnedClbs({
          teamId,
          resourceId: collection._id,
          resourceType: PerResourceTypeEnum.collection
        })
      ).toEqual([]);
      expect(
        (await injectRepo(DatasetCollectionRepoToken).findById({ id: collection._id }))
          ?.inheritPermission
      ).toBe(true);
    }
  });

  it('托管配置登记后推进事务在服务端发布配置并关闭任务', async () => {
    const { teamId, dataset, collections } = await createScope({ collectionCount: 1 });
    const scope = { teamId, datasetId: dataset._id };
    const patch = {
      apiServer: { baseUrl: 'https://example.com', authorization: 'private-key' },
      permissionSync: true
    };

    const { task, items } = await runInTransaction(
      (tx) => beginPermissionSwitch(scope, { enable: true, tx, managed: { patch } }),
      withMongoCommitTimeout([
        DatasetRepoToken,
        DatasetCollectionRepoToken,
        ResourcePermissionRepoToken
      ])
    );
    if (!task) throw new Error('expected managed permission task');
    const pending = await injectRepo(DatasetRepoToken).findById({ id: dataset._id });
    expect(pending?.collectionPermissionTask).toEqual({ enable: true });
    expect(pending?.apiDatasetServer).toBeUndefined();
    expect(pending?.collectionPermissionEnabled).toBe(false);

    // 模拟服务端推进：调用方持有任务时直接推进并完成发布。
    await runPermissionSwitch(scope, { task, items });

    const published = await injectRepo(DatasetRepoToken).findById({ id: dataset._id });
    expect(published?.collectionPermissionTask).toBeUndefined();
    expect(published?.collectionPermissionEnabled).toBe(true);
    expect(published?.apiDatasetServer).toEqual(patch);
    for (const collection of collections) {
      expect(
        await getResourceOwnedClbs({
          teamId,
          resourceId: collection._id,
          resourceType: PerResourceTypeEnum.collection
        })
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tmbId: String(dataset.tmbId), permission: OwnerRoleVal })
        ])
      );
    }
  });

  it('过期任务由恢复扫描接管推进并只补投一次托管同步', async () => {
    const { teamId, dataset, collections } = await createScope({ collectionCount: 1 });
    const scope = { teamId, datasetId: dataset._id };
    const patch = {
      apiServer: { baseUrl: 'https://example.com' },
      permissionSync: true
    };

    const { task } = await runInTransaction(
      (tx) => beginPermissionSwitch(scope, { enable: true, tx, managed: { patch } }),
      withMongoCommitTimeout([
        DatasetRepoToken,
        DatasetCollectionRepoToken,
        ResourcePermissionRepoToken
      ])
    );
    if (!task) throw new Error('expected permission task');
    await agePermissionTask(dataset._id);

    const enqueueSync = vi.fn();
    await recoverPermissionSwitches(() => {}, enqueueSync);
    await recoverPermissionSwitches(() => {}, enqueueSync);

    const recovered = await injectRepo(DatasetRepoToken).findById({ id: dataset._id });
    expect(recovered?.collectionPermissionTask).toBeUndefined();
    expect(recovered?.collectionPermissionEnabled).toBe(true);
    expect(recovered?.apiDatasetServer).toEqual(patch);
    const syncCalls = enqueueSync.mock.calls
      .map(([arg]) => arg as { datasetId: string })
      .filter((arg) => arg.datasetId === dataset._id);
    expect(syncCalls).toEqual([{ datasetId: dataset._id }]);
    for (const collection of collections) {
      expect(
        (
          await getResourceOwnedClbs({
            teamId,
            resourceId: collection._id,
            resourceType: PerResourceTypeEnum.collection
          })
        ).length
      ).toBeGreaterThan(0);
    }
  });
});
