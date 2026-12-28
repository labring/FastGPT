import { randomUUID } from 'node:crypto';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { OrgRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import { OrgMemberRepoToken } from '@fastgpt/dal/db/repos/orgMember/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { TeamMemberLeaveTaskRepoToken } from '@fastgpt/dal/db/repos/teamMemberLeaveTask/repo';
import type { TeamMemberLeaveTaskDTO } from '@fastgpt/dal/db/repos/teamMemberLeaveTask/repo.type';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbDialect, DbSession } from '@fastgpt/dal/db/types';
import type { Processor } from '@fastgpt/dal/redis/bullmq';
import type { TeamMemberLeaveHandoverJobData } from '@fastgpt/dal/redis/bullmq/services/teamMemberLeaveHandover';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { CollaboratorIdType } from '@fastgpt/global/support/permission/collaborator';
import { OwnerRoleVal, PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import {
  AuditResourceTypeEnum,
  buildEntityAuditResource
} from '@fastgpt/global/support/user/audit/type';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { getLogger, LogCategories } from '../../../../common/logger';
import { lockDatasetCollectionPermissionMeta } from '../../../../core/dataset/mongo/datasetTransfer';
import { memberGroupService } from '../../../permission/memberGroup/service';
import { orgService } from '../../../permission/org/service';
import { resourcePermissionService } from '../../../permission/resourcePermissionService';
import { addAuditLog } from '../../audit/util';
import { withTeamLock } from '../../lock';

const logger = getLogger(LogCategories.MODULE.USER.TEAM);

const DEFAULT_LEAVE_HANDOVER_BATCH_SIZE = 500;
const DEFAULT_LEAVE_HANDOVER_MAX_DATASETS_PER_BATCH = 50;
const DEFAULT_LEAVE_HANDOVER_LEASE_MS = 60_000;
export const LEAVE_HANDOVER_RECOVERY_MIN_AGE_MS = 60_000;

const COLLECTION_OWNER_BATCH_TX_REPOS = [
  TeamRepoToken,
  TeamMemberRepoToken,
  DatasetRepoToken,
  DatasetCollectionRepoToken,
  ResourcePermissionRepoToken,
  TeamMemberLeaveTaskRepoToken
] as const;

const COLLECTION_ACL_BATCH_TX_REPOS = [
  TeamRepoToken,
  TeamMemberRepoToken,
  DatasetRepoToken,
  DatasetCollectionRepoToken,
  ResourcePermissionRepoToken,
  MemberGroupRepoToken,
  GroupMemberRepoToken,
  OrgRepoToken,
  OrgMemberRepoToken,
  TeamMemberLeaveTaskRepoToken
] as const;

const VERIFY_SKIPPED_SYNC_TX_REPOS = [
  TeamRepoToken,
  TeamMemberRepoToken,
  DatasetRepoToken,
  TeamMemberLeaveTaskRepoToken
] as const;

/** 任务遇到不可自动恢复的数据状态异常（如活跃团队内来源成员缺失），回滚后需持久化隔离。 */
class TeamMemberLeaveTaskUnrecoverableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TeamMemberLeaveTaskUnrecoverableError';
  }
}

/** 任务当前被另一持有有效数据库租约的 Worker 占用，抛出以触发队列退避重试。 */
export class TeamMemberLeaveTaskBusyError extends Error {
  constructor(readonly taskId: string) {
    super(`Team member leave handover task is busy: ${taskId}`);
    this.name = 'TeamMemberLeaveTaskBusyError';
  }
}

/** 当前 Worker 持有的任务执行租约已过期或被抢占，必须立即回滚当前批并中止后续操作。 */
export class TeamMemberLeaveTaskLeaseLostError extends Error {
  constructor(readonly taskId: string) {
    super(`Team member leave handover task lease lost: ${taskId}`);
    this.name = 'TeamMemberLeaveTaskLeaseLostError';
  }
}

type TeamMemberLeaveExternalCleanupContext = {
  task: TeamMemberLeaveTaskDTO;
  runId: string;
  leaseMs: number;
};

type TeamMemberLeaveExternalCleanupFn = (
  ctx: TeamMemberLeaveExternalCleanupContext
) => Promise<void>;

/**
 * 统一判定当前事务方言或主数据库运行时是否支持 `team_member_leave_tasks` 异步交接仓储：
 * OceanBase 过渡期返回 `false` 并回落原同步交接路径，避免混入 Mongo 专用仓储破坏事务方言推导。
 */
export const supportsTeamMemberLeaveTask = (dialect?: DbDialect): boolean =>
  TeamMemberLeaveTaskRepoToken.supportsDialect(dialect ?? getDbRuntime().dialect);

type ResolvedEffectiveTarget = {
  targetTmbId: string;
  targetMemberName?: string;
  isTargetTeamOwner: boolean;
  didFallback: boolean;
  fallbackReason?: string;
};

type PendingFallbackAudit = {
  teamId: string;
  taskId: string;
  leavingTmbId: string;
  leavingMemberName: string;
  leavingMemberAvatar?: string;
  originalTargetTmbId: string;
  effectiveTargetTmbId: string;
  effectiveTargetName?: string;
  fallbackReason: string;
};

/**
 * 在事务内动态解析本批生效接收人：
 * - 优先沿用任务上已持久化的 `effectiveTargetTmbId`（若仍活跃且非离职者本人）；
 * - 失活时单向回退到当前团队活跃 Owner，并由调用方在同事务中持久化 `effectiveTargetTmbId / fallbackAt / fallbackReason`，
 *   杜绝原目标恢复后在 B → D → B 之间横跳。
 */
