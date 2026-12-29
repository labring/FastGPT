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
import { findHandoverCollections } from '../../../../core/dataset/collection/mongo/collectionQuery';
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

const COLLECTION_BATCH_TX_REPOS = [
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

type BatchContext = {
  teamId: string;
  fromTmbId: string;
  target: ResolvedEffectiveTarget;
  cursor?: string;
  batchSize: number;
  maxDatasetsPerBatch: number;
  tx: DbSession;
};

// 两种分页均按原顺序截取前缀。即使整页为外部托管，也要按原始记录推进游标。
const lockBatch = async <T>(
  ctx: BatchContext,
  {
    page,
    datasetOf,
    idOf
  }: {
    page: { items: T[]; nextCursor?: string };
    datasetOf: (row: T) => string | undefined;
    idOf: (row: T) => string;
  }
) => {
  const datasetIds = new Set<string>();
  const items: T[] = [];
  for (const row of page.items) {
    const datasetId = datasetOf(row);
    if (datasetId && !datasetIds.has(datasetId)) {
      if (datasetIds.size >= ctx.maxDatasetsPerBatch) break;
      datasetIds.add(datasetId);
    }
    items.push(row);
  }
  const states = await lockDatasetCollectionPermissionMeta({
    teamId: ctx.teamId,
    datasetIds: [...datasetIds],
    tx: ctx.tx
  });
  const nextCursor =
    items.length < page.items.length ? idOf(items[items.length - 1]) : page.nextCursor;
  return { items, states, nextCursor: nextCursor ?? null };
};

const removeSourcePermissions = async (
  { teamId, fromTmbId, tx }: BatchContext,
  resourceIds: string[]
) => {
  if (!resourceIds.length) return;
  await resourcePermissionService.deleteCollaboratorPermissions({
    teamId,
    collaborator: { tmbId: fromTmbId },
    resourceType: PerResourceTypeEnum.collection,
    resourceIds,
    tx
  });
};

// 转移所有权、清理来源个人权限及授予新 Owner 必须同批提交。
const transferOwned = async (ctx: BatchContext, owned: { id: string; grantOwner: boolean }[]) => {
  if (!owned.length) return;
  const { teamId, fromTmbId, target, tx } = ctx;
  const collectionIds = owned.map((row) => row.id);
  await injectRepo(DatasetCollectionRepoToken).transferOwnerByIds({
    teamId,
    collectionIds,
    fromTmbId,
    toTmbId: target.targetTmbId,
    tx
  });
  await removeSourcePermissions(ctx, collectionIds);
  const resourceIds = owned.filter((row) => row.grantOwner).map((row) => row.id);
  if (resourceIds.length) {
    await resourcePermissionService.grantCollaboratorOnResources({
      teamId,
      resourceTypes: [PerResourceTypeEnum.collection],
      resourceIds,
      collaborator: { tmbId: target.targetTmbId },
      permission: OwnerRoleVal,
      tx
    });
  }
};

const transferOwnerPage = async (ctx: BatchContext) => {
  const page = await injectRepo(DatasetCollectionRepoToken).listOwnedIdAndDatasetPage({
    teamId: ctx.teamId,
    tmbId: ctx.fromTmbId,
    afterId: ctx.cursor,
    limit: ctx.batchSize,
    onRowError: 'strict',
    tx: ctx.tx
  });
  const { items, states, nextCursor } = await lockBatch(ctx, {
    page,
    datasetOf: (row) => row.datasetId,
    idOf: (row) => row._id
  });
  const owned = [];
  for (const row of items) {
    const state = states.get(row.datasetId);
    if (!state?.isPermissionSync) {
      owned.push({ id: row._id, grantOwner: Boolean(state?.collectionPermissionEnabled) });
    }
  }
  await transferOwned(ctx, owned);
  return nextCursor;
};

const transferAclPage = async (ctx: BatchContext) => {
  const { teamId, fromTmbId, target, tx } = ctx;
  const permRepo = injectRepo(ResourcePermissionRepoToken);
  const page = await permRepo.findCollaboratorResourcePage({
    teamId,
    collaborator: { tmbId: fromTmbId },
    resourceType: PerResourceTypeEnum.collection,
    afterId: ctx.cursor,
    onRowError: 'strict',
    limit: ctx.batchSize,
    tx
  });
  if (!page.items.length) return null;
  const collections = await findHandoverCollections({
    teamId,
    collectionIds: page.items.map((row) => row.resourceId),
    includeOwner: true,
    tx
  });
  const { items, states, nextCursor } = await lockBatch(ctx, {
    page,
    datasetOf: (row) => collections.get(row.resourceId)?.datasetId,
    idOf: (row) => row.id
  });
  const sources = await permRepo.listByTeamAndTmbs({
    teamId,
    tmbIds: [fromTmbId],
    resourceTypes: [PerResourceTypeEnum.collection],
    resourceIds: [...new Set(items.map((row) => row.resourceId))],
    tx
  });
  const sourceById = new Map(sources.map((row) => [row._id, row]));
  const owned = [];
  const merge: string[] = [];
  const remove: string[] = [];
  for (const { id, resourceId } of items) {
    const collection = collections.get(resourceId);
    const state = collection && states.get(collection.datasetId);
    if (state?.isPermissionSync) continue;

    // 必须逐行核对，避免同一集合的另一条 ACL 掩盖损坏的来源记录。
    const source = sourceById.get(id);
    if (!source || source.resourceId !== resourceId) {
      throw new DbRecordCorruptedError({
        table: 'resource_permissions',
        recordId: id,
        issues: [{ message: 'Cannot resolve source collection ACL during handover' }]
      });
    }
    if (collection?.tmbId === fromTmbId) {
      owned.push({ id: resourceId, grantOwner: Boolean(state?.collectionPermissionEnabled) });
    } else if (
      !state?.collectionPermissionEnabled ||
      target.isTargetTeamOwner ||
      source.permission === OwnerRoleVal
    ) {
      // 属于第三人的集合不能把残留 Owner 权限授予接收人。
      remove.push(resourceId);
    } else {
      merge.push(resourceId);
    }
  }
  await transferOwned(ctx, owned);
  if (merge.length) {
    await resourcePermissionService.transferTmbPermissions({
      teamId,
      oldTmbId: fromTmbId,
      newTmbId: target.targetTmbId,
      resourceType: PerResourceTypeEnum.collection,
      resourceIds: merge,
      onRowError: 'strict',
      newTmbInheritedCollaborators: await resolveTargetInheritedCollaboratorsInTx({
        teamId,
        targetTmbId: target.targetTmbId,
        tx
      }),
      tx
    });
  }
  await removeSourcePermissions(ctx, remove);
  return nextCursor;
};

type HandoverRun = {
  id: string;
  teamId: string;
  runId: string;
  leaseMs: number;
  batchSize: number;
  maxDatasetsPerBatch: number;
};

// 关闭外部托管会原子重置阶段和游标。每批只在事务内读取一次任务，以这个快照为准。
const processBatch = async (run: HandoverRun, tx: DbSession) => {
  const { id, teamId, runId, leaseMs, batchSize, maxDatasetsPerBatch } = run;
  const repo = injectRepo(TeamMemberLeaveTaskRepoToken);
  const task = await repo.findById({ id, teamId, tx });
  if (!task) return { done: true };
  if (task.runId !== runId) throw new TeamMemberLeaveTaskLeaseLostError(id);

  if (!(await injectRepo(TeamRepoToken).existsActiveById({ id: teamId, tx }))) {
    const removed = await repo.advanceProgress({
      id,
      teamId,
      runId,
      stage: 'abandonTeamDeleted',
      tx
    });
    if (!removed) throw new TeamMemberLeaveTaskLeaseLostError(id);
    return { done: true };
  }
  const fromTmbId = task.tmbId;
  const member = await injectRepo(TeamMemberRepoToken).findByTeamAndId({
    teamId,
    id: fromTmbId,
    tx
  });
  if (!member || member.status !== TeamMemberStatusEnum.leave) {
    throw new TeamMemberLeaveTaskUnrecoverableError(
      member
        ? `Leave handover member ${fromTmbId} is no longer in leave status (${member.status})`
        : `Leave handover source member ${fromTmbId} missing in active team ${teamId}`
    );
  }
  const target = await resolveEffectiveTargetInTx({ teamId, fromTmbId, task, tx });
  const ctx = {
    teamId,
    fromTmbId,
    target,
    cursor: task.cursor,
    batchSize,
    maxDatasetsPerBatch,
    tx
  };
  const nextCursor =
    task.stage === 'owners' ? await transferOwnerPage(ctx) : await transferAclPage(ctx);
  const fallback =
    target.didFallback && target.fallbackReason
      ? { effectiveTargetTmbId: target.targetTmbId, reason: target.fallbackReason }
      : undefined;
  const advanced = await repo.advanceProgress({
    id,
    teamId,
    runId,
    leaseMs,
    stage: task.stage,
    expectedCursor: task.cursor ?? null,
    nextCursor,
    fallback,
    tx
  });
  if (!advanced) throw new TeamMemberLeaveTaskLeaseLostError(id);

  const audit: PendingFallbackAudit | undefined = fallback && {
    teamId,
    taskId: id,
    leavingTmbId: fromTmbId,
    leavingMemberName: member.name?.trim() || '',
    leavingMemberAvatar: member.avatar,
    originalTargetTmbId: task.targetTmbId,
    effectiveTargetTmbId: fallback.effectiveTargetTmbId,
    effectiveTargetName: target.targetMemberName,
    fallbackReason: fallback.reason
  };
  return { done: task.stage === 'acls' && nextCursor === null, audit };
};

export const processTeamMemberLeaveHandoverTask = async (
  data: TeamMemberLeaveHandoverJobData,
  options?: {
    batchSize?: number;
    maxDatasetsPerBatch?: number;
    leaseMs?: number;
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
  const isolate = async (reason: string) => {
    const isolated = await taskRepo.isolateTask({
      id: normalizedTaskId,
      teamId: normalizedTeamId,
      runId,
      reason
    });
    if (!isolated) throw new TeamMemberLeaveTaskLeaseLostError(normalizedTaskId);
    logger.error('Team member leave handover task isolated; manual inspection needed', {
      taskId: normalizedTaskId,
      teamId: normalizedTeamId,
      runId,
      reason
    });
  };
  if (claimResult.status === 'corrupted') {
    await isolate(claimResult.errorMessage);
    return;
  }

  const run = {
    id: normalizedTaskId,
    teamId: normalizedTeamId,
    runId,
    leaseMs,
    batchSize,
    maxDatasetsPerBatch
  };
  // 批次间遇到短暂的成员操作时限时等锁，避免已领取的任务进入队列退避。
  const lockTarget = { teamId: run.teamId, waitTimeoutMs: 5000 };
  while (true) {
    try {
      const result = await withTeamLock(lockTarget, async (lock) =>
        runInTransaction(
          async (tx) => {
            const batch = await processBatch(run, tx);
            lock.assertValid();
            return batch;
          },
          { repos: COLLECTION_BATCH_TX_REPOS }
        )
      );
      if (result.audit) await emitFallbackAuditLog(result.audit);
      if (result.done) return;
    } catch (error) {
      if (
        error instanceof DbRecordCorruptedError ||
        error instanceof TeamMemberLeaveTaskUnrecoverableError
      ) {
        await isolate(error.message);
        return;
      }
      throw error;
    }
  }
};

export const teamMemberLeaveHandoverProcessor: Processor<TeamMemberLeaveHandoverJobData> = async (
  job
) => {
  await processTeamMemberLeaveHandoverTask(job.data);
};
