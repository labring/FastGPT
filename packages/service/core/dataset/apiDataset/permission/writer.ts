import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import type { DatasetPermissionLockDTO } from '@fastgpt/dal/db/repos/dataset/repo.type';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { DatasetCollectionTreeNodeDTO } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import {
  resourcePermissionService,
  type ResourceTreePermissionAdapter
} from '../../../../support/permission/resourcePermissionService';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { isPermissionSyncDataset } from '@fastgpt/global/core/dataset/apiDataset/utils';
import type { ApiDatasetServerType } from '@fastgpt/global/core/dataset/apiDataset/type';
import type { CollaboratorItemType } from '@fastgpt/global/support/permission/collaborator';
import { isEqual } from 'lodash-es';
import { getPermissionSubjectKey } from './resolver';
import { assertPermissionSyncActive, PermissionSyncStaleRoundError } from './utils';
import type { CollectionPermissionTargetState } from './types';
import type { RedisLeaseContext } from '@fastgpt/dal/redis/caches';

const datasetRepo = injectRepo(DatasetRepoToken);
const datasetCollectionRepo = injectRepo(DatasetCollectionRepoToken);

/** 协作者集合比较键：subject + role。ACL 行里存的就是这两项。 */
const collaboratorKey = (collaborator: CollaboratorItemType) =>
  `${getPermissionSubjectKey(collaborator)}:${collaborator.permission}`;

/**
 * 比较两组协作者是否等价：subject + role 相同即可，与顺序无关；重复项视为不同集合。
 * 只用于判断「要不要写库 / 要不要物化子树」，不参与授权判断。
 */
export const isSameCollaboratorSet = (a: CollaboratorItemType[], b: CollaboratorItemType[]) => {
  if (a.length !== b.length) return false;
  const keys = new Set(a.map(collaboratorKey));
  if (keys.size !== new Set(b.map(collaboratorKey)).size) return false;
  return b.every((item) => keys.has(collaboratorKey(item)));
};

/**
 * 在一个事务里写入本轮目标态，三步一起提交：要么全部生效，要么全部回滚。
 *
 * 1. 全量替换这批节点的 ACL 行；
 * 2. 把它们翻成独立态（`inheritPermission=false`），此后只认自己的 ACL；
 * 3. 对 ACL 真的变了的目录，把新 ACL 物化给仍在继承它的后代。
 *
 * 同轮内父子目录都被改时不需要按层级排序，`states` 顺序无所谓：
 * 第 2 步先把所有目标节点都翻成独立态，第 3 步的遍历只收 `inheritPermission=true`
 * 且不在 `stopResourceIds` 里的孩子，所以父目录物化到子目录就停，子目录及其后代
 * 由子目录自己那次调用按它的新 ACL 处理。父子两次物化互不重叠，先做谁结果都一样。
 *
 * `stopResourceIds` 包含两类传播边界：
 * - 本轮拿到明确目标态的节点：它们自己已是独立态，物化子树时不能越过它们去改它们下面的节点；
 * - 本轮拉取失败的节点（`preserveResourceIds`）：即使当前仍为继承态，也不能被父目录的新 ACL 覆写。
 *
 * 调用方已在事务内时传入 `tx` 复用同一事务；缺省时函数自建事务。
 */
export type ApplyCollectionPermissionStatesDeps = {
  bumpCollectionPermissionVersion?: (params: {
    datasetId: string;
    teamId: string;
    tx?: DbSession;
  }) => Promise<DatasetPermissionLockDTO | null>;
  replaceResources?: (params: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    resources: Array<{
      resourceId: string;
      collaborators: CollaboratorItemType[];
    }>;
    tx: DbSession;
  }) => Promise<void>;
  markCollectionsIndependent?: (params: {
    teamId: string;
    datasetId: string;
    collectionIds: string[];
    tx?: DbSession;
  }) => Promise<void>;
  findCollectionDatasetId?: (params: {
    teamId: string;
    collectionId: string;
    tx?: DbSession;
  }) => Promise<string | undefined>;
  findDirectChildren?: (params: {
    teamId: string;
    datasetId?: string;
    parentIds: string[];
    tx?: DbSession;
  }) => Promise<DatasetCollectionTreeNodeDTO[]>;
  syncTreePermissions?: (params: {
    resource: {
      _id: string;
      type: DatasetCollectionTypeEnum;
      teamId: string;
      datasetId?: string;
      parentId?: string | null;
      inheritPermission?: boolean;
    };
    resourceType: PerResourceTypeEnum;
    resourceTreeAdapter: ResourceTreePermissionAdapter;
    oldParentCollaborators: CollaboratorItemType[];
    newParentCollaborators: CollaboratorItemType[];
    stopResourceIds?: ReadonlySet<string>;
    tx: DbSession;
  }) => Promise<void>;
};

