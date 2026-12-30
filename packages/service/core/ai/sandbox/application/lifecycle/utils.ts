import type {
  SandboxArchiveInfoReadDTO,
  SandboxBackupStateReadDTO,
  SandboxInstanceDTO,
  SandboxStoragePatch,
  SandboxStorageReadDTO
} from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { isSandboxSourceType } from '@fastgpt/global/common/chat/source';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  getSandboxLifecycleUncontrollableField,
  SandboxInstanceStatusEnum
} from '@fastgpt/global/core/ai/sandbox/constants';
import type {
  SandboxInstanceStatusType,
  SandboxOperationType,
  SandboxSourceType,
  SandboxStableStatusType
} from '@fastgpt/global/core/ai/sandbox/type';
import {
  SANDBOX_ACTIVATION_ROLLBACK_PHASES,
  SANDBOX_CREATE_UNCERTAIN_TIMEOUT_MS,
  SANDBOX_IN_FLIGHT_CREATE_PHASES,
  SANDBOX_STALE_OPERATION_TIMEOUT_MS
} from '../../constants';
import { SandboxLifecycleStateError } from './error';

export type ControllableSandboxInstanceDTO = Omit<
  SandboxInstanceDTO,
  'status' | 'sourceType' | 'operation'
> & {
  status: SandboxInstanceStatusType;
  sourceType: SandboxSourceType;
  operation?: Omit<NonNullable<SandboxInstanceDTO['operation']>, 'type' | 'previousStatus'> & {
    type: SandboxOperationType;
    previousStatus?: SandboxStableStatusType;
  };
};

/** 校验持久化沙盒实例的来源类型属于已知沙盒来源；未知跨版本来源 fail-closed 抛出状态异常，供生命周期与无锁运行路径复用。 */
export function assertKnownSandboxSourceType(
  resource: Pick<SandboxInstanceDTO, 'sandboxId' | 'sourceType'>
): SandboxSourceType {
  if (!isSandboxSourceType(resource.sourceType)) {
    throw new SandboxLifecycleStateError(
      resource.sourceType,
      `OpenSandbox ${resource.sandboxId} has unsupported sourceType: ${resource.sourceType}`
    );
  }
  return resource.sourceType;
}

/**
 * 生命周期写入/抢占/恢复前的统一 fail-closed 护栏：
 * 凡状态、来源类型、当前操作类型或前态任一枚举落入跨版本未知回退值，一律在抢占与远端动作前拒绝接管，
 * 仅保留只读运维展示与孤儿对账保护，防止旧节点覆盖新版本状态或误触发首次建盒回滚删卷。
 */
export function assertSandboxLifecycleControllable(
  resource: SandboxInstanceDTO
): asserts resource is ControllableSandboxInstanceDTO {
  const issue = getSandboxLifecycleUncontrollableField(resource);
  if (!issue) return;
  if (issue === 'sourceType') {
    assertKnownSandboxSourceType(resource);
  }
  if (issue === 'status') {
    throw new SandboxLifecycleStateError(
      resource.status,
      `Cannot control sandbox ${resource.sandboxId} in unknown status`
    );
  }
  if (issue === 'operationType') {
    throw new SandboxLifecycleStateError(
      resource.operation?.type ?? UNKNOWN_ENUM_VALUE,
      `Cannot control sandbox ${resource.sandboxId} with unknown operation type`
    );
  }
  throw new SandboxLifecycleStateError(
    resource.operation?.previousStatus ?? UNKNOWN_ENUM_VALUE,
    `Cannot control sandbox ${resource.sandboxId} with unknown previousStatus`
  );
}

export const ARCHIVING_ROLLBACK_RESUME_PHASES = [
  'rollbackClaimed',
  'rollbackProviderReleased'
] as const;

/** 回滚是已持久化的操作方向；不从错误文本推断方向。 */
export const isSandboxActivationRollback = (resource: SandboxInstanceDTO) =>
  SANDBOX_ACTIVATION_ROLLBACK_PHASES.some((phase) => phase === resource.operation?.phase);

/**
 * 判断当前过渡态阶段是否可能存在尚未返回响应的 `POST /sandboxes` 在途创建请求：
 * - `provisioning:claimed`、`restoring:volumeAssigned` 会触发新容器创建；
 * - 从静态 `stopped` 启动的 `archiving:claimed` 也可能拉起临时容器打包。
 */
function mayHaveInFlightSandboxCreate(
  resource: Pick<SandboxInstanceDTO, 'status' | 'operation'>
): boolean {
  const phase = resource.operation?.phase;
  return SANDBOX_IN_FLIGHT_CREATE_PHASES.some(
    (item) =>
      item.status === resource.status &&
      item.phase === phase &&
      (item.previousStatus === undefined ||
        item.previousStatus === resource.operation?.previousStatus)
  );
}

