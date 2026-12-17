import {
  SANDBOX_PROVIDER,
  SandboxErrorCategoryValues,
  SandboxEventOperationValues,
  SandboxUnavailableReasonEnum,
  openSandboxRuntimeList,
  sandboxInstanceStatusList,
  sandboxOperationTypeList,
  sandboxRemoteStateList,
  sandboxSourceTypeList,
  sandboxStableStatusList,
  type sandboxTransitionalStatusList
} from './constants';
import { fallbackEnum, optionalFallbackEnum, strictEnum } from '../../../common/zod/enum';
import z from 'zod';

export const SandboxProviderSchema = z.literal(SANDBOX_PROVIDER);
export type SandboxProviderType = z.infer<typeof SandboxProviderSchema>;

/** 沙盒不可用产品态原因读契约（跨版本新增不可用原因回退为 `'unknown'`，在前端保持真值 fail-closed 拦截）。 */
export const SandboxUnavailableReasonReadSchema = fallbackEnum(SandboxUnavailableReasonEnum);
export type SandboxUnavailableReasonRead = z.infer<typeof SandboxUnavailableReasonReadSchema>;

export const SandboxInstanceStatusWriteSchema = strictEnum(sandboxInstanceStatusList, {
  reason: '沙盒实例 8 态生命周期写契约与数据库枚举约束，非法状态不可落库或驱动状态机'
});
export type SandboxInstanceStatusType = z.infer<typeof SandboxInstanceStatusWriteSchema>;
/** 沙盒实例状态读契约（滚动升级期未识别状态降级为 `'unknown'`，各写/删/恢复路径对其 fail-closed）。 */
export const SandboxInstanceStatusReadSchema = fallbackEnum(sandboxInstanceStatusList);
export type SandboxInstanceStatusRead = z.infer<typeof SandboxInstanceStatusReadSchema>;

export type SandboxStableStatusType = (typeof sandboxStableStatusList)[number];
/** 沙盒稳定态读契约（用于 `operation.previousStatus`；未知非空前态回退为真值 `'unknown'`，避免被误判为首次建盒回滚而误删 PVC）。 */
export const SandboxStableStatusReadSchema = fallbackEnum(sandboxStableStatusList);
export type SandboxStableStatusRead = z.infer<typeof SandboxStableStatusReadSchema>;

export type SandboxTransitionalStatusType = (typeof sandboxTransitionalStatusList)[number];

export const SandboxOperationTypeWriteSchema = strictEnum(sandboxOperationTypeList, {
  reason: '沙盒生命周期过渡态操作类型写契约与状态机抢占约束，不可静默降级'
});
export type SandboxOperationType = z.infer<typeof SandboxOperationTypeWriteSchema>;
/** 沙盒生命周期过渡态操作类型读契约（未识别的跨版本操作类型安全回退为 `'unknown'`）。 */
export const SandboxOperationTypeReadSchema = fallbackEnum(sandboxOperationTypeList);
export type SandboxOperationTypeRead = z.infer<typeof SandboxOperationTypeReadSchema>;

export const SandboxSourceTypeWriteSchema = strictEnum(sandboxSourceTypeList, {
  reason: '沙盒物理实例业务来源写契约与筛选入参强校验，决定隔离前缀与归属表，不可静默降级'
});
export type SandboxSourceType = z.infer<typeof SandboxSourceTypeWriteSchema>;
/** 沙盒物理实例业务来源读契约（滚动升级期未识别来源安全回退为 `'unknown'`，不误判为源已删除）。 */
export const SandboxSourceTypeReadSchema = fallbackEnum(sandboxSourceTypeList);
export type SandboxSourceTypeRead = z.infer<typeof SandboxSourceTypeReadSchema>;
/** 可选来源类型读契约（用于异常事件等读边界，缺失或跨版本未知来源统一降级为 `undefined`）。 */
export const SandboxSourceTypeOptionalReadSchema = optionalFallbackEnum(sandboxSourceTypeList);

