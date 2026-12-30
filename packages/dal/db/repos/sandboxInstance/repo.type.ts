import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { SANDBOX_PROVIDER } from '@fastgpt/global/core/ai/sandbox/constants';
import { resolveSandboxImage } from '@fastgpt/global/core/ai/sandbox/image';
import {
  SandboxInstanceStatusReadSchema,
  SandboxLimitSchema,
  SandboxOperationTypeReadSchema,
  SandboxProviderSchema,
  SandboxSourceTypeReadSchema,
  SandboxSourceTypeWriteSchema,
  SandboxStableStatusReadSchema,
  SandboxVolumeSchema,
  type SandboxImageStoredForm,
  type SandboxInstanceStatusType,
  type SandboxOperationType,
  type SandboxSourceType,
  type SandboxStableStatusType,
  type SandboxTransitionalStatusType
} from '@fastgpt/global/core/ai/sandbox/type';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

const optionalFiniteNumber = z.preprocess(
  (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined),
  z.number().optional()
);

const optionalNonNegativeInt = z.preprocess(
  (v) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined),
  z.number().int().nonnegative().optional()
);

/** 宽容解析无结构 `Mixed` 字段或权威窄读中的字符串：仅保留 `string`，非字符串与 `null` 统一归约为 `undefined`。 */
const optionalTolerantString = z.preprocess(
  (value) => (typeof value === 'string' ? value : undefined),
  z.string().optional()
);

/** 宽容解析历史 `Mixed` 归档元数据中的日期字段：仅接受有效 `Date` 或有效 ISO 字符串，绝不把 `0`/`null`/`false` 强转为 1970。 */
const optionalTolerantPersistedDate = z.preprocess((value) => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }
  return undefined;
}, PersistedDateSchema.optional());

const MAX_MIXED_TRAVERSAL_DEPTH = 8;

const isPlainRecord = (value: unknown): value is object =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date);

const collectRecords = (value: unknown, out: object[], depth = 0): void => {
  if (depth > MAX_MIXED_TRAVERSAL_DEPTH) return;
  if (Array.isArray(value)) {
    for (const item of value) {
      collectRecords(item, out, depth + 1);
    }
    return;
  }
  if (isPlainRecord(value)) {
    out.push(value);
  }
};

const collectNonEmptyStrings = (value: unknown, out: string[], depth = 0): void => {
  if (depth > MAX_MIXED_TRAVERSAL_DEPTH) return;
  if (typeof value === 'string') {
    if (value.length > 0) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectNonEmptyStrings(item, out, depth + 1);
    }
  }
};

const normalizeOrphanVolumeRecords = (value: unknown): object[] | undefined => {
  const records: object[] = [];
  collectRecords(value, records);
  if (records.length === 0) {
    return Array.isArray(value) ? [] : undefined;
  }
  const normalized: object[] = [];
  for (const record of records) {
    if ('claimName' in record && Array.isArray(record.claimName)) {
      const names: string[] = [];
      collectNonEmptyStrings(record.claimName, names);
      if (names.length > 0) {
        for (const claimName of names) {
          normalized.push({ claimName });
        }
      } else {
        normalized.push({ claimName: undefined });
      }
    } else {
      normalized.push(record);
    }
  }
  return normalized;
};

const collectOrphanVolumeRecordsFromStorage = (value: unknown): object[] => {
  const storages: object[] = [];
  collectRecords(value, storages);
  const volumes: object[] = [];
  for (const storage of storages) {
    if ('volumes' in storage) {
      const normalized = normalizeOrphanVolumeRecords(storage.volumes);
      if (normalized) {
        volumes.push(...normalized);
      }
    }
  }
  return volumes;
};

/**
 * 从原始持久化文档的 `storage.volumes.claimName` 提取全部非空字符串卷名：
 * 与 MongoDB 点路径查询语义完全对称（兼容标准数组、单对象 `storage.volumes`、数组 `claimName` 与嵌套数组），
 * 供 v3 仓储与 v2 只读集合的权威 PVC 引用保护共用单一事实源，防止孤儿 GC 误删仍在库的持久卷。
 */
