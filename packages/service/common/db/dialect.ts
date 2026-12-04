import { getConfiguredDbRuntime } from '@fastgpt/dal/db/runtime';
import type { DbDialect } from '@fastgpt/dal/db/types';
import { serviceEnv } from '../../env';

/**
 * 返回当前生效的主业务库方言：
 * 优先读取已装配的 `DbRuntime`，尚未初始化时回退到 `serviceEnv.DB_DIALECT`。
 */
export const getPrimaryDbDialect = (): DbDialect =>
  getConfiguredDbRuntime()?.dialect ?? serviceEnv.DB_DIALECT;

/**
 * 判断当前是否运行在 OceanBase 主方言模式。
 * 若需判断是否具备可读取/迁移的历史 Mongo-legacy 数据源（含伴生 `fallbackMongo` 或显式 `MONGODB_URI`），请使用 `hasLegacyMongoSource`。
 */
export const isOceanBasePrimaryDialect = (): boolean => getPrimaryDbDialect() === 'oceanbase';

/**
 * 判断当前是否可用历史 Mongo-legacy 数据源：
 * - 若已装配 `DbRuntime`：主方言为 `mongo` 或混合 OceanBase 模式下挂载了伴生 `fallbackMongo` 时返回 `true`，
 *   纯 OceanBase（无 `fallbackMongo`）返回 `false`；
 * - 若 `DbRuntime` 尚未初始化：主方言非 `oceanbase` 返回 `true`，`oceanbase` 时仅当进程显式配置了 `MONGODB_URI` 才返回 `true`。
 */
export const hasLegacyMongoSource = (): boolean => {
  if (getConfiguredDbRuntime() !== undefined) {
    return getConfiguredDbRuntime('mongo') !== undefined;
  }
  if (serviceEnv.DB_DIALECT !== 'oceanbase') {
    return true;
  }
  return (process.env.MONGODB_URI ?? '').trim().length > 0;
};
