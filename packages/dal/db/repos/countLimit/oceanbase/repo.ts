import { sql } from 'kysely';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { DbTransactionConflictError } from '../../../errors';
import {
  MAX_OCEANBASE_DELETE_BATCH_LIMIT,
  OceanBaseRepositoryBase,
  utcTimestampOffsetExpr
} from '../../../oceanbase/base';
import { clampQueryLimit, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  COUNT_LIMIT_TTL_MS,
  CountLimitDomainReadSchema,
  DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT,
  TryIncrementCountLimitWriteSchema,
  type CountLimitDomainDTO,
  type CountLimitRepository,
  type TryIncrementCountLimitWriteInput
} from '../repo.type';
import { CountLimitTableName, type CountLimitDatabase, type CountLimitOceanBaseRow } from './table';

const MAX_TRY_INCREMENT_ATTEMPTS = 5;
const TYPE_KEY_UNIQUE_KEY = 'fg_count_limits_type_key';

const PositiveTtlMsSchema = z.number().int().positive();

/** CountLimit 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseCountLimitRepository
  extends OceanBaseRepositoryBase<
    CountLimitDatabase,
    typeof CountLimitTableName,
    typeof CountLimitDomainReadSchema
  >
  implements CountLimitRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: CountLimitTableName,
      readSchema: CountLimitDomainReadSchema,
      runtime
    });
  }

  private mapRow(
    row: Pick<CountLimitOceanBaseRow, '_id' | 'type' | 'key' | 'count' | 'create_time'>
  ) {
    return {
      _id: row._id,
      type: row.type.toString('utf8'),
      key: row.key.toString('utf8'),
      count: row.count,
      createTime: row.create_time
    };
  }

  async findById({ id, tx }: { id: string; tx?: DbSession }): Promise<CountLimitDomainDTO | null> {
    const executor = this.readDb({ tx });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(CountLimitTableName)
      .select(['_id', 'type', 'key', 'count', 'create_time'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async findByTypeAndKey({
    type,
    key,
    ttlMs,
    tx
  }: {
    type: string;
    key: string;
    ttlMs?: number;
    tx?: DbSession;
  }): Promise<CountLimitDomainDTO | null> {
    const executor = this.readDb({ tx });
    if (type.length === 0 || key.length === 0) {
      return null;
    }

    const validTtlMs = ttlMs !== undefined ? PositiveTtlMsSchema.parse(ttlMs) : undefined;
    let query = executor
      .selectFrom(CountLimitTableName)
      .select(['_id', 'type', 'key', 'count', 'create_time'])
      .where('type_hash', '=', hashStr(type))
      .where('key_hash', '=', hashStr(key))
      // 生成列仅用于索引定位，叠加 MEDIUMBLOB 精确字节复验以免疫理论哈希碰撞、PAD SPACE 及 NO_BACKSLASH_ESCAPES。
      .where('type', '=', Buffer.from(type, 'utf8'))
      .where('key', '=', Buffer.from(key, 'utf8'));

    if (validTtlMs !== undefined) {
      // TTL 过滤下推 SQL；保留 create_time / count 为 NULL 的损坏行以维持 fail-fast 契约。
      query = query.where((eb) =>
        eb.or([
          eb('create_time', 'is', null),
          eb('create_time', '>', utcTimestampOffsetExpr(validTtlMs, 'sub')),
          eb('count', 'is', null)
        ])
      );
    }

    const row = await query.executeTakeFirst();
    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async findByKey({
    key,
    ttlMs,
    tx
  }: {
    key: string;
    ttlMs?: number;
    tx?: DbSession;
  }): Promise<CountLimitDomainDTO[]> {
    const executor = this.readDb({ tx });
    if (key.length === 0) {
      return [];
    }

    const validTtlMs = ttlMs !== undefined ? PositiveTtlMsSchema.parse(ttlMs) : undefined;
    let query = executor
      .selectFrom(CountLimitTableName)
      .select(['_id', 'type', 'key', 'count', 'create_time'])
      .where('key_hash', '=', hashStr(key))
      .where('key', '=', Buffer.from(key, 'utf8'));

    if (validTtlMs !== undefined) {
      query = query.where('create_time', '>', utcTimestampOffsetExpr(validTtlMs, 'sub'));
    }

    // `key_hash` 命中 `fg_count_limits_key` 范围扫描；`type` 列为 MEDIUMBLOB，升序即按原始 UTF-8 字节序（NO-PAD）排序，对齐 MongoDB。
    const rows = await query.orderBy('type', 'asc').orderBy('_id', 'asc').execute();

    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  private async tryIncrementInTx({
    id,
    parsed,
    tx,
    executor
  }: {
    id: string;
    parsed: z.output<typeof TryIncrementCountLimitWriteSchema>;
    tx: DbSession;
    executor: ReturnType<OceanBaseCountLimitRepository['db']>;
  }): Promise<CountLimitDomainDTO | null> {
    const typeHash = hashStr(parsed.type);
    const keyHash = hashStr(parsed.key);
    const typeBytes = Buffer.from(parsed.type, 'utf8');
    const keyBytes = Buffer.from(parsed.key, 'utf8');

    // 通过事务内行锁（FOR UPDATE）串行化同 (type, key) 的检查/重置/累加/返回闭环，
    // 保证并发递增精确返回递增后计数值，并兼容 OceanBase 1062 不中毒当前事务的特性。
    for (let attempt = 0; attempt < MAX_TRY_INCREMENT_ATTEMPTS; attempt += 1) {
      const lockedRows = await this.selectForUpdate({
        tx,
        skipLocked: false,
        buildQuery: (db) =>
          db
            .selectFrom(CountLimitTableName)
            .select([
              '_id',
              'type',
              'key',
              'count',
              'create_time',
              sql<Date>`UTC_TIMESTAMP(3)`.as('__db_now')
            ])
            .where('type_hash', '=', typeHash)
            .where('key_hash', '=', keyHash)
            .where('type', '=', typeBytes)
            .where('key', '=', keyBytes)
      });

      const existing = lockedRows[0];
      if (existing !== undefined) {
        const parsedExisting = this.parseRow(this.mapRow(existing));
        const expired =
          parsedExisting.createTime.getTime() <= existing.__db_now.getTime() - parsed.ttlMs;

        if (expired) {
          await executor
            .updateTable(CountLimitTableName)
            .set({
              count: parsed.delta,
              create_time: existing.__db_now
            })
            .where('_id', '=', parsedExisting._id)
            .execute();

          return this.parseRow({
            _id: parsedExisting._id,
            type: parsedExisting.type,
            key: parsedExisting.key,
            count: parsed.delta,
            createTime: existing.__db_now
          });
        }

        if (parsedExisting.count >= parsed.maxCount) {
          return null;
        }

        const nextCount = parsedExisting.count + parsed.delta;
        await executor
          .updateTable(CountLimitTableName)
          .set({ count: nextCount })
          .where('_id', '=', parsedExisting._id)
          .execute();

        return this.parseRow({
          _id: parsedExisting._id,
          type: parsedExisting.type,
          key: parsedExisting.key,
          count: nextCount,
          createTime: parsedExisting.createTime
        });
      }

      try {
        await this.withUniqueConflict(
          () =>
            executor
              .insertInto(CountLimitTableName)
              .values({
                _id: id,
                type: typeBytes,
                key: keyBytes,
                count: parsed.delta,
                create_time: sql<Date>`UTC_TIMESTAMP(3)`
              })
              .execute(),
          { table: CountLimitTableName }
        );

        const createdRow = await executor
          .selectFrom(CountLimitTableName)
          .select(['_id', 'type', 'key', 'count', 'create_time'])
          .where('_id', '=', id)
          .executeTakeFirst();

        return this.parseRow(createdRow !== undefined ? this.mapRow(createdRow) : undefined);
      } catch (error) {
        if (
          this.isUniqueConflictOnKey({
            error,
            table: CountLimitTableName,
            keyNames: [TYPE_KEY_UNIQUE_KEY]
          })
        ) {
          // 并发插入竞争同一 (type, key) 时重试；下轮 SELECT ... FOR UPDATE 将读取胜者已提交行。
          continue;
        }
        throw error;
      }
    }

    throw new DbTransactionConflictError(
      undefined,
      'CountLimit concurrent tryIncrement exceeded retry attempts'
    );
  }

  async tryIncrement({
    data,
    tx
  }: {
    data: TryIncrementCountLimitWriteInput;
    tx?: DbSession;
  }): Promise<CountLimitDomainDTO | null> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = TryIncrementCountLimitWriteSchema.parse(data);
    if (parsed.maxCount <= 0) {
      return null;
    }

    const id = parsed._id !== undefined ? this.normalizeId(parsed._id) : createEntityId();
    return writeTx.run((activeExecutor, activeTx) =>
      this.tryIncrementInTx({ id, parsed, tx: activeTx, executor: activeExecutor })
    );
  }

  async deleteByKey({ key, tx }: { key: string; tx?: DbSession }): Promise<number> {
    const executor = this.db(tx);
    if (key.length === 0) {
      return 0;
    }

    const keyHash = hashStr(key);
    const keyBytes = Buffer.from(key, 'utf8');
    return this.deleteInBoundedBatches({
      tx,
      executeBatch: (limit) => {
        const query = executor
          .deleteFrom(CountLimitTableName)
          .where('key_hash', '=', keyHash)
          .where('key', '=', keyBytes);
        return (limit !== undefined ? query.limit(limit) : query).executeTakeFirst();
      }
    });
  }

  async deleteExpiredBefore({
    before,
    ttlMs,
    limit = DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT,
    tx
  }: {
    before?: Date;
    ttlMs?: number;
    limit?: number;
    tx?: DbSession;
  } = {}): Promise<number> {
    const executor = this.db(tx);
    const validBefore = before !== undefined ? PersistedDateSchema.parse(before) : undefined;
    const validTtlMs =
      validBefore === undefined
        ? ttlMs !== undefined
          ? PositiveTtlMsSchema.parse(ttlMs)
          : COUNT_LIMIT_TTL_MS
        : undefined;
    if (!Number.isInteger(limit) || limit <= 0) {
      return 0;
    }
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT,
      maxLimit: MAX_OCEANBASE_DELETE_BATCH_LIMIT
    });

    const result = await executor
      .deleteFrom(CountLimitTableName)
      .where(
        'create_time',
        '<=',
        validBefore !== undefined
          ? validBefore
          : utcTimestampOffsetExpr(validTtlMs ?? COUNT_LIMIT_TTL_MS, 'sub')
      )
      .orderBy('create_time', 'asc')
      .orderBy('_id', 'asc')
      .limit(safeLimit)
      .executeTakeFirst();

    return Number(result.numDeletedRows ?? 0n);
  }
}
