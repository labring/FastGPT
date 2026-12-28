import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import type { CollaboratorItemType } from '@fastgpt/global/support/permission/collaborator';
import { getChangedCollaborators } from '@fastgpt/global/support/permission/utils';
import { datasetCollectionResourceTreePermissionAdapter } from '../../../core/dataset/collection/service';
import { withTeamLock } from '../../user/lock';
import { assertCollaboratorMembersNotLeft } from '../collaboratorGuard';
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
  return withTeamLock(
    { teamId: collection.teamId, waitTimeoutMs: 5000, conflictAsHttp409: true },
    async (lock) =>
      runInTransaction(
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

          // 锁 Dataset 版本后事务内重读集合权威 Owner 与继承态，阻断并发换主/离职交接后旧快照写回旧 Owner ACL。
          const [latestCollection] = await injectRepo(
            DatasetCollectionRepoToken
          ).listPermissionItemsByIds({
            teamId: collection.teamId,
            datasetId: collection.datasetId,
            ids: [String(collection._id)],
            tx
          });
          if (!latestCollection) {
            return Promise.reject(DatasetErrEnum.unExist);
          }
          if (
            normalizeEntityId(String(latestCollection.tmbId)) !==
            normalizeEntityId(String(collection.tmbId))
          ) {
            return Promise.reject(TeamErrEnum.ownerTransferConflict);
          }
          const authoritativeCollection: CollectionMoveResourceType = {
            ...collection,
            parentId: latestCollection.parentId ?? null,
            inheritPermission: latestCollection.inheritPermission,
            tmbId: latestCollection.tmbId
          };

          const parentClbs = await resolveCollectionParentClbs({
            teamId: authoritativeCollection.teamId,
            datasetId: authoritativeCollection.datasetId,
            parentId: authoritativeCollection.parentId,
            tx
          });
          const oldChildClbs = await getResourceOwnedClbs({
            resourceType: PerResourceTypeEnum.collection,
            teamId: authoritativeCollection.teamId,
            resourceId: String(authoritativeCollection._id),
            tx
          });
          const changedClbs = getChangedCollaborators({
            newRealClbs: collaborators,
            oldRealClbs: oldChildClbs
          });
          await authorize(changedClbs);

          if (changedClbs.length === 0) return { changedClbs, collaborators, updated: false };

          // 团队锁与写事务内禁止向已离职（leave）成员新增或写回个人 ACL，避免与离职事务交错残留。
          await assertCollaboratorMembersNotLeft({
            teamId: authoritativeCollection.teamId,
            tmbIds: collaborators.map((clb) => clb.tmbId),
            tx
          });

          await resourcePermissionService.updateResourceCollaborators({
            newCollaborators: collaborators,
            resourceType: PerResourceTypeEnum.collection,
            resource: authoritativeCollection,
            resourceTreeAdapter: datasetCollectionResourceTreePermissionAdapter,
            oldCollaborators: oldChildClbs,
            parentCollaborators: parentClbs,
            tx
          });

          lock.assertValid();
          return { changedClbs, collaborators, updated: true };
        },
        withMongoCommitTimeout([
          DatasetRepoToken,
          DatasetCollectionRepoToken,
          ResourcePermissionRepoToken,
          TeamMemberRepoToken
        ])
      )
  );
}

/**
 * 读取 Collection 的完整有效协作者快照（物化直读），供协作设置弹窗展示。
 * 鉴权由调用方（目标 collection `read` 及以上）完成。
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
