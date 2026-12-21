import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import type { WritableResourceTreePermissionAdapter } from '../../support/permission/resourcePermissionService';

type AppResourceTreePermissionRepo = Pick<
  AppRepository,
  'listDirectTreeChildren' | 'setInheritPermission'
>;

/**
 * 构造基于 `AppRepository` 的应用资源树权限同步端口。
 * 统一封装按父节点列表展开直接子节点与回写 `inheritPermission` 开关，供 move / resume / collaborator 更新复用。
 */
export const createAppResourceTreePermissionAdapter = (
  getRepo: () => AppResourceTreePermissionRepo = () => injectRepo(AppRepoToken)
): WritableResourceTreePermissionAdapter => ({
  txRepos: [AppRepoToken],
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

/** 默认应用资源树权限同步端口单例（按调用时解析 DI 容器以支持测试覆盖）。 */
export const appResourceTreePermissionAdapter: WritableResourceTreePermissionAdapter =
  createAppResourceTreePermissionAdapter();
