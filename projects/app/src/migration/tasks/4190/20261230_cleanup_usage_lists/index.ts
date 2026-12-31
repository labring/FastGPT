import type { SystemMigrationContext } from '@/migration/registry';
import { runUsageMigration } from '../usageRecords/run';

/** 转换任务成功且管理员确认已对账并可恢复备份后，才允许删除旧的内嵌副本。 */
export const cleanupUsageLists = (context: SystemMigrationContext) =>
  runUsageMigration(context, true);
