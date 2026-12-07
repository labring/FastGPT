import { z } from 'zod';
import {
  SystemMigrationDataSchema,
  SystemMigrationFailureDetailSchema,
  SystemMigrationStageKeySchema,
  type SystemMigrationFailedRecord
} from '@fastgpt/global/migration/schema';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { PersistedDateSchema } from '../../parse';
import type { DbSession, DbWriteOptions } from '../../types';

/** 系统升级单条失败记录读取契约。 */
export const SystemMigrationFailedRecordReadSchema = z.object({
  _id: EntityIdSchema,
  migrationId: z.string().min(1),
  runId: z.string().min(1),
  stageKey: SystemMigrationStageKeySchema,
  data: SystemMigrationDataSchema,
  reason: SystemMigrationFailureDetailSchema,
  createdAt: optionalNullToUndefined(PersistedDateSchema)
});

export type SystemMigrationFailedRecordDTO = z.infer<typeof SystemMigrationFailedRecordReadSchema>;

export const SystemMigrationFailedRecordCountReadSchema = z.object({
  migrationId: z.string().min(1),
  stageKey: SystemMigrationStageKeySchema,
  count: z.number().int().nonnegative()
});

export type SystemMigrationFailedRecordCountDTO = z.infer<
  typeof SystemMigrationFailedRecordCountReadSchema
>;

/** 系统升级失败数据明细仓储契约。 */
export type SystemMigrationFailedRecordRepository = {
  /** 按 `_id` 升序全量读取指定迁移任务（可选按阶段过滤）的失败数据快照。 */
  findByMigrationId(params: {
    migrationId: string;
    stageKey?: string;
    tx?: DbSession;
  }): Promise<SystemMigrationFailedRecordDTO[]>;

  /** 在数据库侧按 `(migrationId, stageKey)` 聚合统计失败记录数。 */
  countByMigrationIdsAndStage(params: {
    migrationIds: readonly string[];
    tx?: DbSession;
  }): Promise<SystemMigrationFailedRecordCountDTO[]>;

  /**
   * 替换指定迁移任务的完整失败数据快照（500 条分片写入）。
   * 因内部先删后分批写，必须由调用方传入活跃事务以保证失败快照替换原子性。
   */
  replaceByMigrationId(params: {
    migrationId: string;
    runId: string;
    failedRecords: readonly SystemMigrationFailedRecord[];
    createdAt?: Date;
    tx: DbSession;
  }): Promise<void>;

  /** 清空指定迁移任务的全部失败记录，返回删除条数。 */
  deleteByMigrationId(params: { migrationId: string } & DbWriteOptions): Promise<number>;
};