export const extractSandboxVolumeClaimNamesFromDoc = (doc: unknown): string[] => {
  if (!isPlainRecord(doc) || !('storage' in doc)) return [];
  const storages: object[] = [];
  collectRecords(doc.storage, storages);
  const volumes: object[] = [];
  for (const storage of storages) {
    if ('volumes' in storage) {
      collectRecords(storage.volumes, volumes);
    }
  }
  const claimNames: string[] = [];
  for (const volume of volumes) {
    if ('claimName' in volume) {
      collectNonEmptyStrings(volume.claimName, claimNames);
    }
  }
  return claimNames;
};

const isReadableSandboxVolume = (value: unknown): value is object =>
  isPlainRecord(value) && 'name' in value && typeof value.name === 'string';

/** 沙盒资源上限读契约（兼容历史 `cpuCount: null` / `memoryMiB: null` 或非有限值脏数据）。 */
export const SandboxLimitReadSchema = z.object({
  cpuCount: optionalFiniteNumber,
  memoryMiB: optionalFiniteNumber
});
export type SandboxLimitReadDTO = z.infer<typeof SandboxLimitReadSchema>;

/** 沙盒挂载卷读契约（宽容 `Mixed` `storage.volumes` 中缺失或异类字段）。 */
export const SandboxVolumeReadSchema = z.object({
  name: z.string(),
  claimName: optionalTolerantString,
  mountPath: optionalTolerantString,
  subPath: optionalTolerantString
});
export type SandboxVolumeReadDTO = z.infer<typeof SandboxVolumeReadSchema>;

/**
 * 沙盒冷归档元数据读契约（宽容历史 `Mixed` 脏字段，防止单条异常归档元数据阻断运维展示或生命周期回滚）。
 * 恢复入口与 4180 旧资源清理在应用层共用 `parseRestorableSandboxArchive` 按恢复必需字段校验。
 */
export const SandboxArchiveInfoReadSchema = z.object({
  objectKey: optionalTolerantString,
  generation: optionalTolerantString,
  format: optionalTolerantString,
  sizeBytes: optionalFiniteNumber,
  archivedAt: optionalTolerantPersistedDate
});
export type SandboxArchiveInfoReadDTO = z.infer<typeof SandboxArchiveInfoReadSchema>;

/** 沙盒冷归档元数据严格写契约（供新增归档上传与 4180 迁移写入复用，要求完整元数据）。 */
export const SandboxArchiveInfoWriteSchema = z.object({
  objectKey: z.string().min(1),
  generation: z.string().min(1),
  format: z.literal('tar.zst'),
  sizeBytes: z.number().int().nonnegative(),
  archivedAt: PersistedDateSchema
});
export type SandboxArchiveInfoType = z.infer<typeof SandboxArchiveInfoWriteSchema>;

export const SandboxBackupStateReadSchema = z.object({
  lastSnapshotAt: optionalTolerantPersistedDate,
  cleanStoppedAt: optionalTolerantPersistedDate,
  consecutiveBackupFailures: optionalNonNegativeInt
});
export type SandboxBackupStateReadDTO = z.infer<typeof SandboxBackupStateReadSchema>;
export const SandboxBackupStateWriteSchema = z.object({
  lastSnapshotAt: PersistedDateSchema.optional(),
  cleanStoppedAt: PersistedDateSchema.optional(),
  consecutiveBackupFailures: z.number().int().nonnegative().optional()
});
export type SandboxBackupStateWriteInput = z.input<typeof SandboxBackupStateWriteSchema>;

/** 沙盒存储元数据读契约（宽容 `Mixed` 结构内的单对象或数组 `volumes`、空值或异类子字段，与运维聚合保持对称）。 */
export const SandboxStorageReadSchema = z.object({
  volumes: z.preprocess((value) => {
    if (Array.isArray(value)) {
      return value.filter(isReadableSandboxVolume);
    }
    return isReadableSandboxVolume(value) ? [value] : undefined;
  }, z.array(SandboxVolumeReadSchema).optional()),
  mountPath: optionalTolerantString,
  archive: z.preprocess(
    (value) => (isPlainRecord(value) ? value : undefined),
    SandboxArchiveInfoReadSchema.optional()
  ),
  /** @ob-pending [storage.backupState] 补齐 OceanBase 对 storage.backupState 与定时备份仓储方法的双库验证与适配 */
  backupState: z.preprocess(
    (value) => (isPlainRecord(value) ? value : undefined),
    SandboxBackupStateReadSchema.optional()
  )
});
export type SandboxStorageReadDTO = z.infer<typeof SandboxStorageReadSchema>;