const resolveEffectiveTargetInTx = async ({
  teamId,
  fromTmbId,
  task,
  tx
}: {
  teamId: string;
  fromTmbId: string;
  task: TeamMemberLeaveTaskDTO;
  tx: DbSession;
}): Promise<ResolvedEffectiveTarget> => {
  const teamMemberRepo = injectRepo(TeamMemberRepoToken);
  const currentEffective = task.effectiveTargetTmbId;

  if (normalizeEntityId(currentEffective) !== normalizeEntityId(fromTmbId)) {
    const activeTarget = await teamMemberRepo.findActiveForTransfer({
      teamId,
      tmbId: currentEffective,
      tx
    });
    if (activeTarget) {
      return {
        targetTmbId: activeTarget._id,
        ...(activeTarget.name ? { targetMemberName: activeTarget.name } : {}),
        isTargetTeamOwner: activeTarget.role === TeamMemberRoleEnum.owner,
        didFallback: false
      };
    }
  }

  const teamOwner = await teamMemberRepo.findActiveForTransfer({
    teamId,
    tx
  });
  if (!teamOwner || normalizeEntityId(teamOwner._id) === normalizeEntityId(fromTmbId)) {
    throw new Error(`No active team owner available for leave handover task ${task._id}`);
  }

  return {
    targetTmbId: teamOwner._id,
    ...(teamOwner.name ? { targetMemberName: teamOwner.name } : {}),
    isTargetTeamOwner: true,
    didFallback: normalizeEntityId(teamOwner._id) !== normalizeEntityId(currentEffective),
    fallbackReason: 'effective_target_inactive'
  };
};

/** 锁外记录接收人失活回退的永久系统审计日志（best-effort，不阻断主链推进）。 */
const emitFallbackAuditLog = async (audit: PendingFallbackAudit): Promise<void> => {
  const memberResource = buildEntityAuditResource({
    type: AuditResourceTypeEnum.member,
    id: audit.leavingTmbId,
    name: audit.leavingMemberName,
    avatar: audit.leavingMemberAvatar
  });
  await addAuditLog({
    scope: 'system',
    teamId: audit.teamId,
    event: AuditEventEnum.CONFIRM_LEAVE_TEAM,
    ...(memberResource ? { resources: [memberResource] } : {}),
    params: {
      memberName: audit.leavingMemberName,
      transferTmbId: audit.effectiveTargetTmbId,
      ...(audit.effectiveTargetName ? { transferTargetName: audit.effectiveTargetName } : {}),
      handoverTaskId: audit.taskId,
      originalTargetTmbId: audit.originalTargetTmbId,
      fallbackReason: audit.fallbackReason
    }
  });
};

/** 批内重算接收人当前所属群组/组织继承权限来源，避免固化其本就通过团队关系继承的权限。 */
const resolveTargetInheritedCollaboratorsInTx = async ({
  teamId,
  targetTmbId,
  tx
}: {
  teamId: string;
  targetTmbId: string;
  tx: DbSession;
}): Promise<CollaboratorIdType[]> => {
  const targetGroups = await memberGroupService.getGroupsByTmbId({
    tmbId: targetTmbId,
    teamId,
    tx
  });
  const targetOrgIdSet = await orgService.getOrgIdSetWithParentByTmbId({
    tmbId: targetTmbId,
    teamId,
    tx
  });
  return [
    ...targetGroups.map((group) => ({ groupId: String(group._id) })),
    ...Array.from(targetOrgIdSet, (orgId) => ({ orgId: String(orgId) }))
  ];
};

const assertNoCorruptedPageRows = ({
  table,
  taskId,
  teamId,
  tmbId,
  page
}: {
  table: string;
  taskId: string;
  teamId: string;
  tmbId: string;
  page: {
    items: readonly unknown[];
    rawPageCount?: number;
    corruptedRowIds?: readonly string[];
    cursorCorrupted?: boolean;
  };
}) => {
  const corruptedRowIds = page.corruptedRowIds ?? [];
  const hasCountMismatch =
    page.rawPageCount !== undefined && page.rawPageCount !== page.items.length;
  if (corruptedRowIds.length > 0 || page.cursorCorrupted === true || hasCountMismatch) {
    logger.error('Corrupted rows detected during leave handover pagination; aborting batch', {
      table,
      taskId,
      teamId,
      tmbId,
      rawPageCount: page.rawPageCount,
      parsedCount: page.items.length,
      corruptedRowIds,
      cursorCorrupted: page.cursorCorrupted === true
    });
    throw new DbRecordCorruptedError({
      table,
      recordId: corruptedRowIds[0] ?? 'unknown',
      issues: [
        {
          message: `Corrupted ${table} rows during leave handover task ${taskId}: corruptedIds=${corruptedRowIds.join(',') || 'unknown'}, cursorCorrupted=${String(page.cursorCorrupted === true)}`
        }
      ]
    });
  }
};

/**
 * 团队软删/已删时，在当前有效 run 租约内安全废弃并删除临时任务；
 * 若团队已消失则直接双完成并删表，避免死循环重试。
 */
