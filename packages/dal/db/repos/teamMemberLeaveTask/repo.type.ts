import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { nullishToDefault, omitUndefinedFields, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 成员离职异步交接任务领域读模型（宽出兼容历史缺失或显式 null 字段）。 */
const TeamMemberLeaveTaskBaseReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  tmbId: EntityIdSchema,
  targetTmbId: EntityIdSchema,
  effectiveTargetTmbId: EntityIdSchema,
  fallbackAt: optionalNullToUndefined(PersistedDateSchema),
  fallbackReason: optionalNullToUndefined(z.string()),
  runId: optionalNullToUndefined(z.string()),
  leaseUntil: optionalNullToUndefined(PersistedDateSchema),
  collectionOwnerCursor: optionalNullToUndefined(EntityIdSchema),
  collectionOwnersCompletedAt: optionalNullToUndefined(PersistedDateSchema),
  skippedSyncDatasetIds: optionalNullToUndefined(z.array(EntityIdSchema)),
  collectionAclCursor: optionalNullToUndefined(EntityIdSchema),
  collectionAclsScannedAt: optionalNullToUndefined(PersistedDateSchema),
  collectionsCompletedAt: optionalNullToUndefined(PersistedDateSchema),
  channelCleanupCompletedAt: optionalNullToUndefined(PersistedDateSchema),
  isolatedAt: optionalNullToUndefined(PersistedDateSchema),
  isolationError: optionalNullToUndefined(z.string()),
  createTime: nullishToDefault(PersistedDateSchema, () => new Date(0)),
  updateTime: nullishToDefault(PersistedDateSchema, () => new Date(0))
});

export const TeamMemberLeaveTaskReadSchema = TeamMemberLeaveTaskBaseReadSchema.transform(
  ({
    fallbackAt,
    fallbackReason,
    runId,
    leaseUntil,
    collectionOwnerCursor,
    collectionOwnersCompletedAt,
    skippedSyncDatasetIds,
    collectionAclCursor,
    collectionAclsScannedAt,
    collectionsCompletedAt,
    channelCleanupCompletedAt,
    isolatedAt,
    isolationError,
    ...requiredFields
  }) => ({
    ...requiredFields,
    ...omitUndefinedFields({
      fallbackAt,
      fallbackReason,
      runId,
      leaseUntil,
      collectionOwnerCursor,
      collectionOwnersCompletedAt,
      skippedSyncDatasetIds:
        skippedSyncDatasetIds && skippedSyncDatasetIds.length > 0
          ? skippedSyncDatasetIds
          : undefined,
      collectionAclCursor,
      collectionAclsScannedAt,
      collectionsCompletedAt,
      channelCleanupCompletedAt,
      isolatedAt,
      isolationError
    })
  })
);
export type TeamMemberLeaveTaskDTO = z.infer<typeof TeamMemberLeaveTaskReadSchema>;

/** 定时补偿扫描专用窄视图（仅投影 `_id` 与 `teamId`）。 */
export const TeamMemberLeaveTaskPendingRefReadSchema = TeamMemberLeaveTaskBaseReadSchema.pick({
  _id: true,
  teamId: true
});
export type TeamMemberLeaveTaskPendingRefDTO = z.infer<
  typeof TeamMemberLeaveTaskPendingRefReadSchema
>;

/** 仅投影 `tmbId` 的窄视图，供同步恢复路径按 `(teamId, tmbId)` 覆盖索引过滤。 */
export const TeamMemberLeaveTaskTmbIdReadSchema = z.object({
  tmbId: EntityIdSchema
});

/** 创建成员离职异步交接任务的严进写契约。 */
export const CreateTeamMemberLeaveTaskWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema,
  targetTmbId: EntityIdStringSchema,
  effectiveTargetTmbId: EntityIdStringSchema.optional(),
  createTime: PersistedDateSchema.optional(),
  updateTime: PersistedDateSchema.optional()
});
export type CreateTeamMemberLeaveTaskWriteInput = z.input<
  typeof CreateTeamMemberLeaveTaskWriteSchema
>;

