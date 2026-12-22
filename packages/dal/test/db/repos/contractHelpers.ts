import { sql, type Kysely } from 'kysely';
import type { MongoCollectionDefinition } from '../../../db/mongo/collection';
import { getCurrentMongoServerTime } from '../../../testing';

/**
 * 读取当前方言测试库服务端时钟（MongoDB 走 `getCurrentMongoServerTime`，OceanBase 走 `UTC_TIMESTAMP(3)`）。
 */
export const getDbServerNow = async <TDatabase extends Record<string, any>>({
  dialect,
  mongoCollection,
  getObDb
}: {
  dialect: 'mongo' | 'oceanbase';
  mongoCollection: MongoCollectionDefinition<any>;
  getObDb: () => Kysely<TDatabase>;
}): Promise<Date> => {
  if (dialect === 'mongo') {
    return getCurrentMongoServerTime(mongoCollection);
  }
  const row = await sql<{ now: Date }>`SELECT UTC_TIMESTAMP(3) AS \`now\``.execute(getObDb());
  return row.rows[0]!.now;
};

/**
 * 仅用于测试断言中解析底层驱动返回的字符串形态 JSON 列，刻意独立于生产 `parseOceanBaseJsonColumn`。
 */
export const parseJsonIfStr = (value: unknown): unknown =>
  typeof value === 'string' ? JSON.parse(value) : value;