const abandonTaskForInactiveTeamInTx = async ({
  taskId,
  teamId,
  runId,
  leaseMs,
  tx
}: {
  taskId: string;
  teamId: string;
  runId: string;
  leaseMs: number;
  tx: DbSession;
}): Promise<void> => {
  const taskRepo = injectRepo(TeamMemberLeaveTaskRepoToken);
  const marked = await taskRepo.advanceProgress({
    id: taskId,
    teamId,
    runId,
    leaseMs,
    stage: 'abandonTeamDeleted',
    markAllCompleted: true,
    tx
  });
  if (!marked) {
    throw new TeamMemberLeaveTaskLeaseLostError(taskId);
  }
  await taskRepo.deleteCompletedByRun({ id: taskId, teamId, runId, tx });
};

/**
 * 执行单条成员离职异步交接任务（单执行权串行协议）：
 * - 前置基于数据库 `$$NOW` 原子抢占执行租约；
 * - 单元 A：短团队锁 + 短事务分批交接自有集合（循环 1）与剩余集合协作者 ACL（循环 2），
 *   受单批集合上限与不同 Dataset 上限双约束，跨批托管关闭自动复核回扫，每批 CAS 续租；
 * - 单元 B：锁外调用可选外部清理钩子并标记 `channelCleanupCompletedAt`；
 * - 单元 C：双完成后在短团队锁内校验租约并删除临时任务。
 */
