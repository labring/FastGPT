import z from 'zod';
import { expectedOperationByStatus } from '@fastgpt/global/core/ai/sandbox/constants';
import type {
  SandboxOperationType,
  SandboxTransitionalStatusType
} from '@fastgpt/global/core/ai/sandbox/type';
import { SANDBOX_WORKSPACE_VOLUME_NAME } from '@fastgpt/global/core/ai/sandbox/volume';
import type { SandboxResourceRef, SandboxStoragePatchSchema } from '../sandboxInstance/repo.type';

/** 沙盒运维总览全局汇总行 Schema（供 Mongo 与 OceanBase 双引擎复用）。 */
export const SandboxOpsGlobalSummaryRowSchema = z.object({
  total: z.number(),
  activeCount: z.number(),
  running: z.number(),
  stopped: z.number(),
  archived: z.number(),
  transitional: z.number(),
  errorCount: z.number(),
  totalArchiveSizeBytes: z.number(),
  warmVolumeCount: z.number(),
  outdatedImageCount: z.number()
});

/** 从持久化存储结构提取 workspace 卷 `claimName`（缺失时返回 `undefined`）。 */
export const getWorkspaceClaimName = (
  storage?: SandboxResourceRef['storage']
): string | undefined =>
  storage?.volumes?.find((volume) => volume.name === SANDBOX_WORKSPACE_VOLUME_NAME)?.claimName;

/** 从检查点存储补丁提取非空 workspace 卷 `claimName`（缺失或为空串时返回 `null`）。 */
export const extractWorkspaceClaimNameFromStorage = (
  storage?: z.output<typeof SandboxStoragePatchSchema>
): string | null => {
  const claim = storage?.volumes?.find(
    (volume) => volume.name === SANDBOX_WORKSPACE_VOLUME_NAME
  )?.claimName;
  return typeof claim === 'string' && claim.length > 0 ? claim : null;
};

/** 剥离存储检查点补丁中的 `undefined` 键，确保 Mongo `$set` 与 OceanBase JSON 写入语义一致。 */
export const stripCheckpointStorage = (
  storage: z.output<typeof SandboxStoragePatchSchema>
): Record<string, unknown> => ({
  ...(storage.volumes !== undefined
    ? {
        volumes: storage.volumes.map((volume) => ({
          name: volume.name,
          ...(volume.claimName !== undefined ? { claimName: volume.claimName } : {}),
          ...(volume.mountPath !== undefined ? { mountPath: volume.mountPath } : {}),
          ...(volume.subPath !== undefined ? { subPath: volume.subPath } : {})
        }))
      }
    : {}),
  ...(storage.mountPath !== undefined ? { mountPath: storage.mountPath } : {}),
  ...(storage.archive !== undefined
    ? {
        archive: {
          ...(storage.archive.objectKey !== undefined
            ? { objectKey: storage.archive.objectKey }
            : {}),
          ...(storage.archive.generation !== undefined
            ? { generation: storage.archive.generation }
            : {}),
          ...(storage.archive.format !== undefined ? { format: storage.archive.format } : {}),
          ...(storage.archive.sizeBytes !== undefined
            ? { sizeBytes: storage.archive.sizeBytes }
            : {}),
          ...(storage.archive.archivedAt !== undefined
            ? { archivedAt: storage.archive.archivedAt }
            : {})
        }
      }
    : {})
});

/**
 * 校验沙盒稳定态 / 过渡态与操作类型的生命周期状态机不变量，
 * 保持 Mongo Schema pre('validate') 与 OceanBase 写入校验 1:1 等价。
 */
export const assertSandboxLifecycleInvariant = ({
  status,
  operationType
}: {
  status: string;
  operationType?: string;
}): void => {
  if (!Object.hasOwn(expectedOperationByStatus, status)) {
    return;
  }
  const expectedOperation =
    expectedOperationByStatus[status as keyof typeof expectedOperationByStatus];

  if (!expectedOperation && operationType) {
    throw new Error(`Stable status ${status} must not keep an operation`);
  }
  if (expectedOperation && operationType !== expectedOperation) {
    throw new Error(`Status ${status} requires ${expectedOperation} operation`);
  }
};

/** 校验过渡态与所抢占操作类型的对应关系。 */
export const assertOperationMatchesStatus = (
  status: SandboxTransitionalStatusType,
  type: SandboxOperationType
): void => {
  assertSandboxLifecycleInvariant({ status, operationType: type });
};
