import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  escapeOceanBaseLikePattern,
  MAX_OCEANBASE_DELETE_BATCH_LIMIT,
  OceanBaseRepositoryBase,
  sqlExactOceanBaseStringEq,
  sqlLikeWithEscape,
  utcTimestampOffsetExpr
} from '../../../oceanbase/base';
import { clampQueryLimit, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  AcquiredTimerLockReadSchema,
  AcquireTimerLockWriteSchema,
  DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT,
  TimerLockDomainReadSchema,
  type AcquiredTimerLockDTO,
  type AcquireTimerLockWriteInput,
  type TimerLockDomainDTO,
  type TimerLockRepository
} from '../repo.type';
import { TimerLockTableName, type TimerLockDatabase, type TimerLockOceanBaseRow } from './table';

const TIMER_ID_UNIQUE_KEY = 'fg_timer_locks_timer_id';

/** TimerLock 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseTimerLockRepository
  extends OceanBaseRepositoryBase<
    TimerLockDatabase,
    typeof TimerLockTableName,
    typeof TimerLockDomainReadSchema
  >
  implements TimerLockRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: TimerLockTableName,
      readSchema: TimerLockDomainReadSchema,
      runtime
    });
  }

  private mapRow(
    row: Pick<TimerLockOceanBaseRow, '_id' | 'timer_id' | 'expired_time' | 'owner_token'>
  ) {
    return {
      _id: row._id,
      timerId: row.timer_id,
      expiredTime: row.expired_time,
      ownerToken: row.owner_token
    };
  }

  async findById({ id, tx }: { id: string; tx?: DbSession }): Promise<TimerLockDomainDTO | null> {
    const executor = this.readDb({ tx });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TimerLockTableName)
      .select(['_id', 'timer_id', 'expired_time', 'owner_token'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async findByTimerId({
    timerId,
    tx
  }: {
    timerId: string;
    tx?: DbSession;
  }): Promise<TimerLockDomainDTO | null> {
    const executor = this.readDb({ tx });
    if (timerId.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(TimerLockTableName)
      .select(['_id', 'timer_id', 'expired_time', 'owner_token'])
      .where(sqlExactOceanBaseStringEq('timer_id', timerId))
      .where('timer_id_len', '=', Buffer.byteLength(timerId, 'utf8'))
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async tryAcquire({
    data,
    tx
  }: {
    data: AcquireTimerLockWriteInput;
    tx?: DbSession;
  }): Promise<AcquiredTimerLockDTO | null> {
    const executor = this.db(tx);
    const parsed = AcquireTimerLockWriteSchema.parse(data);
    const id = parsed._id !== undefined ? this.normalizeId(parsed._id) : createEntityId();
    const ownerToken = parsed.ownerToken ?? randomUUID();

    // 统一按服务端 UTC_TIMESTAMP(3) 原子覆写已过期锁（或 expired_time IS NULL 的损坏行）；
    // 旧版无令牌锁（owner_token IS NULL）仍等待其主动释放或 TTL 清理，不抢占。
    const updateRes = await executor
      .updateTable(TimerLockTableName)
      .set({
        expired_time: utcTimestampOffsetExpr(parsed.ttlMs, 'add'),
        owner_token: ownerToken
      })
      .where(sqlExactOceanBaseStringEq('timer_id', parsed.timerId))
      .where('timer_id_len', '=', Buffer.byteLength(parsed.timerId, 'utf8'))
      .where((eb) =>
        eb.or([
          eb('expired_time', 'is', null),
          eb.and([
            eb('owner_token', 'is not', null),
            eb('expired_time', '<=', sql<Date>`UTC_TIMESTAMP(3)`)
          ])
        ])
      )
      .executeTakeFirst();

    if (Number(updateRes.numUpdatedRows ?? 0n) > 0) {
      const preemptedRow = await executor
        .selectFrom(TimerLockTableName)
        .select(['_id', 'timer_id', 'expired_time', 'owner_token'])
        .where(sqlExactOceanBaseStringEq('timer_id', parsed.timerId))
        .where('timer_id_len', '=', Buffer.byteLength(parsed.timerId, 'utf8'))
        .where(sqlExactOceanBaseStringEq('owner_token', ownerToken))
        .where('expired_time', '>', sql<Date>`UTC_TIMESTAMP(3)`)
        .executeTakeFirst();

      return this.parseNullable(
        preemptedRow !== undefined ? this.mapRow(preemptedRow) : undefined,
        AcquiredTimerLockReadSchema
      );
    }

    if (tx !== undefined) {
      const existing = await executor
        .selectFrom(TimerLockTableName)
        .select(['_id'])
        .where(sqlExactOceanBaseStringEq('timer_id', parsed.timerId))
        .where('timer_id_len', '=', Buffer.byteLength(parsed.timerId, 'utf8'))
        .executeTakeFirst();
      if (existing !== undefined) {
        return null;
      }
    }

    try {
      await this.withUniqueConflict(
        () =>
          executor
            .insertInto(TimerLockTableName)
            .values({
              _id: id,
              timer_id: parsed.timerId,
              expired_time: utcTimestampOffsetExpr(parsed.ttlMs, 'add'),
              owner_token: ownerToken
            })
            .execute(),
        { table: TimerLockTableName }
      );
    } catch (error) {
      if (
        this.isUniqueConflictOnKey({
          error,
          table: TimerLockTableName,
          keyNames: [TIMER_ID_UNIQUE_KEY]
        })
      ) {
        return null;
      }
      throw error;
    }

    const createdRow = await executor
      .selectFrom(TimerLockTableName)
      .select(['_id', 'timer_id', 'expired_time', 'owner_token'])
      .where('_id', '=', id)
      .where(sqlExactOceanBaseStringEq('timer_id', parsed.timerId))
      .where(sqlExactOceanBaseStringEq('owner_token', ownerToken))
      .where('expired_time', '>', sql<Date>`UTC_TIMESTAMP(3)`)
      .executeTakeFirst();

    return this.parseNullable(
      createdRow !== undefined ? this.mapRow(createdRow) : undefined,
      AcquiredTimerLockReadSchema
    );
  }

  async releaseByOwner({
    timerId,
    ownerToken,
    tx
  }: {
    timerId: string;
    ownerToken: string;
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    if (timerId.length === 0 || ownerToken.length === 0) {
      return 0;
    }

    const result = await executor
      .deleteFrom(TimerLockTableName)
      .where(sqlExactOceanBaseStringEq('timer_id', timerId))
      .where('timer_id_len', '=', Buffer.byteLength(timerId, 'utf8'))
      .where(sqlExactOceanBaseStringEq('owner_token', ownerToken))
      .executeTakeFirst();

    return Number(result.numDeletedRows ?? 0n);
  }

  async deleteByTimerId({ timerId, tx }: { timerId: string; tx?: DbSession }): Promise<number> {
    const executor = this.db(tx);
    if (timerId.length === 0) {
      return 0;
    }

    const result = await executor
      .deleteFrom(TimerLockTableName)
      .where(sqlExactOceanBaseStringEq('timer_id', timerId))
      .where('timer_id_len', '=', Buffer.byteLength(timerId, 'utf8'))
      .executeTakeFirst();

    return Number(result.numDeletedRows ?? 0n);
  }

  async deleteByTimerIdSuffix({ suffix, tx }: { suffix: string; tx?: DbSession }): Promise<number> {
    const executor = this.db(tx);
    if (suffix.length === 0) {
      return 0;
    }

    const result = await executor
      .deleteFrom(TimerLockTableName)
      .where(sqlLikeWithEscape('timer_id', `%${escapeOceanBaseLikePattern(suffix)}`))
      .executeTakeFirst();

    return Number(result.numDeletedRows ?? 0n);
  }

  async deleteExpiredBefore({
    before,
    limit = DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT,
    tx
  }: {
    before?: Date;
    limit?: number;
    tx?: DbSession;
  } = {}): Promise<number> {
    const executor = this.db(tx);
    const validBefore = before !== undefined ? PersistedDateSchema.parse(before) : undefined;
    if (!Number.isInteger(limit) || limit <= 0) {
      return 0;
    }
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT,
      maxLimit: MAX_OCEANBASE_DELETE_BATCH_LIMIT
    });

    const result = await executor
      .deleteFrom(TimerLockTableName)
      .where(
        'expired_time',
        '<=',
        validBefore !== undefined ? validBefore : sql<Date>`UTC_TIMESTAMP(3)`
      )
      .orderBy('expired_time', 'asc')
      .orderBy('_id', 'asc')
      .limit(safeLimit)
      .executeTakeFirst();

    return Number(result.numDeletedRows ?? 0n);
  }
}
