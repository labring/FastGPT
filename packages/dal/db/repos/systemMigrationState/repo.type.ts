import { z } from 'zod';
import {
  SystemMigrationDataSchema,
  SystemMigrationErrorSchema,
  SystemMigrationFailureDetailSchema,
  SystemMigrationProgressSchema,
  SystemMigrationResultDataSchema,
  SystemMigrationStageKeySchema,
  SystemMigrationStatusSchema,
  type SystemMigrationError,
  type SystemMigrationProgressInput,
  type SystemMigrationResultData
} from '@fastgpt/global/migration/schema';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../types';

export const SystemMigrationStateErrorReadSchema = SystemMigrationFailureDetailSchema.extend({
  stageKey: optionalNullToUndefined(SystemMigrationStageKeySchema),
  runId: z.string(),
  createdAt: PersistedDateSchema
}).pipe(SystemMigrationErrorSchema);

export const SystemMigrationStateProgressReadSchema = z
  .object({
    key: SystemMigrationStageKeySchema,
    status: SystemMigrationStatusSchema,
    params: optionalNullToUndefined(SystemMigrationDataSchema),
    current: optionalNullToUndefined(z.number().int().nonnegative()),
    total: optionalNullToUndefined(z.number().int().nonnegative()),
    updatedAt: PersistedDateSchema,
    error: optionalNullToUndefined(SystemMigrationStateErrorReadSchema)
  })
  .pipe(SystemMigrationProgressSchema);

/** 系统升级任务状态读取归一化契约（`_id` 为静态任务字符串 ID，兼容历史无时间戳夹具）。 */
export const SystemMigrationStateReadSchema = z.object({
  _id: z.string().min(1),
  status: SystemMigrationStatusSchema,
  runId: optionalNullToUndefined(z.string()),
  heartbeatAt: optionalNullToUndefined(PersistedDateSchema),
  leaseExpireAt: optionalNullToUndefined(PersistedDateSchema),
  checkpoint: optionalNullToUndefined(z.record(z.string(), z.unknown())),
  progress: optionalNullToUndefined(z.array(SystemMigrationStateProgressReadSchema)),
  result: optionalNullToUndefined(SystemMigrationResultDataSchema),
  lastError: optionalNullToUndefined(SystemMigrationStateErrorReadSchema),
  startedAt: optionalNullToUndefined(PersistedDateSchema),
  lastStartedAt: optionalNullToUndefined(PersistedDateSchema),
  completedAt: optionalNullToUndefined(PersistedDateSchema),
  createdAt: optionalNullToUndefined(PersistedDateSchema),
  updatedAt: optionalNullToUndefined(PersistedDateSchema)
});

export type SystemMigrationStateDTO = z.infer<typeof SystemMigrationStateReadSchema>;

/** `claimLease` 写后窄进度项契约：仅消费阶段键与状态，避免无关展示明细阻断租约抢占。 */
export const SystemMigrationClaimedProgressReadSchema = z.object({
  key: SystemMigrationStageKeySchema,
  status: SystemMigrationStatusSchema
});

/** `claimLease` 写后窄返回契约：仅投影抢占写入字段及执行器消费的 `checkpoint`/`progress.{key,status}`，避免无关历史脏字段在落库后抛错留下悬挂租约。 */
export const SystemMigrationClaimedLeaseReadSchema = SystemMigrationStateReadSchema.pick({
  _id: true,
  status: true,
  checkpoint: true
}).extend({
  runId: z.string(),
  heartbeatAt: PersistedDateSchema,
  leaseExpireAt: PersistedDateSchema,
  lastStartedAt: PersistedDateSchema,
  progress: optionalNullToUndefined(z.array(SystemMigrationClaimedProgressReadSchema))
});

export type SystemMigrationClaimedLeaseDTO = z.infer<typeof SystemMigrationClaimedLeaseReadSchema>;

/** 仅用于只读终态门禁检查的极窄投影校验，避免无关损坏字段阻断启动/运行期检查。 */
export const SystemMigrationStateStatusOnlyReadSchema = z.object({
  status: optionalNullToUndefined(z.string())
});

export type SystemMigrationStateEnsureEntry = {
  id: string;
  manual?: boolean;
};

export type IsSystemMigrationSucceededInput = {
  migrationId: string;
  readConsistency?: 'default' | 'majority';
} & DbReadOptions;

export type ClaimSystemMigrationLeaseInput = {
  migrationId: string;
  runId: string;
  leaseDurationMs: number;
  allowFailed?: boolean;
  /** resumable 任务：succeeded 也视为可领取，用于声明集合增长后补写新成员。 */
  allowSucceeded?: boolean;
  /** 方言门控跳过纯旧 Mongo 任务时，允许将 waiting 状态的手动任务直接领取完成。 */
  allowWaiting?: boolean;
} & DbWriteOptions;