export const processTeamMemberLeaveHandoverTask = async (
  data: TeamMemberLeaveHandoverJobData,
  options?: {
    batchSize?: number;
    maxDatasetsPerBatch?: number;
    leaseMs?: number;
    runExternalCleanup?: TeamMemberLeaveExternalCleanupFn;
  }
): Promise<void> => {
  if (!supportsTeamMemberLeaveTask()) {
    logger.warn('Skipping team member leave handover job on unsupported DB dialect', {
      taskId: data.taskId,
      teamId: data.teamId
    });
    return;
  }

  const normalizedTaskId = normalizeEntityId(String(data.taskId));
  const normalizedTeamId = normalizeEntityId(String(data.teamId));
  const batchSize = options?.batchSize ?? DEFAULT_LEAVE_HANDOVER_BATCH_SIZE;
  const maxDatasetsPerBatch = Math.max(
    1,
    options?.maxDatasetsPerBatch ?? DEFAULT_LEAVE_HANDOVER_MAX_DATASETS_PER_BATCH
  );
  const leaseMs = options?.leaseMs ?? DEFAULT_LEAVE_HANDOVER_LEASE_MS;
  const runExternalCleanup = options?.runExternalCleanup;
  const runId = randomUUID();

  const taskRepo = injectRepo(TeamMemberLeaveTaskRepoToken);
  const claimResult = await taskRepo.claimExecution({
    id: normalizedTaskId,
    teamId: normalizedTeamId,
    runId,
    leaseMs
  });
  if (claimResult.status === 'not_found') {
    return;
  }
  if (claimResult.status === 'isolated') {
    logger.warn('Skipping isolated team member leave handover task until manually cleared', {
      taskId: claimResult.taskId,
      teamId: normalizedTeamId
    });
    return;
  }
  if (claimResult.status === 'busy') {
    throw new TeamMemberLeaveTaskBusyError(normalizedTaskId);
  }
  if (claimResult.status === 'corrupted') {
    await taskRepo.isolateTask({
      id: claimResult.taskId,
      teamId: normalizedTeamId,
      runId: claimResult.runId,
      reason: claimResult.errorMessage
    });
    logger.error(
      'Corrupted team member leave handover task persistently isolated; manual inspection needed',
      {
        taskId: claimResult.taskId,
        teamId: normalizedTeamId,
        runId: claimResult.runId,
        errorMessage: claimResult.errorMessage
      }
    );
    return;
  }

  let task = claimResult.task;
  const fromTmbId = task.tmbId;

  const isolateUnrecoverableTask = async (error: Error): Promise<void> => {
    await taskRepo.isolateTask({
      id: normalizedTaskId,
      teamId: normalizedTeamId,
      runId,
      reason: error.message
    });
    logger.error(
      'Team member leave handover task persistently isolated due to unrecoverable data error',
      {
        taskId: normalizedTaskId,
        teamId: normalizedTeamId,
        tmbId: fromTmbId,
        runId,
        errorName: error.name,
        errorMessage: error.message
      }
    );
  };

  // 单元 A：短团队锁 + 短事务统一驱动三阶段状态机（Owner 分页 → ACL 分页 → 有界托管库复核），
  // 任一事务内 Dataset 写锁数量严格 <= maxDatasetsPerBatch；托管关闭在复核阶段自动重开 Owner/ACL 扫描直至彻底收敛。
  while (!task.collectionsCompletedAt) {
    let fallbackAuditToEmit: PendingFallbackAudit | undefined;
    let stepResult:
      | { action: 'done'; task?: undefined }
      | { action: 'continue'; task: TeamMemberLeaveTaskDTO | null };

    try {
      if (!task.collectionOwnersCompletedAt) {
        // 阶段 1：交接离职成员名下所有非托管自有集合的所有权与集合 Owner ACL
        stepResult = await withTeamLock(normalizedTeamId, async (lock) =>
          runInTransaction(
            async (tx) => {
              const currentTask = await taskRepo.findById({
                id: normalizedTaskId,
                teamId: normalizedTeamId,
                tx
              });
              if (!currentTask) {
                return { action: 'done' as const };
              }
              if (currentTask.runId !== runId) {
                throw new TeamMemberLeaveTaskLeaseLostError(normalizedTaskId);
              }
              if (currentTask.collectionOwnersCompletedAt) {
                return { action: 'continue' as const, task: currentTask };
              }

              const teamActive = await injectRepo(TeamRepoToken).existsActiveById({
                id: normalizedTeamId,
                tx
              });
              if (!teamActive) {
                await abandonTaskForInactiveTeamInTx({
                  taskId: normalizedTaskId,
                  teamId: normalizedTeamId,
                  runId,
                  leaseMs,
                  tx
                });
                lock.assertValid();
                return { action: 'done' as const };
              }

              const sourceMember = await injectRepo(TeamMemberRepoToken).findByTeamAndId({
                teamId: normalizedTeamId,
                id: fromTmbId,
                tx
              });
              if (!sourceMember) {
                logger.error(
                  'Source member missing in active team during collection owner handover',
                  {
                    taskId: normalizedTaskId,
                    teamId: normalizedTeamId,
                    tmbId: fromTmbId
                  }
                );
                throw new TeamMemberLeaveTaskUnrecoverableError(
                  `Leave handover source member ${fromTmbId} missing in active team ${normalizedTeamId}`
                );
              }
              if (sourceMember.status !== TeamMemberStatusEnum.leave) {
                throw new TeamMemberLeaveTaskUnrecoverableError(
                  `Leave handover member ${fromTmbId} is no longer in leave status (${String(sourceMember.status)})`
                );
              }

              const resolvedTarget = await resolveEffectiveTargetInTx({
                teamId: normalizedTeamId,
                fromTmbId,
                task: currentTask,
                tx
              });

              const collectionRepo = injectRepo(DatasetCollectionRepoToken);
              const expectedOwnerCursor = currentTask.collectionOwnerCursor ?? null;
              const page = await collectionRepo.listOwnedIdAndDatasetPage({
                teamId: normalizedTeamId,
                tmbId: fromTmbId,
                ...(expectedOwnerCursor !== null ? { afterId: expectedOwnerCursor } : {}),
                limit: batchSize,
                tx
              });
              assertNoCorruptedPageRows({
                table: 'dataset_collections',
                taskId: normalizedTaskId,
                teamId: normalizedTeamId,
                tmbId: fromTmbId,
                page
              });

              // 按出现顺序以不同 Dataset 上限截断本批，保证单批顺序写锁数严格 <= maxDatasetsPerBatch。
              const seenDatasetIds = new Set<string>();
              const batchItems: typeof page.items = [];
              let truncatedByDatasetLimit = false;
              for (const item of page.items) {
                if (
                  !seenDatasetIds.has(item.datasetId) &&
                  seenDatasetIds.size >= maxDatasetsPerBatch
                ) {
                  truncatedByDatasetLimit = true;
                  break;
                }
                seenDatasetIds.add(item.datasetId);
                batchItems.push(item);
              }
              const effectiveNextCursor = truncatedByDatasetLimit
                ? batchItems[batchItems.length - 1]?._id
                : page.nextCursor;

              const batchDatasetIds = Array.from(seenDatasetIds);
              const datasetStates =
                batchDatasetIds.length > 0
                  ? await lockDatasetCollectionPermissionMeta({
                      teamId: normalizedTeamId,
                      datasetIds: batchDatasetIds,
                      tx
                    })
                  : new Map<
                      string,
                      { isPermissionSync: boolean; collectionPermissionEnabled: boolean }
                    >();

              const batchSkippedSyncDatasetIds = batchDatasetIds.filter(
                (datasetId) => datasetStates.get(datasetId)?.isPermissionSync === true
              );

              // 过滤外部托管知识库集合；游标始终按原始页推进，保证全托管批次安全前进不死循环。
              const transferableCollections = batchItems.filter(
                (col) => !datasetStates.get(col.datasetId)?.isPermissionSync
              );

              if (transferableCollections.length > 0) {
                const transferableIds = transferableCollections.map((col) => col._id);
                await collectionRepo.transferOwnerByIds({
                  teamId: normalizedTeamId,
                  collectionIds: transferableIds,
                  fromTmbId,
                  toTmbId: resolvedTarget.targetTmbId,
                  tx
                });

                // 同事务原子清理来源成员在该批集合的全部个人 ACL，避免游标跨批后遗留旧 Owner 权限行。
                await resourcePermissionService.deleteCollaboratorPermissions({
                  teamId: normalizedTeamId,
                  collaborator: { tmbId: fromTmbId },
                  resourceType: PerResourceTypeEnum.collection,
                  resourceIds: transferableIds,
                  tx
                });

                // 仅对开启集合级权限的知识库授予新 Owner 个人 ACL（即便接收人是团队 Owner 也须补齐）。
                const enabledCollectionIds = transferableCollections
                  .filter((col) => datasetStates.get(col.datasetId)?.collectionPermissionEnabled)
                  .map((col) => col._id);
                if (enabledCollectionIds.length > 0) {
                  await resourcePermissionService.grantCollaboratorOnResources({
                    teamId: normalizedTeamId,
                    resourceTypes: [PerResourceTypeEnum.collection],
                    resourceIds: enabledCollectionIds,
                    collaborator: { tmbId: resolvedTarget.targetTmbId },
                    permission: OwnerRoleVal,
                    tx
                  });
                }
              }

              const fallbackInput =
                resolvedTarget.didFallback && resolvedTarget.fallbackReason
                  ? {
                      effectiveTargetTmbId: resolvedTarget.targetTmbId,
                      reason: resolvedTarget.fallbackReason
                    }
                  : undefined;

              const advanced = await taskRepo.advanceProgress({
                id: normalizedTaskId,
                teamId: normalizedTeamId,
                runId,
                leaseMs,
                stage: 'collectionOwners',
                expectedOwnerCursor,
                ...(effectiveNextCursor !== undefined
                  ? { collectionOwnerCursor: effectiveNextCursor }
                  : { markOwnersCompleted: true }),
                ...(batchSkippedSyncDatasetIds.length > 0
                  ? { addSkippedSyncDatasetIds: batchSkippedSyncDatasetIds }
                  : {}),
                ...(fallbackInput ? { fallback: fallbackInput } : {}),
                tx
              });
              if (!advanced) {
                throw new TeamMemberLeaveTaskLeaseLostError(normalizedTaskId);
              }

              const updatedTask = await taskRepo.findById({
                id: normalizedTaskId,
                teamId: normalizedTeamId,
                tx
              });
              if (fallbackInput) {
                const auditPayload: PendingFallbackAudit = {
                  teamId: normalizedTeamId,
                  taskId: normalizedTaskId,
                  leavingTmbId: fromTmbId,
                  leavingMemberName: sourceMember.name?.trim() || '',
                  ...(sourceMember.avatar ? { leavingMemberAvatar: sourceMember.avatar } : {}),
                  originalTargetTmbId: currentTask.targetTmbId,
                  effectiveTargetTmbId: fallbackInput.effectiveTargetTmbId,
                  ...(resolvedTarget.targetMemberName
                    ? { effectiveTargetName: resolvedTarget.targetMemberName }
                    : {}),
                  fallbackReason: fallbackInput.reason
                };
                tx.afterCommit(() => {
                  fallbackAuditToEmit = auditPayload;
                });
              }
              lock.assertValid();
              return { action: 'continue' as const, task: updatedTask };
            },
            { repos: COLLECTION_OWNER_BATCH_TX_REPOS }
          )
        );
      } else if (!task.collectionAclsScannedAt) {
        // 阶段 2：清理与合并离职成员在剩余集合上的个人协作者 ACL
        stepResult = await withTeamLock(normalizedTeamId, async (lock) =>
          runInTransaction(
            async (tx) => {
              const currentTask = await taskRepo.findById({
                id: normalizedTaskId,
                teamId: normalizedTeamId,
                tx
              });
              if (!currentTask) {
                return { action: 'done' as const };
              }
              if (currentTask.runId !== runId) {
                throw new TeamMemberLeaveTaskLeaseLostError(normalizedTaskId);
              }
              if (
                !currentTask.collectionOwnersCompletedAt ||
                currentTask.collectionAclsScannedAt ||
                currentTask.collectionsCompletedAt
              ) {
                return { action: 'continue' as const, task: currentTask };
              }

              const teamActive = await injectRepo(TeamRepoToken).existsActiveById({
                id: normalizedTeamId,
                tx
              });
              if (!teamActive) {
                await abandonTaskForInactiveTeamInTx({
                  taskId: normalizedTaskId,
                  teamId: normalizedTeamId,
                  runId,
                  leaseMs,
                  tx
                });
                lock.assertValid();
                return { action: 'done' as const };
              }

              const sourceMember = await injectRepo(TeamMemberRepoToken).findByTeamAndId({
                teamId: normalizedTeamId,
                id: fromTmbId,
                tx
              });
              if (!sourceMember) {
                logger.error(
                  'Source member missing in active team during collection ACL handover',
                  {
                    taskId: normalizedTaskId,
                    teamId: normalizedTeamId,
                    tmbId: fromTmbId
                  }
                );
                throw new TeamMemberLeaveTaskUnrecoverableError(
                  `Leave handover source member ${fromTmbId} missing in active team ${normalizedTeamId}`
                );
              }
              if (sourceMember.status !== TeamMemberStatusEnum.leave) {
                throw new TeamMemberLeaveTaskUnrecoverableError(
                  `Leave handover member ${fromTmbId} is no longer in leave status (${String(sourceMember.status)})`
                );
              }

              const resolvedTarget = await resolveEffectiveTargetInTx({
                teamId: normalizedTeamId,
                fromTmbId,
                task: currentTask,
                tx
              });

              const permRepo = injectRepo(ResourcePermissionRepoToken);
              const expectedAclCursor = currentTask.collectionAclCursor ?? null;
              const page = await permRepo.findCollaboratorResourcePage({
                teamId: normalizedTeamId,
                collaborator: { tmbId: fromTmbId },
                resourceType: PerResourceTypeEnum.collection,
                ...(expectedAclCursor !== null ? { afterId: expectedAclCursor } : {}),
                limit: batchSize,
                tx
              });
              assertNoCorruptedPageRows({
                table: 'resource_permissions',
                taskId: normalizedTaskId,
                teamId: normalizedTeamId,
                tmbId: fromTmbId,
                page
              });

              const collectionRepo = injectRepo(DatasetCollectionRepoToken);
              const uniqueResourceIds = Array.from(
                new Set(page.items.map((item) => item.resourceId))
              );
              const collectionInfos =
                uniqueResourceIds.length > 0
                  ? await collectionRepo.findPermissionSourcesByIds({
                      ids: uniqueResourceIds,
                      tx
                    })
                  : [];
              const collectionById = new Map<string, { datasetId: string; ownerTmbId: string }>();
              for (const row of collectionInfos) {
                if (normalizeEntityId(String(row.teamId)) !== normalizedTeamId) continue;
                collectionById.set(normalizeEntityId(String(row._id)), {
                  datasetId: normalizeEntityId(String(row.datasetId)),
                  ownerTmbId: normalizeEntityId(String(row.tmbId))
                });
              }

              // 同样按不同 Dataset 上限截断本批 ACL，保证顺序写锁数严格 <= maxDatasetsPerBatch 且游标精确推进。
              const seenDatasetIds = new Set<string>();
              const batchItems: typeof page.items = [];
              let truncatedByDatasetLimit = false;
              for (const item of page.items) {
                const colInfo = collectionById.get(item.resourceId);
                if (
                  colInfo &&
                  !seenDatasetIds.has(colInfo.datasetId) &&
                  seenDatasetIds.size >= maxDatasetsPerBatch
                ) {
                  truncatedByDatasetLimit = true;
                  break;
                }
                if (colInfo) {
                  seenDatasetIds.add(colInfo.datasetId);
                }
                batchItems.push(item);
              }
              const effectiveNextCursor = truncatedByDatasetLimit
                ? batchItems[batchItems.length - 1]?.id
                : page.nextCursor;

              let batchSkippedSyncDatasetIds: string[] = [];
              if (batchItems.length > 0) {
                const batchResourceIds = Array.from(
                  new Set(batchItems.map((item) => item.resourceId))
                );
                const batchDatasetIds = Array.from(seenDatasetIds);
                const datasetStates =
                  batchDatasetIds.length > 0
                    ? await lockDatasetCollectionPermissionMeta({
                        teamId: normalizedTeamId,
                        datasetIds: batchDatasetIds,
                        tx
                      })
                    : new Map<
                        string,
                        { isPermissionSync: boolean; collectionPermissionEnabled: boolean }
                      >();

                batchSkippedSyncDatasetIds = batchDatasetIds.filter(
                  (datasetId) => datasetStates.get(datasetId)?.isPermissionSync === true
                );

                // 读取来源成员在这批集合上的实际权限值，用于按真实 Owner 精确分类处理。
                const sourceRows = await permRepo.listByTeamAndTmbs({
                  teamId: normalizedTeamId,
                  tmbIds: [fromTmbId],
                  resourceTypes: [PerResourceTypeEnum.collection],
                  resourceIds: batchResourceIds,
                  tx
                });
                const sourcePermByColId = new Map<string, number>();
                for (const row of sourceRows) {
                  if (!row.resourceId) continue;
                  sourcePermByColId.set(row.resourceId, row.permission);
                }

                const ownedFallbackTransferIds: string[] = [];
                const ownedFallbackGrantOwnerAclIds: string[] = [];
                const mergeBatchIds: string[] = [];
                const deleteOnlyBatchIds: string[] = [];

                for (const colId of batchResourceIds) {
                  const colInfo = collectionById.get(colId);
                  if (!colInfo) {
                    deleteOnlyBatchIds.push(colId);
                    continue;
                  }
                  const state = datasetStates.get(colInfo.datasetId);
                  // 外部托管知识库的集合 ACL 原样保留，记录库 ID 供阶段 3 有界复核。
                  if (state?.isPermissionSync) continue;

                  // 兜底防漏：若集合仍归离职成员本人且所属库已关闭外部托管，必须先补转所有权再清理/重授 Owner ACL，严禁静默丢弃。
                  if (colInfo.ownerTmbId === fromTmbId) {
                    ownedFallbackTransferIds.push(colId);
                    if (state?.collectionPermissionEnabled) {
                      ownedFallbackGrantOwnerAclIds.push(colId);
                    }
                    continue;
                  }

                  // 若集合实际 Owner 已是第三人或接收人，来源残留的 OwnerRoleVal 仅删除，严禁把 Owner 权限合并给接收人。
                  const sourcePerm = sourcePermByColId.get(colId);
                  if (sourcePerm === OwnerRoleVal) {
                    deleteOnlyBatchIds.push(colId);
                    continue;
                  }

                  if (!state?.collectionPermissionEnabled || resolvedTarget.isTargetTeamOwner) {
                    deleteOnlyBatchIds.push(colId);
                  } else {
                    mergeBatchIds.push(colId);
                  }
                }

                if (ownedFallbackTransferIds.length > 0) {
                  await collectionRepo.transferOwnerByIds({
                    teamId: normalizedTeamId,
                    collectionIds: ownedFallbackTransferIds,
                    fromTmbId,
                    toTmbId: resolvedTarget.targetTmbId,
                    tx
                  });
                  await resourcePermissionService.deleteCollaboratorPermissions({
                    teamId: normalizedTeamId,
                    collaborator: { tmbId: fromTmbId },
                    resourceType: PerResourceTypeEnum.collection,
                    resourceIds: ownedFallbackTransferIds,
                    tx
                  });
                  if (ownedFallbackGrantOwnerAclIds.length > 0) {
                    await resourcePermissionService.grantCollaboratorOnResources({
                      teamId: normalizedTeamId,
                      resourceTypes: [PerResourceTypeEnum.collection],
                      resourceIds: ownedFallbackGrantOwnerAclIds,
                      collaborator: { tmbId: resolvedTarget.targetTmbId },
                      permission: OwnerRoleVal,
                      tx
                    });
                  }
                }

                if (mergeBatchIds.length > 0) {
                  const targetInheritedCollaborators =
                    await resolveTargetInheritedCollaboratorsInTx({
                      teamId: normalizedTeamId,
                      targetTmbId: resolvedTarget.targetTmbId,
                      tx
                    });
                  await resourcePermissionService.transferTmbPermissions({
                    teamId: normalizedTeamId,
                    oldTmbId: fromTmbId,
                    newTmbId: resolvedTarget.targetTmbId,
                    resourceType: PerResourceTypeEnum.collection,
                    resourceIds: mergeBatchIds,
                    newTmbInheritedCollaborators: targetInheritedCollaborators,
                    tx
                  });
                }

                if (deleteOnlyBatchIds.length > 0) {
                  await resourcePermissionService.deleteCollaboratorPermissions({
                    teamId: normalizedTeamId,
                    collaborator: { tmbId: fromTmbId },
                    resourceType: PerResourceTypeEnum.collection,
                    resourceIds: deleteOnlyBatchIds,
                    tx
                  });
                }
              }

              const fallbackInput =
                resolvedTarget.didFallback && resolvedTarget.fallbackReason
                  ? {
                      effectiveTargetTmbId: resolvedTarget.targetTmbId,
                      reason: resolvedTarget.fallbackReason
                    }
                  : undefined;

              const hasSkippedSyncDatasets =
                (currentTask.skippedSyncDatasetIds?.length ?? 0) > 0 ||
                batchSkippedSyncDatasetIds.length > 0;

              const advanced =
                effectiveNextCursor !== undefined
                  ? await taskRepo.advanceProgress({
                      id: normalizedTaskId,
                      teamId: normalizedTeamId,
                      runId,
                      leaseMs,
                      stage: 'collectionAcls',
                      expectedAclCursor,
                      collectionAclCursor: effectiveNextCursor,
                      ...(batchSkippedSyncDatasetIds.length > 0
                        ? { addSkippedSyncDatasetIds: batchSkippedSyncDatasetIds }
                        : {}),
                      ...(fallbackInput ? { fallback: fallbackInput } : {}),
                      tx
                    })
                  : hasSkippedSyncDatasets
                    ? await taskRepo.advanceProgress({
                        id: normalizedTaskId,
                        teamId: normalizedTeamId,
                        runId,
                        leaseMs,
                        stage: 'collectionAcls',
                        expectedAclCursor,
                        markAclsScanned: true,
                        ...(batchSkippedSyncDatasetIds.length > 0
                          ? { addSkippedSyncDatasetIds: batchSkippedSyncDatasetIds }
                          : {}),
                        ...(fallbackInput ? { fallback: fallbackInput } : {}),
                        tx
                      })
                    : await taskRepo.advanceProgress({
                        id: normalizedTaskId,
                        teamId: normalizedTeamId,
                        runId,
                        leaseMs,
                        stage: 'collectionAcls',
                        expectedAclCursor,
                        markCollectionsCompleted: true,
                        ...(fallbackInput ? { fallback: fallbackInput } : {}),
                        tx
                      });

              if (!advanced) {
                throw new TeamMemberLeaveTaskLeaseLostError(normalizedTaskId);
              }

              const updatedTask = await taskRepo.findById({
                id: normalizedTaskId,
                teamId: normalizedTeamId,
                tx
              });
              if (fallbackInput) {
                const auditPayload: PendingFallbackAudit = {
                  teamId: normalizedTeamId,
                  taskId: normalizedTaskId,
                  leavingTmbId: fromTmbId,
                  leavingMemberName: sourceMember.name?.trim() || '',
                  ...(sourceMember.avatar ? { leavingMemberAvatar: sourceMember.avatar } : {}),
                  originalTargetTmbId: currentTask.targetTmbId,
                  effectiveTargetTmbId: fallbackInput.effectiveTargetTmbId,
                  ...(resolvedTarget.targetMemberName
                    ? { effectiveTargetName: resolvedTarget.targetMemberName }
                    : {}),
                  fallbackReason: fallbackInput.reason
                };
                tx.afterCommit(() => {
                  fallbackAuditToEmit = auditPayload;
                });
              }
              lock.assertValid();
              return { action: 'continue' as const, task: updatedTask };
            },
            { repos: COLLECTION_ACL_BATCH_TX_REPOS }
          )
        );
      } else {
        // 阶段 3：有界复核全部曾跳过的外部托管知识库（每笔事务写锁严格 <= maxDatasetsPerBatch）。
        // 任一托管库已关闭则同事务重开阶段 1/2 完整扫描（覆盖无个人 ACL 与 ACL 游标已越过的集合）。
        stepResult = await withTeamLock(normalizedTeamId, async (lock) =>
          runInTransaction(
            async (tx) => {
              const currentTask = await taskRepo.findById({
                id: normalizedTaskId,
                teamId: normalizedTeamId,
                tx
              });
              if (!currentTask) {
                return { action: 'done' as const };
              }
              if (currentTask.runId !== runId) {
                throw new TeamMemberLeaveTaskLeaseLostError(normalizedTaskId);
              }
              if (
                !currentTask.collectionOwnersCompletedAt ||
                !currentTask.collectionAclsScannedAt ||
                currentTask.collectionsCompletedAt
              ) {
                return { action: 'continue' as const, task: currentTask };
              }

              const teamActive = await injectRepo(TeamRepoToken).existsActiveById({
                id: normalizedTeamId,
                tx
              });
              if (!teamActive) {
                await abandonTaskForInactiveTeamInTx({
                  taskId: normalizedTaskId,
                  teamId: normalizedTeamId,
                  runId,
                  leaseMs,
                  tx
                });
                lock.assertValid();
                return { action: 'done' as const };
              }

              const sourceMember = await injectRepo(TeamMemberRepoToken).findByTeamAndId({
                teamId: normalizedTeamId,
                id: fromTmbId,
                tx
              });
              if (!sourceMember) {
                logger.error(
                  'Source member missing in active team during skipped sync dataset verification',
                  {
                    taskId: normalizedTaskId,
                    teamId: normalizedTeamId,
                    tmbId: fromTmbId
                  }
                );
                throw new TeamMemberLeaveTaskUnrecoverableError(
                  `Leave handover source member ${fromTmbId} missing in active team ${normalizedTeamId}`
                );
              }
              if (sourceMember.status !== TeamMemberStatusEnum.leave) {
                throw new TeamMemberLeaveTaskUnrecoverableError(
                  `Leave handover member ${fromTmbId} is no longer in leave status (${String(sourceMember.status)})`
                );
              }

              const remainingSkippedIds = currentTask.skippedSyncDatasetIds ?? [];
              if (remainingSkippedIds.length === 0) {
                const completed = await taskRepo.advanceProgress({
                  id: normalizedTaskId,
                  teamId: normalizedTeamId,
                  runId,
                  leaseMs,
                  stage: 'verifySkippedSync',
                  action: 'markCollectionsCompleted',
                  tx
                });
                if (!completed) {
                  throw new TeamMemberLeaveTaskLeaseLostError(normalizedTaskId);
                }
                const updatedTask = await taskRepo.findById({
                  id: normalizedTaskId,
                  teamId: normalizedTeamId,
                  tx
                });
                lock.assertValid();
                return { action: 'continue' as const, task: updatedTask };
              }

              const batchDatasetIds = remainingSkippedIds.slice(0, maxDatasetsPerBatch);
              const datasetStates = await lockDatasetCollectionPermissionMeta({
                teamId: normalizedTeamId,
                datasetIds: batchDatasetIds,
                tx
              });

              const disabledIds = batchDatasetIds.filter(
                (datasetId) => !datasetStates.get(datasetId)?.isPermissionSync
              );
              const advanced =
                disabledIds.length > 0
                  ? await taskRepo.advanceProgress({
                      id: normalizedTaskId,
                      teamId: normalizedTeamId,
                      runId,
                      leaseMs,
                      stage: 'verifySkippedSync',
                      action: 'reopenHandover',
                      removeSkippedSyncDatasetIds: disabledIds,
                      tx
                    })
                  : remainingSkippedIds.length <= batchDatasetIds.length
                    ? await taskRepo.advanceProgress({
                        id: normalizedTaskId,
                        teamId: normalizedTeamId,
                        runId,
                        leaseMs,
                        stage: 'verifySkippedSync',
                        action: 'markCollectionsCompleted',
                        removeSkippedSyncDatasetIds: batchDatasetIds,
                        tx
                      })
                    : await taskRepo.advanceProgress({
                        id: normalizedTaskId,
                        teamId: normalizedTeamId,
                        runId,
                        leaseMs,
                        stage: 'verifySkippedSync',
                        action: 'popVerifiedBatch',
                        removeSkippedSyncDatasetIds: batchDatasetIds,
                        tx
                      });

              if (!advanced) {
                throw new TeamMemberLeaveTaskLeaseLostError(normalizedTaskId);
              }

              const updatedTask = await taskRepo.findById({
                id: normalizedTaskId,
                teamId: normalizedTeamId,
                tx
              });
              lock.assertValid();
              return { action: 'continue' as const, task: updatedTask };
            },
            { repos: VERIFY_SKIPPED_SYNC_TX_REPOS }
          )
        );
      }
    } catch (error) {
      if (
        error instanceof DbRecordCorruptedError ||
        error instanceof TeamMemberLeaveTaskUnrecoverableError
      ) {
        await isolateUnrecoverableTask(error);
        return;
      }
      throw error;
    }

    if (fallbackAuditToEmit) {
      await emitFallbackAuditLog(fallbackAuditToEmit);
    }
    if (stepResult.action === 'done' || !stepResult.task) {
      return;
    }
    task = stepResult.task;
  }

  // 单元 B：锁外外部清理扩展点（PR A 默认无外部清理，直接标记 channelCleanupCompletedAt；PR B 注入 AI Proxy 清理）。
  if (!task.channelCleanupCompletedAt) {
    if (runExternalCleanup) {
      await runExternalCleanup({ task, runId, leaseMs });
    }
    const markedCleanup = await taskRepo.advanceProgress({
      id: normalizedTaskId,
      teamId: normalizedTeamId,
      runId,
      leaseMs,
      stage: 'channelCleanup',
      markChannelCleanupCompleted: true
    });
    if (!markedCleanup) {
      throw new TeamMemberLeaveTaskLeaseLostError(normalizedTaskId);
    }
  }

  // 单元 C：集合交接与外部清理双完成后，在短团队锁内校验当前执行权并删除临时任务，解除复邀与同步守卫。
  await withTeamLock(normalizedTeamId, async (lock) => {
    const deleted = await taskRepo.deleteCompletedByRun({
      id: normalizedTaskId,
      teamId: normalizedTeamId,
      runId
    });
    if (!deleted) {
      const remaining = await taskRepo.findById({ id: normalizedTaskId, teamId: normalizedTeamId });
      if (remaining) {
        throw new TeamMemberLeaveTaskLeaseLostError(normalizedTaskId);
      }
    }
    lock.assertValid();
  });
};

export const teamMemberLeaveHandoverProcessor: Processor<TeamMemberLeaveHandoverJobData> = async (
  job
) => {
  await processTeamMemberLeaveHandoverTask(job.data);
};
