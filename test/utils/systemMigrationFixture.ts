import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemMigrationStateRepoToken } from '@fastgpt/dal/db/repos/systemMigrationState/repo';
import type { SystemMigrationStateDTO } from '@fastgpt/dal/db/repos/systemMigrationState/repo.type';
import { connectionMongo } from '@fastgpt/service/common/mongo';

export const SYSTEM_MIGRATION_STATE_COLLECTION_NAME = 'system_migration_states';
export const SYSTEM_MIGRATION_FAILED_RECORD_COLLECTION_NAME = 'system_migration_failed_records';

export type SystemMigrationStateRawDoc = { _id: string } & Record<string, unknown>;

/** 获取 `system_migration_states` 原始 MongoDB 集合句柄（字符串主键 `_id`），仅供测试注入租约过期或历史脏数据。 */
export const getSystemMigrationStateCollection = () =>
  connectionMongo.connection.collection<SystemMigrationStateRawDoc>(
    SYSTEM_MIGRATION_STATE_COLLECTION_NAME
  );

/** 获取 `system_migration_failed_records` 原始 MongoDB 集合句柄，仅供测试构造或清理迁移失败明细。 */
export const getSystemMigrationFailedRecordCollection = () =>
  connectionMongo.connection.collection<Record<string, unknown>>(
    SYSTEM_MIGRATION_FAILED_RECORD_COLLECTION_NAME
  );

/** 通过 DAL 仓储读取单个迁移任务状态，缺失时返回 `null`。 */
export const findSystemMigrationState = async (
  migrationId: string
): Promise<SystemMigrationStateDTO | null> =>
  (await injectRepo(SystemMigrationStateRepoToken).findByIds({ migrationIds: [migrationId] }))[0] ??
  null;