/** 回退生效接收人的严进写契约（必须同时提供目标 ID 与非空回退原因）。 */
export const TeamMemberLeaveTaskFallbackWriteSchema = z.object({
  effectiveTargetTmbId: EntityIdStringSchema,
  reason: z.string().trim().min(1)
});
export type TeamMemberLeaveTaskFallbackInput = z.input<
  typeof TeamMemberLeaveTaskFallbackWriteSchema
>;

export type ClaimTeamMemberLeaveTaskResult =
  | { status: 'claimed'; task: TeamMemberLeaveTaskDTO }
  | { status: 'busy' }
  | { status: 'not_found' }
  | { status: 'isolated'; taskId: string }
  | { status: 'corrupted'; taskId: string; runId: string; errorMessage: string };

/**
 * 判别联合进度推进契约：强制按阶段流转（Owner 分页 → ACL 分页 → 有界托管库复核 → 外部清理），
 * 禁止跨阶段推进、跳过前置阶段或缺少预期游标/回退原因的非法写组合。
 */
export type AdvanceTeamMemberLeaveTaskProgressInput = {
  id: string;
  teamId: string;
  runId: string;
  leaseMs: number;
} & (
  | {
      stage: 'collectionOwners';
      expectedOwnerCursor: string | null;
      collectionOwnerCursor: string;
      markOwnersCompleted?: false;
      addSkippedSyncDatasetIds?: readonly string[];
      fallback?: TeamMemberLeaveTaskFallbackInput;
    }
  | {
      stage: 'collectionOwners';
      expectedOwnerCursor: string | null;
      markOwnersCompleted: true;
      collectionOwnerCursor?: never;
      addSkippedSyncDatasetIds?: readonly string[];
      fallback?: TeamMemberLeaveTaskFallbackInput;
    }
  | {
      stage: 'collectionAcls';
      expectedAclCursor: string | null;
      collectionAclCursor: string;
      markAclsScanned?: false;
      markCollectionsCompleted?: false;
      addSkippedSyncDatasetIds?: readonly string[];
      fallback?: TeamMemberLeaveTaskFallbackInput;
    }
  | {
      stage: 'collectionAcls';
      expectedAclCursor: string | null;
      markAclsScanned: true;
      collectionAclCursor?: never;
      markCollectionsCompleted?: false;
      addSkippedSyncDatasetIds?: readonly string[];
      fallback?: TeamMemberLeaveTaskFallbackInput;
    }
  | {
      stage: 'collectionAcls';
      expectedAclCursor: string | null;
      markCollectionsCompleted: true;
      collectionAclCursor?: never;
      markAclsScanned?: false;
      fallback?: TeamMemberLeaveTaskFallbackInput;
    }
  | {
      stage: 'verifySkippedSync';
      action: 'reopenHandover';
      removeSkippedSyncDatasetIds: readonly string[];
    }
  | {
      stage: 'verifySkippedSync';
      action: 'popVerifiedBatch';
      removeSkippedSyncDatasetIds: readonly string[];
    }
  | {
      stage: 'verifySkippedSync';
      action: 'markCollectionsCompleted';
      removeSkippedSyncDatasetIds?: readonly string[];
    }
  | {
      stage: 'channelCleanup';
      markChannelCleanupCompleted: true;
    }
  | {
      stage: 'abandonTeamDeleted';
      markAllCompleted: true;
    }
) &
  DbWriteOptions;

/**
 * 成员离职异步交接临时任务仓储公开契约（Phase 1A 仅提供 MongoDB 实现）。
 * 全部权威读取强制走主库（不开放 `useReadReplica`），全部执行权抢占与进度推进以数据库服务端时钟为准。
 */
