import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import { McpKeyRepoToken } from '@fastgpt/dal/db/repos/mcpKey/repo';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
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
import { transferMemberSkills } from '../../../core/ai/skill/manage/transfer';
import { findActiveAppOwnersByIds, transferMemberApps } from '../../../core/app/mongo/appTransfer';
import { transferMemberCollections } from '../../../core/dataset/collection/mongo/collectionQuery';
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
import { withTeamLock } from '../lock';
import { withMemberLeaveWriteFence } from '../memberWriteBarrier';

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
 * 成员离职 Stage 0 核心资源同步交接事务参与的仓储集合（不含海量集合 `DatasetCollectionRepoToken`）。
 * 交接结束时 `clearMemberModelsCache` 会在同方言 `activeTx` 内直接写入 `TmpDataRepoToken`，因此必须显式声明。
 */
const TRANSFER_CORE_MEMBER_RESOURCES_TX_REPOS = [
  TeamMemberRepoToken,
  MemberGroupRepoToken,
  GroupMemberRepoToken,
  AppRepoToken,
  OutLinkRepoToken,
  DatasetRepoToken,
  AgentSkillRepoToken,
  OpenApiRepoToken,
  McpKeyRepoToken,
  OrgRepoToken,
  OrgMemberRepoToken,
  ResourcePermissionRepoToken,
  TmpDataRepoToken
] as const;

/**
 * 完整同步交接事务参与的仓储集合（含集合所有权与集合 ACL，供 OceanBase 过渡期与直接调用方复用）。
 */
export const TRANSFER_TEAM_MEMBER_RESOURCES_TX_REPOS = [
  ...TRANSFER_CORE_MEMBER_RESOURCES_TX_REPOS,
  DatasetCollectionRepoToken
] as const;

export type TransferTeamMemberResourcesParams = {
  teamId: string;
  fromTmbId: string;
  /** 目标接收成员 ID；不传时默认转移给当前团队活跃所有者。 */
  toTmbId?: string;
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

export type TransferCoreMemberResourcesInTxResult = TransferTeamMemberResourcesResult & {
  targetInheritedCollaborators: CollaboratorIdType[];
};

/**
 * 同步安全切离成员的核心资源与非集合权限（必须在已开启的事务 `tx` 内调用）：
 * - 校验目标活跃接收人；
 * - 转移成员组 Owner、应用、外链、知识库、Skill、应用 API Key；
 * - 停用个人 API Key、删除个人 MCP Key；
 * - 合并非集合 ACL（核对接收人组/组织继承避免降级）、授予 app/dataset/skill 新 Owner ACL、清理残余非集合 ACL；
 * - 失效团队模型权限缓存。
 *
 * 集合所有权与集合个人 ACL 不在此函数内处理：Stage 0 异步路径交由 `leaveHandover` 后台分批收敛，
 * 同步回落路径由 `transferTeamMemberResources` 在同一事务内接续处理。
 */
export async function transferCoreMemberResourcesInTx({
  teamId,
  fromTmbId,
  toTmbId,
  tx
}: {
  teamId: string;
  fromTmbId: string;
  toTmbId?: string;
  tx: DbSession;
}): Promise<TransferCoreMemberResourcesInTxResult> {
  const normalizedTeamId = normalizeEntityId(String(teamId));
  const sourceTmbId = normalizeEntityId(String(fromTmbId));
  const normalizedToTmbId = toTmbId ? normalizeEntityId(String(toTmbId)) : undefined;

  // 1. 解析并校验接收人：显式指定时必须是同团队活跃成员，缺省时回退到团队活跃所有者。
  const targetMember = await injectRepo(TeamMemberRepoToken).findActiveForTransfer({
    teamId: normalizedTeamId,
    tmbId: normalizedToTmbId,
    tx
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
    tx
  });

  // 3. 转移应用所有权及离职成员创建的分享外链。
  const { ids: ownedAppIds, resources: transferredAppResources } = await transferMemberApps({
    teamId: normalizedTeamId,
    fromTmbId: sourceTmbId,
    toTmbId: targetTmbId,
    tx
  });
  await transferMemberOutLinks({
    teamId: normalizedTeamId,
    fromTmbId: sourceTmbId,
    toTmbId: targetTmbId,
    ownedAppIds,
    findAppOwners: findActiveAppOwnersByIds,
    tx
  });

  // 4. 转移知识库与技能所有权。
  const { ids: ownedDatasetIds, resources: transferredDatasetResources } =
    await transferMemberDatasets({
      teamId: normalizedTeamId,
      fromTmbId: sourceTmbId,
      toTmbId: targetTmbId,
      tx
    });
  const { ids: ownedSkillIds, resources: transferredSkillResources } = await transferMemberSkills({
    teamId: normalizedTeamId,
    fromTmbId: sourceTmbId,
    toTmbId: targetTmbId,
    tx
  });

  // 5. 在应用所有权更新后的同一事务内交接应用 API Key、停用个人 API Key 并删除个人创建的 MCP 服务凭证。
  const appKeyChanges = await transferAppApiKeys({
    teamId: normalizedTeamId,
    fromTmbIds: [sourceTmbId],
    tx
  });
  const disabledPersonalApiKeyCount = await injectRepo(
    OpenApiRepoToken
  ).disablePersonalKeysByMembers({
    teamId: normalizedTeamId,
    tmbIds: [sourceTmbId],
    tx
  });
  const deletedMcpKeyCount = await injectRepo(McpKeyRepoToken).deleteByMember({
    teamId: normalizedTeamId,
    tmbId: sourceTmbId,
    tx
  });

  // 6. 合并非集合 ACL（排除 team 级权限），授予新 Owner ACL，并清理离职成员残余非集合 ACL。
  const targetInheritedCollaborators: CollaboratorIdType[] = isTargetTeamOwner
    ? []
    : [
        ...(
          await memberGroupService.findMemberGroupIds({
            teamId: normalizedTeamId,
            tmbId: targetTmbId,
            tx
          })
        ).map((groupId) => ({ groupId })),
        ...Array.from(
          await orgService.getOrgIdSetWithParentByTmbId({
            teamId: normalizedTeamId,
            tmbId: targetTmbId,
            tx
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
      tx
    });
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
      tx
    });
  }

  // 清理离职成员残余的非集合 ACL（含团队级权限与转给团队 owner 时的他人资源协作者权限）。
  await resourcePermissionService.deleteCollaboratorPermissions({
    teamId: normalizedTeamId,
    collaborator: { tmbId: sourceTmbId },
    excludeResourceType: PerResourceTypeEnum.collection,
    tx
  });

  // 7. 失效团队模型权限缓存，使接收人合并后的模型权限立即生效。
  await clearMemberModelsCache({ teamId: normalizedTeamId, tx });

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
    ],
    targetInheritedCollaborators
  };
}