export const applyCollectionPermissionStates = async ({
  teamId,
  datasetId,
  states,
  preserveResourceIds,
  expectedApiDatasetServer,
  deadlineAt,
  lease,
  tx,
  deps
}: {
  teamId: string;
  datasetId: string;
  states: CollectionPermissionTargetState[];
  /** 本轮拉取失败、需保留原 ACL 的集合 ID；并入传播边界防止被父目录物化改写。 */
  preserveResourceIds?: Iterable<string>;
  /** 本轮抓取所依据的托管配置；写事务内锁库重读后必须仍一致。 */
  expectedApiDatasetServer: ApiDatasetServerType;
  /** 本轮截止时间；到达后不再写库。 */
  deadlineAt?: number;
  /** 同库租约上下文；丢失后停止后续写入。已提交的事务无法回滚，靠下一个检查点收敛。 */
  lease?: RedisLeaseContext;
  /** 调用方已开启事务时传入，复用同一事务；缺省时函数自建事务。 */
  tx?: DbSession;
  /** 仓储与协同函数注入点；缺省绑定默认 Mongo 仓储适配层。 */
  deps?: ApplyCollectionPermissionStatesDeps;
}): Promise<{ updated: number }> => {
  const bumpCollectionPermissionVersion =
    deps?.bumpCollectionPermissionVersion ??
    ((params) => datasetRepo.bumpCollectionPermissionVersion(params));
  const replaceResources =
    deps?.replaceResources ??
    ((params) => injectRepo(ResourcePermissionRepoToken).replaceResources(params));
  const markCollectionsIndependent =
    deps?.markCollectionsIndependent ?? ((params) => datasetCollectionRepo.markIndependent(params));
  const findCollectionDatasetId =
    deps?.findCollectionDatasetId ?? ((params) => datasetCollectionRepo.findDatasetIdById(params));
  const findDirectChildren =
    deps?.findDirectChildren ?? ((params) => datasetCollectionRepo.findDirectChildren(params));
  const resourceTreeAdapter: ResourceTreePermissionAdapter = {
    txRepos: [DatasetCollectionRepoToken],
    findCollectionDatasetId,
    findDirectChildren
  };
  const syncTreePermissions =
    deps?.syncTreePermissions ??
    ((params) => resourcePermissionService.syncResourceTreePermissions(params));

  const changedStates = states.filter((state) => state.changed);
  if (changedStates.length === 0) return { updated: 0 };

  assertPermissionSyncActive({ deadlineAt, lease });

  const stopResourceIds = new Set<string>([
    ...states.map((state) => state.collectionId),
    ...(preserveResourceIds ?? [])
  ]);

  const run = async (writeTx: DbSession) => {
    // 事务可能被 driver 重试，检查放在回调内才能覆盖每一次重试。
    assertPermissionSyncActive({ deadlineAt, lease });

    // 锁 dataset 文档并重读托管状态：抓取期间若关闭托管（或改了外部配置），
    // 这类写入与本次 $inc 冲突，driver 重试后在这里看到新值并丢弃旧轮次，
    // 否则旧目标态会整集覆盖关闭后人工修改的 ACL。
    const dataset = await bumpCollectionPermissionVersion({
      datasetId,
      teamId,
      tx: writeTx
    });
    if (!dataset) throw DatasetErrEnum.unExist;
    if (
      dataset.collectionPermissionTask ||
      !isPermissionSyncDataset(dataset.apiDatasetServer) ||
      !isEqual(dataset.apiDatasetServer, expectedApiDatasetServer)
    ) {
      throw new PermissionSyncStaleRoundError();
    }

    await replaceResources({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resources: changedStates.map((state) => ({
        resourceId: state.collectionId,
        collaborators: state.collaborators
      })),
      tx: writeTx
    });

    await markCollectionsIndependent({
      teamId,
      datasetId,
      collectionIds: changedStates.map((state) => state.collectionId),
      tx: writeTx
    });

    for (const state of changedStates) {
      // 只有目录的 ACL 真的变了，才需要把新 ACL 物化给需要跟随的继承态后代
      if (
        state.type !== DatasetCollectionTypeEnum.folder ||
        isSameCollaboratorSet(state.currentCollaborators, state.collaborators)
      ) {
        continue;
      }
      assertPermissionSyncActive({ deadlineAt, lease });
      await syncTreePermissions({
        resource: {
          _id: state.collectionId,
          type: DatasetCollectionTypeEnum.folder,
          teamId,
          datasetId,
          parentId: state.parentId,
          inheritPermission: true
        },
        resourceType: PerResourceTypeEnum.collection,
        resourceTreeAdapter,
        oldParentCollaborators: state.currentCollaborators,
        newParentCollaborators: state.collaborators,
        stopResourceIds,
        tx: writeTx
      });
    }

    // 回调结束即提交（自建事务时），这是提交前最后一个应用层检查点：租约已丢失时
    // 必须让事务回滚，否则本轮写入会在新任务开始后再落地。
    assertPermissionSyncActive({ deadlineAt, lease });
  };

  if (tx) {
    await run(tx);
  } else {
    await runInTransaction(run, {
      repos: [DatasetRepoToken, DatasetCollectionRepoToken, ResourcePermissionRepoToken]
    });
  }

  // 覆盖「提交过程中租约才丢失」的窗口：写入可能已经落库，抛出取消让调用方按失败处理，
  // 由下一轮同步收敛，不能把结果当成成功。
  assertPermissionSyncActive({ deadlineAt, lease });

  return { updated: changedStates.length };
};
