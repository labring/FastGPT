import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { DatasetCollectionRepository } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import type { WritableResourceTreePermissionAdapter } from '../../../support/permission/resourcePermissionService';

type DatasetCollectionResourceTreePermissionRepo = Pick<
  DatasetCollectionRepository,
  'findDatasetIdById' | 'findDirectChildren' | 'setInheritPermission'
>;

/**
 * 构造基于 `DatasetCollectionRepository` 的集合资源树权限同步端口。
 * 统一封装集合归属 `datasetId` 定位、直接子节点遍历与 `inheritPermission` 状态回写，
 * 供 move / resume / collaborator 更新及跨树权限同步复用。
 */
export const createDatasetCollectionResourceTreePermissionAdapter = (
  getRepo: () => DatasetCollectionResourceTreePermissionRepo = () =>
    injectRepo(DatasetCollectionRepoToken)
): WritableResourceTreePermissionAdapter => ({
  txRepos: [DatasetCollectionRepoToken],
  findCollectionDatasetId: async ({ teamId, collectionId, tx }) =>
    getRepo().findDatasetIdById({
      teamId: String(teamId),
      collectionId: String(collectionId),
      tx
    }),
  findDirectChildren: async ({ teamId, datasetId, parentIds, tx }) =>
    getRepo().findDirectChildren({
      teamId: String(teamId),
      ...(datasetId !== undefined ? { datasetId: String(datasetId) } : {}),
      parentIds: parentIds.map(String),
      tx
    }),
  setInheritPermission: async ({ teamId, resourceId, inheritPermission, tx }) => {
    await getRepo().setInheritPermission({
      id: String(resourceId),
      teamId: String(teamId),
      inheritPermission,
      tx
    });
  }
});

/** 默认集合资源树权限同步端口单例（按调用时解析 DI 容器以支持测试覆盖）。 */
export const datasetCollectionResourceTreePermissionAdapter: WritableResourceTreePermissionAdapter =
  createDatasetCollectionResourceTreePermissionAdapter();