/**
 * 在 Stage 0 离职事务内用至多两次窄投影 `_id` 索引探测离职成员是否存在待交接的自有集合或集合个人 ACL；
 * 优先走不解析业务字段的原生 exists 探测，避免历史坏行（缺 `datasetId` 或非法 `resourceId`）被 `parseList` 跳过而误判空任务。
 */
export async function hasPendingCollectionHandoverInTx({
  teamId,
  tmbId,
  tx
}: {
  teamId: string;
  tmbId: string;
  tx: DbSession;
}): Promise<boolean> {
  const normalizedTeamId = normalizeEntityId(String(teamId));
  const normalizedTmbId = normalizeEntityId(String(tmbId));

  const collectionRepo = injectRepo(DatasetCollectionRepoToken);
  if (collectionRepo.existsOwnedByMember) {
    const hasOwned = await collectionRepo.existsOwnedByMember({
      teamId: normalizedTeamId,
      tmbId: normalizedTmbId,
      tx
    });
    if (hasOwned) return true;
  } else {
    const ownedPage = await collectionRepo.listOwnedIdAndDatasetPage({
      teamId: normalizedTeamId,
      tmbId: normalizedTmbId,
      limit: 1,
      tx
    });
    if (
      ownedPage.items.length > 0 ||
      ownedPage.nextCursor !== undefined ||
      (ownedPage.corruptedRowIds?.length ?? 0) > 0 ||
      ownedPage.cursorCorrupted === true
    ) {
      return true;
    }
  }

  const permRepo = injectRepo(ResourcePermissionRepoToken);
  if (permRepo.existsCollectionCollaboratorAcl) {
    return permRepo.existsCollectionCollaboratorAcl({
      teamId: normalizedTeamId,
      tmbId: normalizedTmbId,
      tx
    });
  }

  const aclPage = await permRepo.findCollaboratorResourcePage({
    teamId: normalizedTeamId,
    collaborator: { tmbId: normalizedTmbId },
    resourceType: PerResourceTypeEnum.collection,
    limit: 1,
    tx
  });
  return (
    aclPage.items.length > 0 ||
    aclPage.nextCursor !== undefined ||
    (aclPage.corruptedRowIds?.length ?? 0) > 0 ||
    aclPage.cursorCorrupted === true
  );
}

/**
 * 编排团队成员离职/移出时的完整同步资源与权限转移（复用外部 `tx: DbSession` 或自建事务）：
 * 复用 `transferCoreMemberResourcesInTx` 完成核心资源与非集合 ACL 切离，并在同一事务内同步转移
 * 非托管集合所有权与集合个人 ACL（供 OceanBase 过渡期回落与直接同步调用方使用）。
 */
