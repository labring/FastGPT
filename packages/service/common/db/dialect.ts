import { getConfiguredDbRuntime } from '@fastgpt/dal/db/runtime';
import { serviceEnv } from '../../env';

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