export type SandboxRemoteState = (typeof sandboxRemoteStateList)[number];
/** 远端 OpenSandbox 容器探针状态读契约（跨版本新增远端状态安全回退为 `'unknown'`）。 */
export const SandboxRemoteStateReadSchema = fallbackEnum(sandboxRemoteStateList);
export type SandboxRemoteStateRead = z.infer<typeof SandboxRemoteStateReadSchema>;

/** 触发异常的沙盒操作类型严格写/筛选契约。 */
export const SandboxEventOperationWriteSchema = strictEnum(SandboxEventOperationValues, {
  reason: '沙盒异常事件写路径与运维查询筛选的严格操作类型契约，读边界由 ReadSchema 显式降级'
}).meta({
  description: '触发异常的沙盒操作类型',
  example: 'provision'
});
export type SandboxEventOperation = z.infer<typeof SandboxEventOperationWriteSchema>;
/** 触发异常的沙盒操作类型读契约（未识别的跨版本新操作降级为 `'unknown'`，不伪造为既有操作）。 */
export const SandboxEventOperationReadSchema = fallbackEnum(SandboxEventOperationValues).meta({
  description: '触发异常的沙盒操作类型（未知跨版本操作降级为 unknown）',
  example: 'provision'
});
export type SandboxEventOperationRead = z.infer<typeof SandboxEventOperationReadSchema>;

/** 低基数错误分类严格写/筛选契约。 */
export const SandboxErrorCategoryWriteSchema = strictEnum(SandboxErrorCategoryValues, {
  reason: '沙盒异常事件写路径与运维查询筛选的严格错误分类契约，读边界由 ReadSchema 显式降级'
}).meta({
  description: '低基数错误分类',
  example: 'pod_ready_timeout'
});
export type SandboxErrorCategory = z.infer<typeof SandboxErrorCategoryWriteSchema>;
/** 低基数错误分类读契约（未识别的跨版本分类统一降级为 `'unknown'`）。 */
export const SandboxErrorCategoryReadSchema = fallbackEnum(SandboxErrorCategoryValues).meta({
  description: '低基数错误分类（未知跨版本分类降级为 unknown）',
  example: 'pod_ready_timeout'
});

export const SandboxVolumeSchema = z.object({
  name: z.string(),
  claimName: z.string().optional(),
  mountPath: z.string(),
  subPath: z.string().optional()
});
export type SandboxVolumeType = z.infer<typeof SandboxVolumeSchema>;

/** Mongo 中与单字符串镜像等价的存储形态（标准字符串或 4.18.0 早期落库的 `{ repository, tag? }` 对象）。 */
export const SandboxImageStoredFormSchema = z.union([
  z.string().min(1),
  z.object({
    repository: z.string().min(1),
    tag: z.string().optional()
  })
]);
export type SandboxImageStoredForm = z.infer<typeof SandboxImageStoredFormSchema>;

export const OpenSandboxRuntimeWriteSchema = strictEnum(openSandboxRuntimeList, {
  reason: 'OpenSandbox 容器运行时配置决定底层卷与网络实现，配置写入与校验必须拒绝未知运行时'
}).meta({
  description: 'OpenSandbox 底层容器运行时',
  example: 'kubernetes'
});
export type OpenSandboxRuntime = z.infer<typeof OpenSandboxRuntimeWriteSchema>;
/** OpenSandbox 运行时运维只读展示契约（跨版本未知运行时安全回退为 `'unknown'`，避免误标为 Docker）。 */
export const OpenSandboxRuntimeReadSchema = fallbackEnum(openSandboxRuntimeList).meta({
  description: 'OpenSandbox 底层容器运行时（未知跨版本运行时降级为 unknown）',
  example: 'kubernetes'
});
export type OpenSandboxRuntimeRead = z.infer<typeof OpenSandboxRuntimeReadSchema>;