export async function transferTeamMemberResources({
  teamId,
  fromTmbId,
  toTmbId,
  tx
}: TransferTeamMemberResourcesParams): Promise<TransferTeamMemberResourcesResult> {
  const execute = async (activeTx: DbSession): Promise<TransferTeamMemberResourcesResult> => {
    const normalizedTeamId = normalizeEntityId(String(teamId));
    const sourceTmbId = normalizeEntityId(String(fromTmbId));

    const { targetInheritedCollaborators, ...coreResult } = await transferCoreMemberResourcesInTx({
      teamId: normalizedTeamId,
      fromTmbId: sourceTmbId,
      toTmbId,
      tx: activeTx
    });
    const { targetTmbId, isTargetTeamOwner } = coreResult;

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

    // 1. 转移非托管集合所有权，并就地清理来源个人 ACL、为开启集合权限的集合授予新 owner ACL。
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

    // 2. 按 _id 游标分批处理剩余集合个人协作者 ACL，保留外部托管集合，禁止合并残留 Owner ACL。
    let collectionAclCursor: string | undefined;
    const permRepo = injectRepo(ResourcePermissionRepoToken);
    const collectionRepo = injectRepo(DatasetCollectionRepoToken);
    while (true) {
      const { items, nextCursor } = await permRepo.findCollaboratorResourcePage({
        teamId: normalizedTeamId,
        collaborator: { tmbId: sourceTmbId },
        resourceType: PerResourceTypeEnum.collection,
        afterId: collectionAclCursor,
        limit: COLLECTION_ACL_BATCH_SIZE,
        tx: activeTx
      });
      if (items.length === 0) {
        if (!nextCursor) break;
        collectionAclCursor = nextCursor;
        continue;
      }

      const batchCollectionIds = Array.from(
        new Set(items.map((item) => normalizeEntityId(String(item.resourceId))))
      );
      const sources = await collectionRepo.findPermissionSourcesByIds({
        ids: batchCollectionIds,
        tx: activeTx
      });
      const collectionDatasetMap = new Map<string, string>();
      for (const row of sources) {
        if (normalizeEntityId(String(row.teamId)) !== normalizedTeamId) continue;
        collectionDatasetMap.set(
          normalizeEntityId(String(row._id)),
          normalizeEntityId(String(row.datasetId))
        );
      }

      const datasetMetaMap = await lockAndGetDatasetMeta({
        teamId: normalizedTeamId,
        datasetIds: Array.from(new Set(collectionDatasetMap.values())),
        tx: activeTx
      });

      const sourceAclRows = await permRepo.listByTeamAndTmbs({
        teamId: normalizedTeamId,
        tmbIds: [sourceTmbId],
        resourceTypes: [PerResourceTypeEnum.collection],
        resourceIds: batchCollectionIds,
        tx: activeTx
      });
      const sourcePermissionMap = new Map<string, number>();
      for (const row of sourceAclRows) {
        if (row.resourceId !== undefined) {
          sourcePermissionMap.set(normalizeEntityId(String(row.resourceId)), row.permission);
        }
      }

      const mergeableBatchIds: string[] = [];
      const deleteOnlyBatchIds: string[] = [];
      for (const collectionId of batchCollectionIds) {
        const datasetId = collectionDatasetMap.get(collectionId);
        const datasetMeta = datasetId ? datasetMetaMap.get(datasetId) : undefined;
        // 外部托管知识库的集合 ACL 由外部同步整份驱动，既不合并也不本地删除。
        if (datasetMeta?.isPermissionSync) continue;
        if (sourcePermissionMap.get(collectionId) === OwnerRoleVal) {
          deleteOnlyBatchIds.push(collectionId);
          continue;
        }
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

    return coreResult;
  };

  if (tx !== undefined) {
    return execute(tx);
  }
  const normalizedTeamId = normalizeEntityId(String(teamId));
  const sourceTmbId = normalizeEntityId(String(fromTmbId));
  // 锁顺序严格固定为：成员离职写栅栏 → 团队锁 → DB 事务，且预算超限释放双锁后再在事务外清缓存重试。
  return runWithMemberModelsCacheBudgetRecovery(() =>
    withMemberLeaveWriteFence({
      teamId: normalizedTeamId,
      tmbId: sourceTmbId,
      fn: (fence) =>
        withTeamLock(normalizedTeamId, () =>
          runInTransaction(
            async (activeTx) => {
              await fence.verifyValid();
              const result = await execute(activeTx);
              await fence.verifyValid();
              return result;
            },
            {
              repos: TRANSFER_TEAM_MEMBER_RESOURCES_TX_REPOS,
              timeoutMs: TEAM_MEMBER_TRANSFER_TRANSACTION_TIMEOUT_MS
            }
          )
        )
    })
  );
}
