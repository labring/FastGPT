import type { Pool } from 'pg';
import { getLogger, LogCategories } from '../../logger';

// PG 和 openGauss 使用同一协议，每条语句最多绑定 500 行，分别为 3000 和 2500 个参数。
const batchSize = 500;

/** 拿到连接并准备好首条语句后才登记。单条自动提交，多条在同一事务内写入。 */
export async function insertPgProtocolVectors({
  pool,
  count,
  buildBatchInsert,
  beforeInsert
}: {
  pool: Pool;
  count: number;
  buildBatchInsert: (start: number, end: number) => { sql: string; values: unknown[] };
  beforeInsert?: () => Promise<void>;
}) {
  const client = await pool.connect();
  const multi = count > batchSize;
  try {
    if (multi) await client.query('BEGIN');
    const insertIds: string[] = [];
    for (let start = 0; start < count; start += batchSize) {
      const { sql, values } = buildBatchInsert(start, start + batchSize);
      if (!start) await beforeInsert?.();
      const started = Date.now();
      const { rows } = await client.query<{ id: string }>(sql, values);
      const durationMs = Date.now() - started;
      if (durationMs > 300) {
        getLogger(LogCategories.INFRA.POSTGRES).warn('Slow vector insert', {
          level: durationMs > 1000 ? 'slow-2' : 'slow-1',
          durationMs,
          sql
        });
      }
      insertIds.push(...rows.map(({ id }) => id));
    }
    if (multi) await client.query('COMMIT');
    return { insertIds };
  } catch (error) {
    if (multi) await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