export type RenewSystemMigrationLeaseInput = {
  migrationId: string;
  runId: string;
  leaseDurationMs: number;
  allowFailed?: boolean;
} & DbWriteOptions;

export type ActiveSystemMigrationRunInput = {
  migrationId: string;
  runId: string;
} & DbWriteOptions;

export type SaveSystemMigrationCheckpointInput = {
  migrationId: string;
  runId: string;
  checkpoint: Record<string, unknown>;
} & DbWriteOptions;

export type TouchSystemMigrationRunInput = {
  migrationId: string;
  runId: string;
  now?: Date;
} & DbWriteOptions;

export type SaveSystemMigrationStageProgressInput = {
  migrationId: string;
  runId: string;
  progress: SystemMigrationProgressInput;
} & DbWriteOptions;

export type MarkSystemMigrationSucceededInput = {
  migrationId: string;
  runId: string;
  result?: SystemMigrationResultData;
} & DbWriteOptions;

export type MarkSystemMigrationFailedInput = {
  migrationId: string;
  runId: string;
  stageKey?: string;
  lastError: SystemMigrationError;
  failedStageKeys?: readonly string[];
  now?: Date;
  tx: DbSession;
};

/** 持久化状态机终态/运行态查询与 CAS/fencing 租约仓储契约。 */
export type SystemMigrationStateRepository = {
  /** 幂等初始化静态注册表对应的状态文档，已存在文档不被覆盖。 */
  ensureStates(
    params: {
      entries: readonly SystemMigrationStateEnsureEntry[];
    } & DbWriteOptions
  ): Promise<void>;

  /** 从主库读取指定任务 ID 列表的状态，用于调度决策与依赖判断。 */
  findByIds(params: {
    migrationIds: readonly string[];
    tx?: DbSession;
  }): Promise<SystemMigrationStateDTO[]>;

  /** 窄投影 `{ status: 1 }` 判断指定任务是否已处于 succeeded 终态。 */
  isSucceeded(params: IsSystemMigrationSucceededInput): Promise<boolean>;

  /** 读取数据库主节点权威时间，用于与持久化 leaseExpireAt 对比判断租约是否过期。 */
  getServerTime(): Promise<Date>;

  /** 原子抢占可执行任务租约并写入 fencing `runId` 与服务端过期时间，仅返回执行器所需的窄视图。 */
  claimLease(
    params: ClaimSystemMigrationLeaseInput
  ): Promise<SystemMigrationClaimedLeaseDTO | null>;

  /** 校验 `runId` 持有有效租约并续期。 */
  renewLease(params: RenewSystemMigrationLeaseInput): Promise<boolean>;

  /** 检查当前 `runId` 是否仍持有未过期租约。 */
  isLeaseActive(params: ActiveSystemMigrationRunInput): Promise<boolean>;

  /** 带 `runId` fencing 保存恢复游标 `checkpoint`。 */
  saveCheckpoint(params: SaveSystemMigrationCheckpointInput): Promise<boolean>;

  /** 带 `runId` fencing 刷新运行中任务的 `updatedAt`（常与错误快照在同一事务内提交）。 */
  touchActiveRun(params: TouchSystemMigrationRunInput): Promise<boolean>;

  /** 带 `runId` fencing 更新或追加单阶段展示进度快照（兼容历史 `progress: null` 脏数据）。 */
  saveStageProgress(params: SaveSystemMigrationStageProgressInput): Promise<boolean>;

  /** 原子提交 succeeded 终态并清除旧 `runId`/`leaseExpireAt`/`lastError`。 */
  markSucceeded(params: MarkSystemMigrationSucceededInput): Promise<boolean>;

  /**
   * 在活跃事务内原子写入 failed 状态与 `lastError`，并同步标记 `stageKey` / `failedStageKeys` 对应阶段。
   * 因内部需跨主状态与阶段列表分步更新，必须传入活跃事务以保证全有或全无。
   */
  markFailed(params: MarkSystemMigrationFailedInput): Promise<boolean>;

  /** 管理员修复坏数据后将 failed 任务重置回 pending 并解除旧 lease。 */
  resetFailed(params: { migrationId: string } & DbWriteOptions): Promise<boolean>;

  /** 原子接受 waiting 状态手动任务的首次执行入队请求。 */
  enqueueManual(params: { migrationId: string } & DbWriteOptions): Promise<boolean>;
};
