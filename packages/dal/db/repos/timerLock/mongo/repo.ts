import { createEntityId, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import {
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  AcquireTimerLockWriteSchema,
  DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT,
  TimerLockDomainReadSchema,
  type AcquireTimerLockWriteInput,
  type TimerLockDomainDTO,
  type TimerLockRepository
} from '../repo.type';
import { timerLockMongoCollection, type TimerLockMongoDoc } from './schema';

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const hasKeyPatternField = ({
  error,
  field,
  depth = 0
}: {
  error: unknown;
  field: string;
  depth?: number;
}): boolean | undefined => {
  if (depth > 3 || error === null || error === undefined || typeof error !== 'object') {
    return undefined;
  }

  if ('keyPattern' in error && typeof error.keyPattern === 'object' && error.keyPattern !== null) {
    return Object.hasOwn(error.keyPattern, field);
  }

  if (
    'errorResponse' in error &&
    typeof error.errorResponse === 'object' &&
    error.errorResponse !== null
  ) {
    const nested = hasKeyPatternField({
      error: error.errorResponse,
      field,
      depth: depth + 1
    });
    if (nested !== undefined) {
      return nested;
    }
  }

  if ('cause' in error && error.cause !== undefined && error.cause !== error) {
    return hasKeyPatternField({ error: error.cause, field, depth: depth + 1 });
  }

  return undefined;
};

/** 区分业务唯一键 `timerId_1` 竞争与主键 `_id_` 冲突，避免将重复 `_id` 误吞为锁被占用。 */
const isTimerIdDuplicateConflict = (error: unknown): boolean =>
  isDbUniqueConflictError(error) && hasKeyPatternField({ error, field: 'timerId' }) !== false;

/** TimerLock 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoTimerLockRepository
  extends MongoRepositoryBase<TimerLockMongoDoc, typeof TimerLockDomainReadSchema>
  implements TimerLockRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: timerLockMongoCollection,
      readSchema: TimerLockDomainReadSchema,
      runtime
    });
  }

  async findById({ id, tx }: { id: string; tx?: DbSession }): Promise<TimerLockDomainDTO | null> {
    if (!isValidEntityId(id)) {
      return null;
    }

    const doc = await this.model.findOne({ _id: this.oid(id) }, undefined, this.txOpts(tx)).lean();

    return this.parseNullable(doc);
  }

  async findByTimerId({
    timerId,
    tx
  }: {
    timerId: string;
    tx?: DbSession;
  }): Promise<TimerLockDomainDTO | null> {
    if (timerId.length === 0) {
      return null;
    }

    const doc = await this.model.findOne({ timerId }, undefined, this.txOpts(tx)).lean();

    return this.parseNullable(doc);
  }

  async tryAcquire({
    data,
    tx
  }: {
    data: AcquireTimerLockWriteInput;
    tx?: DbSession;
  }): Promise<TimerLockDomainDTO | null> {
    const parsed = AcquireTimerLockWriteSchema.parse(data);
    const now = parsed.now ?? new Date();
    const id = parsed._id ?? createEntityId();
    const txOpts = this.txOpts(tx);

    // 活跃事务内不能直接用 upsert=true 试探写：MongoDB 中 E11000 会中止整个服务端事务。
    // 先尝试原子覆盖过期锁，再查一次是否存在活跃锁，最后才插入新记录。
    if (txOpts.session !== undefined) {
      const preempted = await this.model
        .findOneAndUpdate(
          { timerId: parsed.timerId, expiredTime: { $lte: now } },
          { $set: { expiredTime: parsed.expiredTime } },
          { ...txOpts, returnDocument: 'after' }
        )
        .lean();

      if (preempted !== null) {
        return this.parseRow(preempted);
      }

      const active = await this.model
        .findOne({ timerId: parsed.timerId }, { _id: 1 }, txOpts)
        .lean();
      if (active !== null) {
        return null;
      }

      try {
        const [created] = await this.model.create(
          [
            {
              _id: this.oid(id),
              timerId: parsed.timerId,
              expiredTime: parsed.expiredTime
            }
          ],
          txOpts
        );
        return this.parseRow(created.toObject());
      } catch (error) {
        if (isTimerIdDuplicateConflict(error)) {
          // 同名锁在事务快照后被并发插入导致事务中止，转为可重试冲突由 runInTransaction 重开会话。
          throw new DbTransactionConflictError(
            error,
            'TimerLock concurrent insert conflict inside transaction'
          );
        }
        if (isDbUniqueConflictError(error)) {
          throw new DbUniqueConflictError({ table: this.tableName, cause: error });
        }
        throw error;
      }
    }

    try {
      // 非事务路径单次原子条件 Upsert：仅当不存在或已过期（expiredTime <= now）时获锁，且绝不覆写原 _id。
      const doc = await this.model
        .findOneAndUpdate(
          { timerId: parsed.timerId, expiredTime: { $lte: now } },
          {
            $set: { expiredTime: parsed.expiredTime },
            $setOnInsert: { _id: this.oid(id) }
          },
          {
            upsert: true,
            returnDocument: 'after'
          }
        )
        .lean();

      return this.parseNullable(doc);
    } catch (error) {
      if (isTimerIdDuplicateConflict(error)) {
        return null;
      }
      if (isDbUniqueConflictError(error)) {
        throw new DbUniqueConflictError({ table: this.tableName, cause: error });
      }
      throw error;
    }
  }

  async deleteByTimerId({ timerId, tx }: { timerId: string; tx?: DbSession }): Promise<number> {
    if (timerId.length === 0) {
      return 0;
    }

    const res = await this.model.deleteOne({ timerId }, this.txOpts(tx));
    return res.deletedCount ?? 0;
  }

  async deleteByTimerIdSuffix({ suffix, tx }: { suffix: string; tx?: DbSession }): Promise<number> {
    if (suffix.length === 0) {
      return 0;
    }

    const res = await this.model.deleteMany(
      { timerId: new RegExp(`${escapeRegExp(suffix)}$`) },
      this.txOpts(tx)
    );
    return res.deletedCount ?? 0;
  }

  async deleteExpiredBefore({
    before,
    limit = DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT,
    tx
  }: {
    before: Date;
    limit?: number;
    tx?: DbSession;
  }): Promise<number> {
    if (!Number.isInteger(limit) || limit <= 0) {
      return 0;
    }

    const txOpts = this.txOpts(tx);
    // 沿 expiredTime_1 索引有序投影 _id，避免全表扫描与内存 SORT。
    const expiredDocs = await this.model
      .find(
        { expiredTime: { $lte: before } },
        { _id: 1 },
        {
          ...txOpts,
          sort: { expiredTime: 1 },
          limit
        }
      )
      .lean();

    if (expiredDocs.length === 0) {
      return 0;
    }

    // 二次附带 expiredTime <= before 守卫，防止在读批与删除间隙被原地抢占延期的锁遭误删。
    const res = await this.model.deleteMany(
      {
        _id: { $in: expiredDocs.map((doc) => doc._id) },
        expiredTime: { $lte: before }
      },
      txOpts
    );

    return res.deletedCount ?? 0;
  }
}
