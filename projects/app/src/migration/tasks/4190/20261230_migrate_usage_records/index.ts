import type { SystemMigrationContext } from '@/migration/registry';
import { runUsageMigration } from '../usageRecords/run';

/** 旧节点和在途旧写入退出后手动执行。全程保留内嵌副本，备份并对账后再单独清理。 */
export const migrateUsageRecords = (context: SystemMigrationContext) =>
  runUsageMigration(context, false);
