/**
 * 沙盒模块服务端共享类型。
 *
 * 只定义 sandbox 实例、provider 和生命周期 operation，不访问服务端资源。
 */
import z from 'zod';
import {
  SandboxInstanceStatusSchema,
  SandboxLimitSchema,
  SandboxOperationTypeSchema,
  SandboxSourceTypeSchema,
  SandboxStableStatusSchema,
  type SandboxInstanceStatusType
} from '@fastgpt/global/core/ai/sandbox/type';
import { expectedOperationByStatus, sandboxActiveStatusList } from './constants';

// ---- 沙盒实例 DB 类型 ----
export const SANDBOX_PROVIDER = 'opensandbox' as const;
const SandboxProviderSchema = z.literal(SANDBOX_PROVIDER);
export type SandboxProviderType = z.infer<typeof SandboxProviderSchema>;

/** 判断实例是否处于计入 Quota 的活跃状态。 */
export const isSandboxActiveStatus = (status: SandboxInstanceStatusType) =>
  sandboxActiveStatusList.some((activeStatus) => activeStatus === status);

const SandboxVolumeSchema = z.object({
  name: z.string(),
  claimName: z.string().optional(),
  mountPath: z.string(),
  subPath: z.string().optional()
});

const SandboxArchiveInfoSchema = z.object({
  objectKey: z.string().min(1),
  generation: z.string().min(1),
  format: z.literal('tar.zst'),
  sizeBytes: z.number().int().nonnegative(),
  archivedAt: z.coerce.date()
});
export type SandboxArchiveInfoType = z.infer<typeof SandboxArchiveInfoSchema>;

const SandboxStorageSchema = z.object({
  volumes: z.array(SandboxVolumeSchema).optional(),
  mountPath: z.string().optional(),
  archive: SandboxArchiveInfoSchema.optional()
});
export type SandboxStorageType = z.infer<typeof SandboxStorageSchema>;

const SandboxOperationSchema = z.object({
  id: z.string().min(1),
  type: SandboxOperationTypeSchema,
  phase: z.string().min(1),
  previousStatus: SandboxStableStatusSchema.optional(),
  startedAt: z.coerce.date(),
  heartbeatAt: z.coerce.date(),
  failedAt: z.coerce.date().optional(),
  retryAfter: z.coerce.date().optional(),
  error: z.string().optional()
});

export const SandboxInstanceZodSchema = z
  .object({
    _id: z.string(),
    sandboxId: z.string(),
    sourceType: SandboxSourceTypeSchema,
    sourceId: z.string(),
    userId: z.string(),
    status: SandboxInstanceStatusSchema,
    lastActiveAt: z.coerce.date(),
    createdAt: z.coerce.date(),
    limit: SandboxLimitSchema.nullish(),
    provider: SandboxProviderSchema,
    instanceId: z.string().optional(),
    storage: SandboxStorageSchema.nullish(),
    teamId: z.string().optional(),
    image: z.string().trim().min(1).optional(),
    versionId: z.string().optional(),
    operation: SandboxOperationSchema.optional()
  })
  .superRefine((instance, ctx) => {
    const expectedOperation = expectedOperationByStatus[instance.status];
    const operation = instance.operation;

    if (!expectedOperation && operation) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['operation'],
        message: `Stable status ${instance.status} must not keep an operation`
      });
      return;
    }
    if (expectedOperation && operation?.type !== expectedOperation) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['operation'],
        message: `Status ${instance.status} requires ${expectedOperation} operation`
      });
    }
  });
export type SandboxInstanceSchemaType = z.infer<typeof SandboxInstanceZodSchema>;

/** Mongo 中与单字符串镜像等价的存储形态（标准字符串或 4.18.0 早期落库的 `{ repository, tag? }` 对象）。 */
export type SandboxImageStoredForm = string | { repository: string; tag?: string };