export const isKnownOpenSandboxRuntime = (value: unknown): value is OpenSandboxRuntime =>
  typeof value === 'string' && openSandboxRuntimeList.some((runtime) => runtime === value);

export type ExecuteResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  truncated?: boolean;
  durationMs?: number;
};
export const SandboxLimitSchema = z.object({
  cpuCount: z.number().optional().meta({
    description: '单实例 CPU 核数上限',
    example: 1
  }),
  memoryMiB: z.number().optional().meta({
    description: '单实例内存上限（MiB）',
    example: 2048
  })
});
export type SandboxResourceLimitsType = z.infer<typeof SandboxLimitSchema>;

export const SandboxMetricsSchema = z.object({
  cpuCount: z.number().nonnegative().meta({
    description: '容器可见 CPU 核数',
    example: 1
  }),
  cpuUsedPercentage: z.number().nonnegative().meta({
    description: '当前 CPU 使用率百分比（0~100+）',
    example: 12.5
  }),
  memoryTotalMiB: z.number().nonnegative().meta({
    description: '容器内存总配额（MiB）',
    example: 2048
  }),
  memoryUsedMiB: z.number().nonnegative().meta({
    description: '当前已使用内存（MiB）',
    example: 384
  }),
  timestamp: z.number().nonnegative().meta({
    description: '采样时间戳（毫秒或秒）',
    example: 1764441600000
  })
});
export type SandboxMetrics = z.infer<typeof SandboxMetricsSchema>;

export const SandboxFilesystemUsageSchema = z.object({
  totalBytes: z.number().nonnegative().meta({
    description: '文件系统总容量（字节）',
    example: 1073741824
  }),
  availableBytes: z.number().nonnegative().meta({
    description: '非特权用户当前可用容量（字节）',
    example: 820000000
  }),
  usedBytes: z.number().nonnegative().meta({
    description: '文件系统已用容量（字节）',
    example: 253741824
  })
});
export type SandboxFilesystemUsage = z.infer<typeof SandboxFilesystemUsageSchema>;

export const SandboxDiskUsageSnapshotSchema = z.object({
  usedBytes: z.number().nonnegative().meta({
    description: '沙盒主目录已占用字节数',
    example: 134217728
  }),
  limitBytes: z.number().nonnegative().nullable().optional().meta({
    description: '磁盘软限制字节数（Docker 运行时启用，K8s 为空）',
    example: 1073741824
  }),
  filesystem: SandboxFilesystemUsageSchema.optional().meta({
    description: '挂载点实时 statvfs 文件系统统计（K8s 优先返回）'
  })
});
export type SandboxDiskUsageSnapshot = z.infer<typeof SandboxDiskUsageSnapshotSchema>;

export const SandboxArchiveRunSchema = z.object({
  runId: z.string().meta({
    description: '异步归档任务 ID',
    example: '8c89c9e2-71c8-4c11-8e62-75d5bc39f6e1'
  }),
  matchedCount: z.number().int().nonnegative().meta({
    description: '派发时匹配到的可归档实例总数',
    example: 6
  }),
  succeeded: z.number().int().nonnegative().meta({
    description: '已成功完成冷归档的实例数',
    example: 5
  }),
  skipped: z.number().int().nonnegative().meta({
    description: '因租约占用或状态变化跳过的实例数',
    example: 1
  }),
  failed: z.number().int().nonnegative().meta({
    description: '归档失败的实例数',
    example: 0
  }),
  interrupted: z.boolean().optional().meta({
    description: '归档扫描或租约是否异常中断（与逐实例 failed 计数分离）',
    example: false
  }),
  reason: z.string().optional().meta({
    description: '最近一次失败/中断的脱敏错误原因或跳过原因',
    example: 'IDE Agent /archive/pack failed (502)'
  }),
  finished: z.boolean().meta({
    description: '该次归档任务是否已结束',
    example: false
  })
});
export type SandboxArchiveRun = z.infer<typeof SandboxArchiveRunSchema>;
