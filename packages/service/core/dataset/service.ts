import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import type { DatasetRepository } from '@fastgpt/dal/db/repos/dataset/repo.type';
import type { WritableResourceTreePermissionAdapter } from '../../support/permission/resourcePermissionService';

type DatasetResourceTreePermissionRepo = Pick<
  DatasetRepository,
  'listDirectTreeChildren' | 'setInheritPermission'
>;

/**
 * 构造基于 `DatasetRepository` 的知识库资源树权限同步端口。
 * 统一封装按父节点列表展开直接子节点与回写 `inheritPermission` 开关，供 move / resume / collaborator 更新复用。
 */
export const createDatasetResourceTreePermissionAdapter = (
  getRepo: () => DatasetResourceTreePermissionRepo = () => injectRepo(DatasetRepoToken)
): WritableResourceTreePermissionAdapter => ({
  txRepos: [DatasetRepoToken],
  findDirectChildren: async ({ teamId, parentIds, tx }) =>
    getRepo().listDirectTreeChildren({
      teamId: String(teamId),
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

/** 默认知识库资源树权限同步端口单例（按调用时解析 DI 容器以支持测试覆盖）。 */
export const datasetResourceTreePermissionAdapter: WritableResourceTreePermissionAdapter =
  createDatasetResourceTreePermissionAdapter();
