import { coreOceanBaseDdlMigrations } from '@fastgpt/dal/db/oceanbase/migrations/registry';
import {
  runOceanBaseDdlMigrations,
  type OceanBaseMigrationLockOptions
} from '@fastgpt/dal/db/oceanbase/migrations/runner';
import type {
  OceanBaseDdlMigration,
  OceanBaseMigrationRunReport
} from '@fastgpt/dal/db/oceanbase/migrations/types';
import { getConfiguredDbRuntime, type DbRuntime } from '@fastgpt/dal/db/runtime';
import type { DbLogger } from '@fastgpt/dal/db/types';
import { getLogger, LogCategories } from '../logger';

export type RunCoreOceanBaseDdlMigrationsOptions = OceanBaseMigrationLockOptions & {
  migrations?: readonly OceanBaseDdlMigration[];
  runtime?: DbRuntime;
  logger?: DbLogger;
};

/**
 * 在主应用启动链中阻塞执行开源主仓（`core`）的 OceanBase 版本化 DDL 迁移。
 *
 * - 当当前 `DbRuntime` 非 `oceanbase`（如默认 `mongo`）时零开销安全返回 `undefined`；
 * - 处于 `packages/service/common/db/` 授权内核桥接边界，隔离上层 `projects/app` 直接导入 `@fastgpt/dal/db/oceanbase/*`。
 */
export const runCoreOceanBaseDdlMigrations = async (
  options: RunCoreOceanBaseDdlMigrationsOptions = {}
): Promise<OceanBaseMigrationRunReport | undefined> => {
  const runtime = options.runtime ?? getConfiguredDbRuntime();
  if (runtime === undefined || runtime.dialect !== 'oceanbase') {
    return undefined;
  }

  const logger =
    options.logger ?? getLogger(LogCategories.INFRA.OCEANBASE ?? LogCategories.INFRA.MONGO);
  return runOceanBaseDdlMigrations({
    ...options,
    scope: 'core',
    migrations: options.migrations ?? coreOceanBaseDdlMigrations,
    runtime,
    logger
  });
};