/** 返回与当前阶段匹配的孤儿接管 / 未决控制面冷却窗口（可能存在在途创建时为 240s，其余阶段为 60s）。 */
export const getStaleOperationTimeoutMs = (
  resource: Pick<SandboxInstanceDTO, 'status' | 'operation'>
): number =>
  mayHaveInFlightSandboxCreate(resource)
    ? SANDBOX_CREATE_UNCERTAIN_TIMEOUT_MS
    : SANDBOX_STALE_OPERATION_TIMEOUT_MS;

/**
 * 判断过渡态 operation 是否允许被当前持锁调用方接管恢复：
 * - 已明确记录 `retryAfter` 的失败记录按 `retryAfter <= now` 判定；
 * - 节点崩溃/重启遗留的无 `retryAfter` 孤儿记录按 `heartbeatAt` 超过当前阶段对应阈值（240s 创建未决 / 60s 其余阶段）判定。
 */
export function canResumeSandboxOperation(resource: SandboxInstanceDTO, now = new Date()) {
  const operation = resource.operation;
  if (!operation) return false;
  if (operation.retryAfter) return operation.retryAfter <= now;
  return operation.heartbeatAt.getTime() <= now.getTime() - getStaleOperationTimeoutMs(resource);
}

const isOperationRecoverableWithRollbackPhases = ({
  resource,
  rollbackPhases,
  now
}: {
  resource: SandboxInstanceDTO;
  rollbackPhases: readonly string[];
  now?: Date;
}): boolean => {
  if (resource.operation?.retryAfter) {
    return canResumeSandboxOperation(resource, now);
  }
  const phase = resource.operation?.phase;
  const inRollbackPhase = rollbackPhases.some((rollbackPhase) => rollbackPhase === phase);
  return inRollbackPhase || canResumeSandboxOperation(resource, now);
};

/** 判断 archiving 记录是否已到可由后台任务或恢复入口接管的时机。 */
export function isArchivingOperationRecoverable(
  resource: SandboxInstanceDTO,
  now = new Date()
): boolean {
  if (resource.status !== SandboxInstanceStatusEnum.archiving) return false;
  if (resource.operation?.type !== 'archive') return false;
  return isOperationRecoverableWithRollbackPhases({
    resource,
    rollbackPhases: ARCHIVING_ROLLBACK_RESUME_PHASES,
    now
  });
}

/** 先遵守新失败的 retryAfter；旧回滚记录仅续跑清理，无 retryAfter 的正向孤儿记录等待心跳超时。 */
export function isSandboxActivationRecoverable(
  resource: SandboxInstanceDTO,
  now = new Date()
): resource is SandboxInstanceDTO & { status: 'provisioning' | 'restoring' } {
  return (
    (resource.status === SandboxInstanceStatusEnum.provisioning ||
      resource.status === SandboxInstanceStatusEnum.restoring) &&
    isOperationRecoverableWithRollbackPhases({
      resource,
      rollbackPhases: SANDBOX_ACTIVATION_ROLLBACK_PHASES,
      now
    })
  );
}

/** 提取可继承至 `archived`/`restoring` 的备份元信息：保留 `lastSnapshotAt`，清 `cleanStoppedAt` 与失败计数。 */
export const buildArchivedBackupState = (
  s?: SandboxBackupStateReadDTO
): SandboxBackupStateReadDTO | undefined =>
  s?.lastSnapshotAt instanceof Date && !Number.isNaN(s.lastSnapshotAt.getTime())
    ? { lastSnapshotAt: s.lastSnapshotAt }
    : undefined;
export const buildArchivedCheckpointSet = (
  resource: Pick<SandboxInstanceDTO, 'storage' | 'versionId'>,
  archiveOverride?: SandboxArchiveInfoReadDTO
): { storage?: SandboxStoragePatch; versionId?: string } => {
  const archive = archiveOverride ?? resource.storage?.archive;
  if (!archive) return {};
  const backupState = buildArchivedBackupState(resource.storage?.backupState);
  return {
    storage: { archive, ...(backupState ? { backupState } : {}) },
    ...(resource.versionId && archive.sizeBytes === 0 ? { versionId: '' } : {})
  };
};
export const buildWarmStorageBackupPatch = (params: {
  storage?: SandboxStorageReadDTO;
  mode: 'wakeup' | 'strip_clean_stop' | 'clean_stop';
  cleanStoppedAt?: Date;
}): SandboxStoragePatch => {
  const { storage, mode, cleanStoppedAt } = params;
  const failures =
    mode === 'strip_clean_stop' ? storage?.backupState?.consecutiveBackupFailures : 0;
  const next = {
    ...buildArchivedBackupState(storage?.backupState),
    ...(mode === 'clean_stop' ? { cleanStoppedAt } : {}),
    ...(failures !== undefined ? { consecutiveBackupFailures: failures } : {})
  };
  return { ...storage, backupState: Object.keys(next).length ? next : undefined };
};