/** 沙盒存储元数据严格写契约。 */
export const SandboxStorageWriteSchema = z.object({
  volumes: z.array(SandboxVolumeSchema).optional(),
  mountPath: z.string().optional(),
  archive: SandboxArchiveInfoWriteSchema.optional(),
  backupState: SandboxBackupStateWriteSchema.optional()
});
export type SandboxStorageType = z.infer<typeof SandboxStorageWriteSchema>;

/** 沙盒生命周期检查点存储补丁契约（允许在归档/回滚阶段原样透传已读出的历史存储、归档与备份状态元数据）。 */
export const SandboxStoragePatchSchema = z.object({
  volumes: z.array(SandboxVolumeReadSchema).optional(),
  mountPath: z.string().optional(),
  archive: SandboxArchiveInfoReadSchema.optional(),
  backupState: SandboxBackupStateReadSchema.optional()
});
export type SandboxStoragePatch = z.input<typeof SandboxStoragePatchSchema>;

/** 沙盒生命周期过渡态操作读契约。 */
export const SandboxOperationReadSchema = z.object({
  id: z.string().min(1),
  type: SandboxOperationTypeReadSchema,
  phase: z.string().min(1),
  previousStatus: optionalNullToUndefined(SandboxStableStatusReadSchema),
  startedAt: PersistedDateSchema,
  heartbeatAt: PersistedDateSchema,
  failedAt: optionalNullToUndefined(PersistedDateSchema),
  retryAfter: optionalNullToUndefined(PersistedDateSchema),
  error: optionalNullToUndefined(z.string())
});
export type SandboxOperationDTO = z.infer<typeof SandboxOperationReadSchema>;

const SandboxImageReadSchema = z.preprocess(
  (value) => resolveSandboxImage(value),
  z.string().min(1).optional()
);

/**
 * 沙盒实例主领域读模型契约（`agent_sandbox_instances_v3`）：
 * - `_id` 归一化为小写 24-hex `EntityId`；
 * - `image` 自动兼容 4.18.0 早期落库的 `{ repository, tag? }` 对象与标准字符串；
 * - `limit` / `storage` / `createdAt` 宽容历史空值与无结构 `Mixed` 脏字段。
 */
export const SandboxInstanceReadSchema = z.object({
  _id: EntityIdSchema,
  provider: nullishToDefault(SandboxProviderSchema, SANDBOX_PROVIDER),
  instanceId: optionalNullToUndefined(z.string()),
  sandboxId: z.string().min(1),
  sourceType: SandboxSourceTypeReadSchema,
  sourceId: z.string(),
  userId: z.string(),
  status: SandboxInstanceStatusReadSchema,
  lastActiveAt: PersistedDateSchema,
  createdAt: optionalNullToUndefined(PersistedDateSchema),
  limit: z.preprocess(
    (value) => (isPlainRecord(value) ? value : undefined),
    SandboxLimitReadSchema.optional()
  ),
  storage: z.preprocess(
    (value) => (isPlainRecord(value) ? value : undefined),
    SandboxStorageReadSchema.optional()
  ),
  teamId: optionalNullToUndefined(z.string()),
  image: SandboxImageReadSchema,
  versionId: optionalNullToUndefined(z.string()),
  operation: optionalNullToUndefined(SandboxOperationReadSchema)
});
export type SandboxInstanceDTO = z.infer<typeof SandboxInstanceReadSchema>;

/** 沙盒生命周期操作记录引用（优先按 `_id` 精确匹配，缺省时按 `(provider, sandboxId)` 匹配）。 */
export type SandboxResourceRef = Partial<
  Pick<
    SandboxInstanceDTO,
    | '_id'
    | 'provider'
    | 'status'
    | 'lastActiveAt'
    | 'sourceType'
    | 'sourceId'
    | 'userId'
    | 'teamId'
    | 'instanceId'
    | 'image'
    | 'versionId'
    | 'storage'
    | 'operation'
  >
> & {
  sandboxId: string;
};

/** 沙盒生命周期终态可清除字段集合。 */
export type SandboxUnsetField = 'instanceId' | 'storage.volumes' | 'storage.mountPath';

