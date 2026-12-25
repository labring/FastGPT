import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import { McpKeyRepoToken } from '@fastgpt/dal/db/repos/mcpKey/repo';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { ModelStatusProbeRecordRepoToken } from '@fastgpt/dal/db/repos/modelStatusProbeRecord/repo';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { OrgRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import { OrgMemberRepoToken } from '@fastgpt/dal/db/repos/orgMember/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { TmpDataRepoToken } from '@fastgpt/dal/db/repos/tmpData/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UserError } from '@fastgpt/global/common/error/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { ApiKeyAuditParams } from '@fastgpt/global/support/openapi/schema';
import type { CollaboratorIdType } from '@fastgpt/global/support/permission/collaborator';
import { OwnerRoleVal, PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { TeamMemberRoleEnum } from '@fastgpt/global/support/user/team/constant';
import type { TransferredResourceItem } from '@fastgpt/global/support/user/team/type';
import { withMemberChannelCreateLock } from '../../../core/ai/model/channel/lock';
import { deleteMemberTeamModelsInTx } from '../../../core/ai/model/cleanup';
import { transferMemberSkills } from '../../../core/ai/skill/manage/transfer';
import { findActiveAppOwnersByIds, transferMemberApps } from '../../../core/app/mongo/appTransfer';
import {
  findCollectionDatasetIds,
  transferMemberCollections
} from '../../../core/dataset/collection/mongo/collectionQuery';
import {
  type DatasetCollectionPermissionMeta,
  lockDatasetCollectionPermissionMeta,
  transferMemberDatasets
} from '../../../core/dataset/mongo/datasetTransfer';
import { transferAppApiKeys } from '../../openapi/service';
import { transferMemberOutLinks } from '../../outLink/service';
import { memberGroupService } from '../../permission/memberGroup/service';
import {
  clearMemberModelsCache,
  runWithMemberModelsCacheBudgetRecovery
} from '../../permission/model/cache';
import { orgService } from '../../permission/org/service';
import { resourcePermissionService } from '../../permission/resourcePermissionService';

/** 成员离职指定转移人时需要按资源合并的非集合权限类型；刻意排除 team 级权限以避免团队管理/创建权限越权提升。 */
const TRANSFERABLE_NON_COLLECTION_PERMISSION_TYPES: PerResourceTypeEnum[] = [
  PerResourceTypeEnum.app,
  PerResourceTypeEnum.dataset,
  PerResourceTypeEnum.agentSkill,
  PerResourceTypeEnum.model
];

const COLLECTION_ACL_BATCH_SIZE = 500;
/** 离职资源与集合 ACL 批量交接的事务超时（180s）；大集合量级下后续待拆分为 BullMQ 异步长尾。 */
export const TEAM_MEMBER_TRANSFER_TRANSACTION_TIMEOUT_MS = 180_000;

/**
 * 团队成员资源交接事务参与的仓储集合（覆盖 `execute` 及其全部被调函数内直接或通过会话断言触及的仓储）。
 * 交接结束时 `clearMemberModelsCache` 会在同方言 `activeTx` 内直接写入 `TmpDataRepoToken`，因此必须显式声明。
 */
export const TRANSFER_TEAM_MEMBER_RESOURCES_TX_REPOS = [
  TeamMemberRepoToken,
  MemberGroupRepoToken,
  GroupMemberRepoToken,
  AppRepoToken,
  OutLinkRepoToken,
  DatasetRepoToken,
  DatasetCollectionRepoToken,
  AgentSkillRepoToken,
  AIModelRepoToken,
  AIModelCatalogRepoToken,
  ModelStatusProbeRecordRepoToken,
  OpenApiRepoToken,
  McpKeyRepoToken,
  OrgRepoToken,
  OrgMemberRepoToken,
  ResourcePermissionRepoToken,
  TmpDataRepoToken
] as const;

export type TransferTeamMemberResourcesParams = {
  teamId: string;
  fromTmbId: string;
  /** 目标接收成员 ID；不传时默认转移给当前团队活跃所有者。 */
  toTmbId?: string;
  /**
   * 可选外部事务；外传时本函数不重复获取非重入的 `withMemberChannelCreateLock(fromTmbId)`，
   * 外部编排层须在外层按 `withTeamLock(teamId) → withMemberChannelCreateLock(fromTmbId) → runInTransaction` 覆盖到提交完毕。
   */
  tx?: DbSession;
};

export type TransferTeamMemberResourcesResult = {
  targetTmbId: string;
  targetUserId: string;
  targetMemberName?: string;
  isTargetTeamOwner: boolean;
  appKeyChanges: ApiKeyAuditParams[];
  disabledPersonalApiKeyCount: number;
  deletedMcpKeyCount: number;
  transferredResources: TransferredResourceItem[];
};

/**
 * 编排团队成员离职/移出时的资源与权限转移（复用外部 `tx: DbSession` 或自建事务）：
 * - 通过各领域仓储转移成员组、应用（含外链）、知识库、非托管集合与技能的所有权到目标成员（默认团队 owner）；
 * - 应用 API Key 按绑定应用当前 owner 分别交接（必须在应用所有权转移之后、同一事务内执行）；
 * - 个人 API Key 停用且不转移，个人创建的 MCP 服务凭证与个人私有团队模型在事务内清理（同时持久化 AI Proxy 分组清理意图，提交后异步清理渠道）；
 * - 目标为指定非 owner 成员时，按资源合并成员个人 ACL（核对接收人组/组织继承权限避免降级，排除团队级权限与托管/未开启集合）；
 * - 最终清理离职成员残余 ACL 时保持外部托管集合 ACL 不被本地改写。
 */
export async function transferTeamMemberResources({
  teamId,
  fromTmbId,
  toTmbId,
  tx
}: TransferTeamMemberResourcesParams): Promise<TransferTeamMemberResourcesResult> {
  const sourceTmbId = normalizeEntityId(String(fromTmbId));
  const execute = async (activeTx: DbSession): Promise<TransferTeamMemberResourcesResult> => {
    const normalizedTeamId = normalizeEntityId(String(teamId));
    const normalizedToTmbId = toTmbId ? normalizeEntityId(String(toTmbId)) : undefined;

    // 1. 解析并校验接收人：显式指定时必须是同团队活跃成员，缺省时回退到团队活跃所有者。
    const targetMember = await injectRepo(TeamMemberRepoToken).findActiveForTransfer({
      teamId: normalizedTeamId,
      tmbId: normalizedToTmbId,
      tx: activeTx
    });
    if (!targetMember) {
      return Promise.reject(normalizedToTmbId ? TeamErrEnum.userNotActive : 'owner not exist');
    }

    const targetTmbId = targetMember._id;
    if (targetTmbId === sourceTmbId) {
      return Promise.reject(new UserError('Cannot transfer resources to the leaving member'));
    }

    const isTargetTeamOwner = targetMember.role === TeamMemberRoleEnum.owner;

    // 2. 转移由离职成员担任 owner 的成员组所有权，并清理旧 owner 行避免同一群组出现双 owner。
    const transferredGroupResources = await memberGroupService.transferOwnedMemberGroups({
      teamId: normalizedTeamId,
      fromTmbId: sourceTmbId,
      toTmbId: targetTmbId,
      tx: activeTx
    });

    // 3. 转移应用所有权及离职成员创建的分享外链。
    const { ids: ownedAppIds, resources: transferredAppResources } = await transferMemberApps({
      teamId: normalizedTeamId,
      fromTmbId: sourceTmbId,
      toTmbId: targetTmbId,
      tx: activeTx
    });
    await transferMemberOutLinks({
      teamId: normalizedTeamId,
      fromTmbId: sourceTmbId,
      toTmbId: targetTmbId,
      ownedAppIds,
      findAppOwners: findActiveAppOwnersByIds,
      tx: activeTx
    });

    // 事务级知识库写锁缓存：同一事务内首次触达某知识库时递增 collectionPermissionVersion 获取写锁并读取最新状态，
    // 确保集合所有权与集合 ACL 交接与并发开启外部托管/启停集合权限互斥；事务重试时重建缓存以读取最新锁后状态。
    const lockedDatasetMetaMap = new Map<string, DatasetCollectionPermissionMeta>();
    const lockAndGetDatasetMeta = async ({
      teamId: targetTeamId,
      datasetIds,
      tx: currentTx
    }: {
      teamId: string;
      datasetIds: string[];
      tx?: DbSession;
    }): Promise<Map<string, DatasetCollectionPermissionMeta>> => {
      const unlockedIds = Array.from(
        new Set(
          datasetIds
            .filter(Boolean)
            .map((id) => normalizeEntityId(String(id)))
            .filter((id) => !lockedDatasetMetaMap.has(id))
        )
      );
      if (unlockedIds.length > 0) {
        const freshMetaMap = await lockDatasetCollectionPermissionMeta({
          teamId: targetTeamId,
          datasetIds: unlockedIds,
          tx: currentTx
        });
        for (const datasetId of unlockedIds) {
          lockedDatasetMetaMap.set(
            datasetId,
            freshMetaMap.get(datasetId) ?? {
              collectionPermissionEnabled: false,
              isPermissionSync: false
            }
          );
        }
      }
      return lockedDatasetMetaMap;
    };

    // 4. 转移知识库、非托管集合与技能所有权（集合按 _id 游标分批加锁并就地为开启集合权限的集合授予新 owner ACL）。
    const { ids: ownedDatasetIds, resources: transferredDatasetResources } =
      await transferMemberDatasets({
        teamId: normalizedTeamId,
        fromTmbId: sourceTmbId,
        toTmbId: targetTmbId,
        tx: activeTx
      });
    await transferMemberCollections({
      teamId: normalizedTeamId,
      fromTmbId: sourceTmbId,
      toTmbId: targetTmbId,
      lockDatasetMeta: lockAndGetDatasetMeta,
      onEnabledBatch: async (enabledCollectionIds) => {
        await resourcePermissionService.grantCollaboratorOnResources({
          teamId: normalizedTeamId,
          resourceTypes: [PerResourceTypeEnum.collection],
          resourceIds: enabledCollectionIds,
          collaborator: { tmbId: targetTmbId },
          permission: OwnerRoleVal,
          tx: activeTx
        });
      },
      batchSize: COLLECTION_ACL_BATCH_SIZE,
      tx: activeTx
    });
    const { ids: ownedSkillIds, resources: transferredSkillResources } = await transferMemberSkills(
      {
        teamId: normalizedTeamId,
        fromTmbId: sourceTmbId,
        toTmbId: targetTmbId,
        tx: activeTx
      }
    );

    // 5. 在应用所有权更新后的同一事务内交接应用 API Key、停用个人 API Key、删除个人创建的 MCP 服务凭证，
    // 并清理离职成员个人私有团队模型（不转移私有模型与个人 AI Proxy 渠道；同事务登记 outbox 并在提交后异步清理渠道）。
    const appKeyChanges = await transferAppApiKeys({
      teamId: normalizedTeamId,
      fromTmbIds: [sourceTmbId],
      tx: activeTx
    });
    const disabledPersonalApiKeyCount = await injectRepo(
      OpenApiRepoToken
    ).disablePersonalKeysByMembers({
      teamId: normalizedTeamId,
      tmbIds: [sourceTmbId],
      tx: activeTx
    });
    const deletedMcpKeyCount = await injectRepo(McpKeyRepoToken).deleteByMember({
      teamId: normalizedTeamId,
      tmbId: sourceTmbId,
      tx: activeTx
    });
    await deleteMemberTeamModelsInTx({
      teamId: normalizedTeamId,
      tmbId: sourceTmbId,
      tx: activeTx
    });

    // 6. 处理资源 ACL：非 owner 接收人需读取组/组织继承主体避免覆盖降级；集合 ACL 按 _id 游标分批加锁就地合并/清理，保留外部托管集合。
    const targetInheritedCollaborators: CollaboratorIdType[] = isTargetTeamOwner
      ? []
      : [
          ...(
            await memberGroupService.findMemberGroupIds({
              teamId: normalizedTeamId,
              tmbId: targetTmbId,
              tx: activeTx
            })
          ).map((groupId) => ({ groupId })),
          ...Array.from(
            await orgService.getOrgIdSetWithParentByTmbId({
              teamId: normalizedTeamId,
              tmbId: targetTmbId,
              tx: activeTx
            }),
            (orgId) => ({ orgId })
          )
        ];

    if (!isTargetTeamOwner) {
      await resourcePermissionService.transferTmbPermissions({
        teamId: normalizedTeamId,
        oldTmbId: sourceTmbId,
        newTmbId: targetTmbId,
        resourceType: TRANSFERABLE_NON_COLLECTION_PERMISSION_TYPES,
        newTmbInheritedCollaborators: targetInheritedCollaborators,
        tx: activeTx
      });
    }

    let collectionAclCursor: string | undefined;
    while (true) {
      const { items, nextCursor } = await injectRepo(
        ResourcePermissionRepoToken
      ).findCollaboratorResourcePage({
        teamId: normalizedTeamId,
        collaborator: { tmbId: sourceTmbId },
        resourceType: PerResourceTypeEnum.collection,
        afterId: collectionAclCursor,
        limit: COLLECTION_ACL_BATCH_SIZE,
        tx: activeTx
      });
      if (items.length === 0) break;

      const batchCollectionIds = Array.from(new Set(items.map((item) => item.resourceId)));
      const collectionDatasetMap = await findCollectionDatasetIds({
        teamId: normalizedTeamId,
        collectionIds: batchCollectionIds,
        tx: activeTx
      });
      const datasetMetaMap = await lockAndGetDatasetMeta({
        teamId: normalizedTeamId,
        datasetIds: Array.from(new Set(collectionDatasetMap.values())),
        tx: activeTx
      });

      const mergeableBatchIds: string[] = [];
      const deleteOnlyBatchIds: string[] = [];
      for (const collectionId of batchCollectionIds) {
        const datasetId = collectionDatasetMap.get(collectionId);
        const datasetMeta = datasetId ? datasetMetaMap.get(datasetId) : undefined;
        // 外部托管知识库的集合 ACL 由外部同步整份驱动，既不合并也不本地删除。
        if (datasetMeta?.isPermissionSync) continue;
        (!isTargetTeamOwner && datasetMeta?.collectionPermissionEnabled
          ? mergeableBatchIds
          : deleteOnlyBatchIds
        ).push(collectionId);
      }

      if (mergeableBatchIds.length > 0) {
        await resourcePermissionService.transferTmbPermissions({
          teamId: normalizedTeamId,
          oldTmbId: sourceTmbId,
          newTmbId: targetTmbId,
          resourceType: PerResourceTypeEnum.collection,
          resourceIds: mergeableBatchIds,
          newTmbInheritedCollaborators: targetInheritedCollaborators,
          tx: activeTx
        });
      }
      if (deleteOnlyBatchIds.length > 0) {
        await resourcePermissionService.deleteCollaboratorPermissions({
          teamId: normalizedTeamId,
          collaborator: { tmbId: sourceTmbId },
          resourceType: PerResourceTypeEnum.collection,
          resourceIds: deleteOnlyBatchIds,
          tx: activeTx
        });
      }

      if (!nextCursor) break;
      collectionAclCursor = nextCursor;
    }

    for (const [resourceType, resourceIds] of [
      [PerResourceTypeEnum.app, ownedAppIds],
      [PerResourceTypeEnum.dataset, ownedDatasetIds],
      [PerResourceTypeEnum.agentSkill, ownedSkillIds]
    ] as const) {
      if (resourceIds.length === 0) continue;
      await resourcePermissionService.grantCollaboratorOnResources({
        teamId: normalizedTeamId,
        resourceTypes: [resourceType],
        resourceIds,
        collaborator: { tmbId: targetTmbId },
        permission: OwnerRoleVal,
        tx: activeTx
      });
    }

    // 清理离职成员残余的非集合 ACL（含团队级权限与转给团队 owner 时的他人资源协作者权限）；
    // 集合 ACL 已在上方游标批次内就地清理（且完整保留外部托管集合授权）。
    await resourcePermissionService.deleteCollaboratorPermissions({
      teamId: normalizedTeamId,
      collaborator: { tmbId: sourceTmbId },
      excludeResourceType: PerResourceTypeEnum.collection,
      tx: activeTx
    });

    // 7. 失效团队模型权限缓存，使接收人合并后的模型权限立即生效。
    await clearMemberModelsCache({ teamId: normalizedTeamId, tx: activeTx });

    return {
      targetTmbId,
      targetUserId: targetMember.userId,
      ...(targetMember.name ? { targetMemberName: targetMember.name } : {}),
      isTargetTeamOwner,
      appKeyChanges,
      disabledPersonalApiKeyCount,
      deletedMcpKeyCount,
      transferredResources: [
        ...transferredAppResources,
        ...transferredDatasetResources,
        ...transferredSkillResources,
        ...transferredGroupResources
      ]
    };
  };

  // 统一锁序：withTeamLock(teamId) → withMemberChannelCreateLock(sourceTmbId) → runInTransaction。
  // 外传 tx 时由外层事务编排方持成员创建锁覆盖到提交完毕，此处不重复加锁；自开事务时由本函数持锁覆盖整笔事务直至提交。
  if (tx !== undefined) {
    return execute(tx);
  }
  return withMemberChannelCreateLock({
    tmbId: sourceTmbId,
    fn: () =>
      runWithMemberModelsCacheBudgetRecovery(() =>
        runInTransaction(execute, {
          repos: TRANSFER_TEAM_MEMBER_RESOURCES_TX_REPOS,
          timeoutMs: TEAM_MEMBER_TRANSFER_TRANSACTION_TIMEOUT_MS
        })
      )
  });
}
