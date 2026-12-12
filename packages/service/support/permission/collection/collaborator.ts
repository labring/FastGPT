import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import type { CollaboratorItemType } from '@fastgpt/global/support/permission/collaborator';
import { getChangedCollaborators } from '@fastgpt/global/support/permission/utils';
import { datasetCollectionResourceTreePermissionAdapter } from '../../../core/dataset/collection/service';
import { getResourceOwnedClbs } from '../controller';
import { resourcePermissionService } from '../resourcePermissionService';
import {
  assertCollectionPermissionEditable,
  assertDatasetCollectionPermissionEnabled
} from './datasetSwitch';
import { resolveCollectionParentClbs, type CollectionMoveResourceType } from './controller';

/**
 * 配置 Collection 协作者（全量替换语义），流程对齐 dataset 版 `updateResourceCollaboratorsWithAuth`：
 * 1. 跨类型父级解析：根 collection（parentId 空）父级 = dataset 有效 clbs；
 * 2. 事务内读取自身当前快照，计算变更集，先授权再写入；
 * 3. `updateResourceCollaborators` 处理冲突翻转（继承态试图改父级协作者 → 独立态）+
 *    replaceResource + syncResourceTreePermissions（folder 递归子树）。
 *
 * 前置条件：所属 dataset 必须已启用 collection 级权限（开关是唯一入口，见 datasetSwitch.ts）：
 * 关闭态不存在 collection 快照，未启用时以 `collectionPermissionDisabled` 拒绝，由前端引导开启；
 * 本函数不隐式开启开关。
 *
 * @returns 变更集与最终是否发生写入。
 */
export async function updateCollectionCollaboratorsWithAuth({
  collection,
  collaborators,
  authorize
}: {
  collection: CollectionMoveResourceType;
  /** 目标完整有效协作者列表（全量替换）。 */
  collaborators: CollaboratorItemType[];
  authorize: (changedClbs: ReturnType<typeof getChangedCollaborators>) => void | Promise<void>;
}) {
  return runInTransaction(
    async (tx: DbSession) => {
      // 托管模式下 ACL 由外部同步全量替换：事务内再断言一次，路由层守卫漏掉的内部调用也拦得住。
      await assertCollectionPermissionEditable({
        teamId: collection.teamId,
        datasetId: collection.datasetId,
        tx
      });
      // 配置是启用态下的操作：关闭态不存在 collection 快照，必须先拒绝而不是隐式开启。
      await assertDatasetCollectionPermissionEnabled({
        teamId: collection.teamId,
        datasetId: collection.datasetId,
        tx
      });

      const parentClbs = await resolveCollectionParentClbs({
        teamId: collection.teamId,
        datasetId: collection.datasetId,
        parentId: collection.parentId,
        tx
      });
      const oldChildClbs = await getResourceOwnedClbs({
        resourceType: PerResourceTypeEnum.collection,
        teamId: collection.teamId,
        resourceId: String(collection._id),
        tx
      });
      const changedClbs = getChangedCollaborators({
        newRealClbs: collaborators,
        oldRealClbs: oldChildClbs
      });
      await authorize(changedClbs);

      if (changedClbs.length === 0) return { changedClbs, collaborators, updated: false };

      await resourcePermissionService.updateResourceCollaborators({
        newCollaborators: collaborators,
        resourceType: PerResourceTypeEnum.collection,
        resource: collection,
        resourceTreeAdapter: datasetCollectionResourceTreePermissionAdapter,
        oldCollaborators: oldChildClbs,
        parentCollaborators: parentClbs,
        tx
      });

      return { changedClbs, collaborators, updated: true };
    },
    {
      repos: [DatasetRepoToken, DatasetCollectionRepoToken, ResourcePermissionRepoToken],
      timeoutScope: 'commit'
    }
  );
}

/**
 * 读取 Collection 的完整有效协作者快照（物化直读），供协作设置弹窗展示。
 * 鉴权由调用方（目标 collection `read` 及以上）完成。
 * 传入 `tx` 时在同一事务内读取，供重训 / 同步在删除原集合前留存快照。
 */
export const getCollectionCollaborators = async ({
  teamId,
  collectionId,
  tx
}: {
  teamId: string;
  collectionId: string;
  tx?: DbSession;
}): Promise<CollaboratorItemType[]> => {
  return getResourceOwnedClbs({
    resourceType: PerResourceTypeEnum.collection,
    teamId,
    resourceId: collectionId,
    tx
  });
};