/** 沙盒生命周期阶段检查点补丁契约（仅覆盖允许持久化的实例字段，`undefined` 键不写入库）。 */
export const SandboxCheckpointPatchSchema = z.object({
  storage: SandboxStoragePatchSchema.optional(),
  image: z.string().trim().min(1).optional(),
  versionId: z.string().optional(),
  instanceId: z.string().optional(),
  limit: SandboxLimitSchema.optional()
});
export type SandboxCheckpointPatch = z.input<typeof SandboxCheckpointPatchSchema>;

/** 首次创建 `provisioning` 占位实例的写契约。 */
export const CreateSandboxProvisioningWriteSchema = z.object({
  sandboxId: z.string().min(1),
  sourceType: SandboxSourceTypeWriteSchema,
  sourceId: z.string().min(1),
  userId: z.string().min(1),
  teamId: z.string().min(1),
  instanceId: z.string().optional(),
  image: z.string().trim().min(1).optional(),
  versionId: z.string().optional(),
  storage: SandboxStorageWriteSchema.optional(),
  limit: SandboxLimitSchema.optional()
});
export type CreateSandboxProvisioningWriteInput = z.input<
  typeof CreateSandboxProvisioningWriteSchema
>;

const SandboxArchiveCandidateStatusSchema = strictEnum(['stopped', 'running'], {
  reason:
    '归档候选窄读查询已限定 status ∈ {stopped, running} 且直接驱动破坏性冷归档迁移；未知状态须 fail-closed（由 findKeysetPage Warn & Skip 跳过并基于原始尾文档推进游标），严禁伪造为 stopped/running'
});
export type SandboxArchiveCandidateStatus = z.infer<typeof SandboxArchiveCandidateStatusSchema>;

/** 归档候选窄投影读模型（供 keyset 分批扫盘，避免拉取大字段）。 */
export const SandboxArchiveCandidateReadSchema = z.object({
  _id: EntityIdSchema,
  sandboxId: z.string().min(1),
  status: SandboxArchiveCandidateStatusSchema,
  lastActiveAt: PersistedDateSchema
});
export type SandboxArchiveCandidateDTO = z.infer<typeof SandboxArchiveCandidateReadSchema>;

/** 归档候选 keyset 分页游标（按 `(lastActiveAt, _id)` 升序推进）。 */
export const SandboxArchiveCandidateCursorSchema = z.object({
  lastActiveAt: PersistedDateSchema,
  id: EntityIdStringSchema
});
export type SandboxArchiveCandidateCursor = z.infer<typeof SandboxArchiveCandidateCursorSchema>;

const SandboxOrphanVolumeReadSchema = z.object({
  claimName: optionalTolerantString
});

const SandboxOrphanOperationReadSchema = z.object({
  id: optionalTolerantString
});

const SandboxOrphanStorageReadSchema = z.object({
  volumes: z.preprocess(
    normalizeOrphanVolumeRecords,
    z.array(SandboxOrphanVolumeReadSchema).optional()
  )
});

/**
 * 孤儿容器与持久卷反向对账窄读模型（fail-safe）：
 * 仅投影对账所需字段（不含 `_id`），除 `sandboxId` 外所有字段均对 `null` 与异类脏值做无损宽容，
 * 同时兼容单对象或数组形态的 `storage.volumes`（与 Mongo 点路径匹配对称），
 * 确保任意持有有效 `sandboxId` 的在库记录永不因脏字段被跳过或丢卷引用而导致误杀存活容器或活跃 PVC。
 */
export const SandboxOrphanReconcileSnapshotReadSchema = z.object({
  sandboxId: z.string().min(1),
  status: optionalTolerantString,
  instanceId: optionalTolerantString,
  operation: z.preprocess(
    (value) => (isPlainRecord(value) ? value : undefined),
    SandboxOrphanOperationReadSchema.optional()
  ),
  storage: z.preprocess((value) => {
    if (isPlainRecord(value)) return value;
    if (Array.isArray(value)) {
      const volumes = collectOrphanVolumeRecordsFromStorage(value);
      return volumes.length > 0 ? { volumes } : undefined;
    }
    return undefined;
  }, SandboxOrphanStorageReadSchema.optional())
});
export type SandboxOrphanReconcileSnapshotDTO = z.infer<
  typeof SandboxOrphanReconcileSnapshotReadSchema
>;

