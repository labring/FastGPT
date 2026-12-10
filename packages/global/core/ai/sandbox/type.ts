import {
  SANDBOX_PROVIDER,
  SandboxUnavailableReasonEnum,
  sandboxInstanceStatusList,
  sandboxOperationTypeList,
  sandboxRemoteStateList,
  sandboxSourceTypeList,
  sandboxStableStatusList,
  sandboxTransitionalStatusList
} from './constants';
import { strictEnum } from '../../../common/zod/enum';
import z from 'zod';

export const SandboxProviderSchema = z.literal(SANDBOX_PROVIDER);
export type SandboxProviderType = z.infer<typeof SandboxProviderSchema>;

export const SandboxUnavailableReasonSchema = strictEnum(SandboxUnavailableReasonEnum, {
  reason: '沙盒不可用原因枚举强校验，供前端错误映射穷尽处理'
});
export type SandboxUnavailableReason = z.infer<typeof SandboxUnavailableReasonSchema>;

export const SandboxInstanceStatusSchema = strictEnum(sandboxInstanceStatusList, {
  reason: '沙盒实例生命周期状态机强校验，异常状态不可静默降级'
});
export type SandboxInstanceStatusType = z.infer<typeof SandboxInstanceStatusSchema>;

export const SandboxStableStatusSchema = strictEnum(sandboxStableStatusList, {
  reason: '沙盒稳定态状态机强校验'
});
export type SandboxStableStatusType = z.infer<typeof SandboxStableStatusSchema>;

export const SandboxTransitionalStatusSchema = strictEnum(sandboxTransitionalStatusList, {
  reason: '沙盒过渡态状态机强校验'
});
export type SandboxTransitionalStatusType = z.infer<typeof SandboxTransitionalStatusSchema>;

export const SandboxOperationTypeSchema = strictEnum(sandboxOperationTypeList, {
  reason: '沙盒生命周期操作类型状态机强校验'
});
export type SandboxOperationType = z.infer<typeof SandboxOperationTypeSchema>;

export const SandboxSourceTypeSchema = strictEnum(sandboxSourceTypeList, {
  reason: '沙盒归属来源类型涉及数据隔离与清理范围，不可静默降级'
});
export type SandboxSourceType = z.infer<typeof SandboxSourceTypeSchema>;

export const SandboxRemoteStateSchema = strictEnum(sandboxRemoteStateList, {
  reason: '沙盒远端运行态对账状态强校验'
});
export type SandboxRemoteState = z.infer<typeof SandboxRemoteStateSchema>;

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

export const OpenSandboxRuntimeSchema = strictEnum(['docker', 'kubernetes'], {
  reason: 'OpenSandbox 容器运行时类型强校验'
}).meta({
  description: 'OpenSandbox 底层容器运行时',
  example: 'kubernetes'
});
export type OpenSandboxRuntime = z.infer<typeof OpenSandboxRuntimeSchema>;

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
