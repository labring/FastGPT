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
 * 判断当前是否运行在 OceanBase 主方言模式（非 Mongo 主库，无历史 Mongo-legacy 集合可查）。
 */
export const isOceanBasePrimaryDialect = (): boolean => getPrimaryDbDialect() === 'oceanbase';