/** 运维异常过渡态判定策略（由应用层注入，保持 DAL 零 HTTP/创建超时策略耦合）。 */
export type SandboxOpsStaleErrorPolicy = {
  staleOperationTimeoutMs: number;
  createUncertainTimeoutMs: number;
  inFlightCreatePhases: ReadonlyArray<{
    status: SandboxTransitionalStatusType;
    phase: string;
    previousStatus?: SandboxStableStatusType;
  }>;
};

export type SandboxOpsOverviewStatsDTO = {
  total: number;
  activeCount: number;
  running: number;
  stopped: number;
  archived: number;
  transitional: number;
  errorCount: number;
  totalArchiveSizeBytes: number;
  warmVolumeCount: number;
  outdatedImageCount: number;
  teamsAtLimitCount: number;
  topTeams: Array<{
    teamId: string;
    activeCount: number;
    totalCount: number;
  }>;
};

export type SandboxSourceIdentity = {
  sourceType: SandboxSourceType;
  sourceId: string;
  userId: string;
};

export type ClaimSandboxOperationInput = {
  resource: SandboxResourceRef;
  status: SandboxTransitionalStatusType;
  type: SandboxOperationType;
  phase?: string;
  set?: SandboxCheckpointPatch;
  previousStatus?: SandboxStableStatusType;
  matchLastActiveAt?: boolean;
  matchInstanceIdentity?: boolean;
};

export type AdvanceSandboxOperationInput = {
  resource: SandboxResourceRef;
  operationId: string;
  status: SandboxTransitionalStatusType;
  phase: string;
  set?: SandboxCheckpointPatch;
};

export type CompleteSandboxOperationInput = {
  resource: SandboxResourceRef;
  operationId: string;
  fromStatus: SandboxTransitionalStatusType;
  status: SandboxStableStatusType;
  set?: SandboxCheckpointPatch;
  unset?: readonly SandboxUnsetField[];
  touchActive?: boolean;
};

export type UpdateRunningSandboxBySandboxIdInput = {
  sandboxId: string;
  sourceType: SandboxSourceType;
  sourceId: string;
  userId: string;
  touchActive?: boolean;
  teamId?: string;
  instanceId?: string;
  image?: string;
  versionId?: string;
};

export type FindSandboxArchiveCandidatesInput = {
  statuses: readonly SandboxArchiveCandidateStatus[];
  inactiveBefore?: Date;
  activeAtOrBefore?: Date;
  cursor?: SandboxArchiveCandidateCursor;
  limit?: number;
};

export type CommitRunningSandboxBackupInput = {
  sandboxId: string;
  instanceId: string;
  workspaceClaimName: string;
  expectedArchiveObjectKey?: string;
  expectedVersionId?: string;
  archive: SandboxArchiveInfoType;
  backupState: SandboxBackupStateWriteInput;
};
export type RecordSandboxBackupFailureInput = {
  sandboxId: string;
  status: 'running' | 'stopped';
  instanceId?: string;
  workspaceClaimName: string;
  expectedArchiveObjectKey?: string;
  expectedConsecutiveFailures: number;
  consecutiveBackupFailures: number;
};

export type FindSandboxOpsInstancesPageInput = {
  status?: SandboxInstanceStatusType | 'transitional';
  sourceType?: SandboxSourceType;
  teamId?: string;
  keyword?: string;
  /** 由上层按用户名解析出的候选用户/成员 ID 列表，纳入关键词 `$or` 精确匹配 `userId`。 */
  matchedUserIds?: readonly string[];
  onlyError?: boolean;
  onlyOutdatedImage?: boolean;
  currentImageForms?: readonly SandboxImageStoredForm[];
  staleErrorPolicy: SandboxOpsStaleErrorPolicy;
  offset: number;
  pageSize: number;
  now: Date;
};

export type GetSandboxOpsOverviewStatsInput = {
  now: Date;
  staleErrorPolicy: SandboxOpsStaleErrorPolicy;
  currentImageForms?: readonly SandboxImageStoredForm[];
  maxPerTeam: number | null;
  topTeamsLimit?: number;
};

