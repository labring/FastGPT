import z from 'zod';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

/**
 * FullTextMigrationFailed 读路径归一化基准 Schema：
 * 兼容历史/裸写文档中缺省或 `null` 的 `error` 与 `createdAt`，
 * 严格使用 `PersistedDateSchema` 拒绝字符串/数值/Invalid Date 脏日期。
 */
export const FullTextMigrationFailedDomainReadSchema = z.object({
  _id: EntityIdSchema,
  migrationId: z.string().min(1),
  dataId: z.string().min(1),
  error: optionalNullToUndefined(z.string()),
  createdAt: optionalNullToUndefined(PersistedDateSchema)
});
export type FullTextMigrationFailedDomainDTO = z.infer<
  typeof FullTextMigrationFailedDomainReadSchema
>;

/** 失败行幂等批量写入项契约（按 `(migrationId, dataId)` 幂等 upsert）。 */
export const UpsertFullTextMigrationFailedItemWriteSchema = z.object({
  migrationId: z.string().min(1),
  dataId: z.string().min(1),
  error: z.string(),
  createdAt: PersistedDateSchema.optional()
});
export type UpsertFullTextMigrationFailedItemWriteInput = z.input<
  typeof UpsertFullTextMigrationFailedItemWriteSchema
>;

export type FullTextMigrationFailedRepository = {
  listByMigrationId: (params: {
    migrationId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<FullTextMigrationFailedDomainDTO[]>;
  /** 按 `(migrationId, dataId)` 批量幂等 upsert 失败记录（保留 `ordered: false` 批量性能）。 */
  upsertMany: (params: {
    items: readonly UpsertFullTextMigrationFailedItemWriteInput[];
    tx?: DbSession;
  }) => Promise<void>;
  deleteByDataIds: (params: {
    migrationId: string;
    dataIds: readonly string[];
    tx?: DbSession;
  }) => Promise<number>;
};
