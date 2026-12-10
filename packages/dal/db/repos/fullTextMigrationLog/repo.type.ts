import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { fallbackEnum, strictEnum } from '@fastgpt/global/common/zod/enum';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

const FULL_TEXT_MIGRATION_STATUS_VALUES = ['running', 'done', 'failed', 'cancelled'] as const;
export const FullTextMigrationStatusSchema = strictEnum(FULL_TEXT_MIGRATION_STATUS_VALUES, {
  reason: '全文索引迁移日志状态写契约与 CAS 条件强校验'
});
const FullTextMigrationStatusReadSchema = fallbackEnum(
  FULL_TEXT_MIGRATION_STATUS_VALUES,
  'running'
);
export type FullTextMigrationStatus = z.infer<typeof FullTextMigrationStatusSchema>;

export const FullTextMigrationEngineSchema = strictEnum(['milvus'], {
  reason: '全文索引迁移目标引擎标识强校验'
});
export type FullTextMigrationEngine = z.infer<typeof FullTextMigrationEngineSchema>;

/**
 * FullTextMigrationLog 读路径归一化基准 Schema：
 * 兼容历史/裸写文档中缺省或 `null` 的计数、游标、`status` 与可选时间字段，
 * 严格使用 `PersistedDateSchema` 拒绝字符串/数值/Invalid Date 脏日期。
 */
export const FullTextMigrationLogDomainReadSchema = z.object({
  _id: EntityIdSchema,
  migrationId: z.string().min(1),
  newEngine: FullTextMigrationEngineSchema,
  status: FullTextMigrationStatusReadSchema,
  cursor: nullishToDefault(z.string(), ''),
  totalCount: nullishToDefault(z.number().finite(), 0),
  processedCount: nullishToDefault(z.number().finite(), 0),
  skippedCount: nullishToDefault(z.number().finite(), 0),
  failedCount: nullishToDefault(z.number().finite(), 0),
  error: optionalNullToUndefined(z.string()),
  updatedAt: optionalNullToUndefined(PersistedDateSchema),
  createdAt: optionalNullToUndefined(PersistedDateSchema)
});
export type FullTextMigrationLogDomainDTO = z.infer<typeof FullTextMigrationLogDomainReadSchema>;

/** 新建迁移日志写契约（严格校验非空 `migrationId`、非负整数计数与有效 `Date` 实例）。 */
export const CreateFullTextMigrationLogWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  migrationId: z.string().min(1),
  newEngine: FullTextMigrationEngineSchema,
  status: FullTextMigrationStatusSchema.optional().default('running'),
  cursor: z.string().optional().default(''),
  totalCount: z.number().int().nonnegative().optional().default(0),
  processedCount: z.number().int().nonnegative().optional().default(0),
  skippedCount: z.number().int().nonnegative().optional().default(0),
  failedCount: z.number().int().nonnegative().optional().default(0),
  error: z.string().optional(),
  updatedAt: PersistedDateSchema.optional(),
  createdAt: PersistedDateSchema.optional()
});
export type CreateFullTextMigrationLogWriteInput = z.input<
  typeof CreateFullTextMigrationLogWriteSchema
>;

/** 按 `migrationId` 增量更新迁移状态与进度写契约（`error: null` 显式清空错误文本）。 */
export const UpdateFullTextMigrationLogWriteSchema = z.object({
  status: FullTextMigrationStatusSchema.optional(),
  cursor: z.string().optional(),
  totalCount: z.number().int().nonnegative().optional(),
  processedCount: z.number().int().nonnegative().optional(),
  skippedCount: z.number().int().nonnegative().optional(),
  failedCount: z.number().int().nonnegative().optional(),
  error: z.string().nullable().optional(),
  updatedAt: PersistedDateSchema.optional()
});
export type UpdateFullTextMigrationLogWriteInput = z.input<
  typeof UpdateFullTextMigrationLogWriteSchema
>;

/** 断点续跑原子接管 CAS 预置条件（`updatedAt: null` 显式匹配缺失或 `null` 的历史记录）。 */
export const UpdateFullTextMigrationLogExpectedSchema = z.object({
  status: FullTextMigrationStatusSchema.optional(),
  updatedAt: PersistedDateSchema.nullable().optional()
});
export type UpdateFullTextMigrationLogExpectedInput = z.input<
  typeof UpdateFullTextMigrationLogExpectedSchema
>;

export type FullTextMigrationLogRepository = {
  findByMigrationId: (params: {
    migrationId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<FullTextMigrationLogDomainDTO | null>;
  findRunningByEngine: (params: {
    newEngine: FullTextMigrationEngine;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<FullTextMigrationLogDomainDTO | null>;
  create: (params: {
    data: CreateFullTextMigrationLogWriteInput;
    tx?: DbSession;
  }) => Promise<FullTextMigrationLogDomainDTO>;
  updateByMigrationId: (params: {
    migrationId: string;
    data: UpdateFullTextMigrationLogWriteInput;
    expected?: UpdateFullTextMigrationLogExpectedInput;
    tx?: DbSession;
  }) => Promise<boolean>;
};