/** 沙盒实例（`agent_sandbox_instances_v3`）领域仓储契约。 */
export type SandboxInstanceRepository = {
  /** 创建 `provisioning` 占位记录；非事务下唯一键冲突时回查并返回已存在逻辑实例。 */
  createProvisioning(
    params: { data: CreateSandboxProvisioningWriteInput } & DbWriteOptions
  ): Promise<{ instance: SandboxInstanceDTO | null; created: boolean }>;

  /** 原子抢占一条记录进入过渡态，并生成本轮操作唯一 fencing token。 */
  claimOperation(
    params: ClaimSandboxOperationInput & DbWriteOptions
  ): Promise<SandboxInstanceDTO | null>;

  /** 按 `operation.id` 推进幂等阶段检查点并刷新心跳（支持在事务内与 Outbox 原子提交）。 */
  advanceOperation(
    params: AdvanceSandboxOperationInput & DbWriteOptions
  ): Promise<SandboxInstanceDTO | null>;

  /** 刷新活跃过渡态操作心跳，防止正常长耗时任务超过孤儿接管阈值。 */
  touchOperationHeartbeat(
    params: {
      resource: SandboxResourceRef;
      operationId: string;
      status: SandboxTransitionalStatusType;
    } & DbWriteOptions
  ): Promise<boolean>;

  /** 保留过渡态并记录失败信息与重试时间窗口，供重试或恢复任务接管。 */
  markOperationFailed(
    params: {
      resource: SandboxResourceRef;
      operationId: string;
      status: SandboxTransitionalStatusType;
      error: string;
      retryAfter: Date;
    } & DbWriteOptions
  ): Promise<boolean>;

  /** 按 `operation.id` 原子提交稳定态并清除临时 `operation`（及可选待清理字段）。 */
  completeOperation(
    params: CompleteSandboxOperationInput & DbWriteOptions
  ): Promise<SandboxInstanceDTO | null>;

  /** 仅当当前操作仍持有 `operation.id` 时删除记录（默认 `deleting`，也支持撤回 `provisioning` 占位）。 */
  deleteClaimed(
    params: {
      resource: SandboxResourceRef;
      operationId: string;
      status?: SandboxTransitionalStatusType;
    } & DbWriteOptions
  ): Promise<number>;

  /** 仅刷新已发布的 `running` 实例活跃时间（可选校验 workspace `claimName` CAS，绝不 upsert）。 */
  touchRunning(
    params: {
      sandboxId: string;
      sourceType: ChatSourceTypeEnum;
      sourceId: string;
      userId: string;
      expectedWorkspaceClaimName?: string;
    } & DbWriteOptions
  ): Promise<SandboxInstanceDTO | null>;

  /** 在 `running` 稳定态更新业务归属或稳定字段，不允许唤醒或污染过渡态。 */
  updateRunningBySandboxId(
    params: UpdateRunningSandboxBySandboxIdInput & DbWriteOptions
  ): Promise<SandboxInstanceDTO | null>;

  /** 仅为缺失 `teamId` 的历史记录补齐团队归属，绝不覆写已有 `teamId`。 */
  backfillTeamId(params: { sandboxId: string; teamId: string } & DbWriteOptions): Promise<boolean>;

  findBySandboxId(
    params: { sandboxId: string; status?: SandboxInstanceStatusType } & DbReadOptions
  ): Promise<SandboxInstanceDTO | null>;

  findBySandboxIdAndSource(
    params: {
      sandboxId: string;
      sourceType: ChatSourceTypeEnum;
      sourceId: string;
      status?: SandboxInstanceStatusType;
    } & DbReadOptions
  ): Promise<SandboxInstanceDTO | null>;

  /** 窄投影 `{ _id: 1 }` 判断 `sandboxId` 是否存在。 */
  existsBySandboxId(params: { sandboxId: string } & DbReadOptions): Promise<boolean>;

  findBySource(
    params: {
      sourceType: ChatSourceTypeEnum;
      sourceId: string;
      userId: string;
      status?: SandboxInstanceStatusType;
    } & DbReadOptions
  ): Promise<SandboxInstanceDTO | null>;

  /** 按业务来源（可选 `userId`）查询关联沙盒全集，供删除/停止资源全量清理使用。 */
  findManyBySource(
    params: {
      sourceType: ChatSourceTypeEnum;
      sourceId: string;
      userId?: string;
    } & DbReadOptions
  ): Promise<SandboxInstanceDTO[]>;

  /** 窄投影 `{ _id: 1 }` 判断 `sandboxId` 或 `(sourceType, sourceId, userId)` 是否已迁入 v3。 */
  existsBySandboxIdOrSource(
    params: { sandboxId: string; source: SandboxSourceIdentity } & DbReadOptions
  ): Promise<boolean>;

  /** 统计符合归档筛选条件的候选总数（与 `findArchiveCandidates` 共享同一过滤口径）。 */
  countArchiveCandidates(
    params: {
      statuses: readonly SandboxArchiveCandidateStatus[];
      inactiveBefore?: Date;
      activeAtOrBefore?: Date;
    } & DbReadOptions
  ): Promise<number>;

  /** 按 `(lastActiveAt, _id)` 升序无状态 keyset 分批查询归档候选轻量快照。 */
  findArchiveCandidates(
    params: FindSandboxArchiveCandidatesInput & DbReadOptions
  ): Promise<{ items: SandboxArchiveCandidateDTO[]; nextCursor?: SandboxArchiveCandidateCursor }>;

  /** 查询超过心跳阈值、到达重试窗口或处于幂等回滚阶段的过渡态记录。 */
  findStaleOperations(
    params: {
      statuses: readonly SandboxTransitionalStatusType[];
      heartbeatBefore: Date;
      retryPhases?: readonly string[];
      now?: Date;
    } & DbReadOptions
  ): Promise<SandboxInstanceDTO[]>;

  /** 统计计入 Quota 的活跃实例数（不传 `teamId` 统计全系统池）。 */
  countActive(params?: { teamId?: string } & DbReadOptions): Promise<number>;

  /** 批量按逻辑 `sandboxId` 读取 fail-safe 窄快照，供孤儿容器与持久卷反向对账 GC 使用。 */
  findOrphanReconcileSnapshotsBySandboxIds(
    params: { sandboxIds: readonly string[] } & DbReadOptions
  ): Promise<SandboxOrphanReconcileSnapshotDTO[]>;

  /** 窄投影分片查询给定持久卷名中仍被 v3 实例引用的 `claimName` 列表（不经全量 DTO 校验，防止脏行导致误删 PVC）。 */
  findExistingVolumeClaimNames(
    params: { claimNames: readonly string[] } & DbReadOptions
  ): Promise<string[]>;

  /** 批量按 Skill ID 列表分片查询关联的 `skillEdit` 沙盒。 */
  findBySkillIds(
    params: { skillIds: readonly string[] } & DbReadOptions
  ): Promise<SandboxInstanceDTO[]>;

  /** 聚合运维总览统计（默认读从库，活跃事务内自动串行走事务会话）。 */
  getOpsOverviewStats(
    params: GetSandboxOpsOverviewStatsInput & DbReadOptions
  ): Promise<SandboxOpsOverviewStatsDTO>;

  /** 分页检索运维沙盒实例列表（固定按 `lastActiveAt: -1, _id: -1` 排序）。 */
  findOpsInstancesPage(
    params: FindSandboxOpsInstancesPageInput & DbReadOptions
  ): Promise<{ total: number; list: SandboxInstanceDTO[] }>;

  /** 按 `(lastActiveAt, _id)` 升序无排序定长游标分页扫描 `running` 备份与闲置维护候选。 */
  findRunningBackupCandidates?(
    params?: { cursor?: SandboxArchiveCandidateCursor; limit?: number } & DbReadOptions
  ): Promise<{ items: SandboxInstanceDTO[]; nextCursor?: SandboxArchiveCandidateCursor }>;
  /** 按 `(lastActiveAt, _id)` 升序无排序定长游标分页扫描缺有效 `cleanStoppedAt` 且未超失败上限的 `stopped` 温盘候选。 */
  findStoppedBackupCandidates?(
    params?: {
      cursor?: SandboxArchiveCandidateCursor;
      limit?: number;
      maxConsecutiveFailures?: number;
    } & DbReadOptions
  ): Promise<{ items: SandboxInstanceDTO[]; nextCursor?: SandboxArchiveCandidateCursor }>;
  /** 原子 CAS 提交运行期 S3 归档与 `backupState`（支持 `skillEdit` `expectedVersionId` 锁版），绝不覆写 `volumes`/`mountPath`。 */
  commitRunningBackup?(
    params: CommitRunningSandboxBackupInput & DbWriteOptions
  ): Promise<SandboxInstanceDTO | null>;
  /** 按预期归档键与预期失败次数原子 CAS 更新 `storage.backupState.consecutiveBackupFailures`。 */
  recordBackupFailure?(
    params: RecordSandboxBackupFailureInput & DbWriteOptions
  ): Promise<SandboxInstanceDTO | null>;
};