export type TeamMemberLeaveTaskRepository = {
  /** 读取数据库服务端权威时间，供补偿扫描与租约计算对齐。 */
  getServerTime: () => Promise<Date>;

  /**
   * 在离职主事务内创建临时交接任务；违反 `(teamId, tmbId)` 唯一约束时抛 `DbUniqueConflictError`。
   */
  create: (
    params: { data: CreateTeamMemberLeaveTaskWriteInput } & DbWriteOptions
  ) => Promise<TeamMemberLeaveTaskDTO>;

  /** 主库按主键与团队读取单条任务；非法 ID 或不存在返回 `null`。 */
  findById: (
    params: { id: string; teamId: string } & Pick<DbReadOptions, 'tx'>
  ) => Promise<TeamMemberLeaveTaskDTO | null>;

  /**
   * 基于数据库服务端时钟原子抢占无主或租约已过期（且未隔离）的任务执行权：
   * - 成功返回 `{ status: 'claimed', task }`；
   * - 任务存在但已被持久化隔离返回 `{ status: 'isolated', taskId }`；
   * - 任务存在但被其他未过期执行者持有返回 `{ status: 'busy' }`；
   * - 任务不存在或 ID 非法返回 `{ status: 'not_found' }`；
   * - 任务抢占成功但关键字段损坏无法解析返回 `{ status: 'corrupted', taskId, runId, errorMessage }`。
   */
  claimExecution: (params: {
    id: string;
    teamId: string;
    runId: string;
    leaseMs: number;
  }) => Promise<ClaimTeamMemberLeaveTaskResult>;

  /**
   * 以 `{ _id, teamId, runId, isolatedAt: null, leaseUntil > $$NOW }` 与严格阶段/游标预期 CAS 推进任务进度并续租；
   * 命中且更新返回 `true`，失租、被抢占、条件不匹配或 ID 非法返回 `false`。
   */
  advanceProgress: (params: AdvanceTeamMemberLeaveTaskProgressInput) => Promise<boolean>;

  /**
   * 将不可自动恢复的数据损坏任务持久化隔离（写入 `isolatedAt` / `isolationError` 并释放执行租约）：
   * 保留任务记录继续维持复邀与同步 409 守卫，同时从 `iteratePendingTasks` 排除，避免 Cron 死循环重投；
   * 人工修复数据并清除 `isolatedAt` 后可恢复正常执行。
   */
  isolateTask: (
    params: {
      id: string;
      teamId: string;
      runId?: string;
      reason: string;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /**
   * 关闭外部权限托管时，在同一事务内重置该团队全部未完成集合交接且未隔离任务的扫描游标与阶段标记，
   * 使后台交接 Worker 回到 Owner 分页重新扫描，并与最终完成更新同一文档形成写冲突；非法 ID 返回 0。
   */
  reopenPendingCollectionsForTeam: (params: { teamId: string } & DbWriteOptions) => Promise<number>;

  /**
   * 在满足 `runId` 匹配、租约未过期且集合交接与外部清理双完成时原子删除任务；
   * 未命中或 ID 非法返回 `false`。
   */
  deleteCompletedByRun: (
    params: { id: string; teamId: string; runId: string } & DbWriteOptions
  ) => Promise<boolean>;

  /** 按团队批量删除该团队全部残余离职交接任务（供整队删除/注销在团队锁内调用）；非法 ID 返回 0。 */
  deleteByTeam: (params: { teamId: string } & DbWriteOptions) => Promise<number>;

  /** 主库检查指定离职成员是否存在未完结的交接任务（复邀 / 邀请状态变更守卫）；非法 ID 返回 `false`。 */
  existsByTeamAndTmb: (
    params: { teamId: string; tmbId: string } & Pick<DbReadOptions, 'tx'>
  ) => Promise<boolean>;

  /**
   * 主库检查指定成员是否正作为其他未完成集合交接任务的当前生效接收人（`collectionsCompletedAt === null`）；
   * 非法 ID 返回 `false`。
   */
  existsPendingCollectionTarget: (
    params: { teamId: string; targetTmbId: string } & Pick<DbReadOptions, 'tx'>
  ) => Promise<boolean>;

  /** 主库分片批量查询给定成员中仍存在未完结交接任务的 `tmbId` 列表（去重）；空数组或非法 ID 返回 `[]`。 */
  listActiveTmbIdsByTeamAndIds: (
    params: { teamId: string; tmbIds: readonly string[] } & Pick<DbReadOptions, 'tx'>
  ) => Promise<string[]>;

  /**
   * 按 `(createTime, _id)` 升序键集游标分批产出未隔离且 `createTime <= beforeCreateTime`（含缺失/null `createTime`）的待补偿任务窄引用。
   */
  iteratePendingTasks: (params: {
    beforeCreateTime: Date;
    batchSize?: number;
  }) => AsyncGenerator<TeamMemberLeaveTaskPendingRefDTO>;
};
