import { randomUUID } from 'node:crypto';
import z from 'zod';
import { createEntityId, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import {
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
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
import { timerLockMongoCollection, type TimerLockMongoDoc } from './schema';

const TIMER_LOCK_PROJECTION = {
  _id: 1,
  timerId: 1,
  expiredTime: 1,
  ownerToken: 1
} as const;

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

  private async getServerTime(): Promise<Date> {
    const database = this.model.db.db;
    if (database === undefined) {
      throw new Error('MongoDB is not connected');
    }

    const { localTime } = await database.command({ hello: 1 });
    if (!(localTime instanceof Date)) {
      throw new Error('MongoDB hello response does not contain localTime');
    }

    return localTime;
  }

  async findById({ id, tx }: { id: string; tx?: DbSession }): Promise<TimerLockDomainDTO | null> {
    if (!isValidEntityId(id)) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: this.oid(id) }, TIMER_LOCK_PROJECTION, this.txOpts(tx))
      .lean();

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

    const doc = await this.model
      .findOne({ timerId }, TIMER_LOCK_PROJECTION, this.txOpts(tx))
      .lean();

    return this.parseNullable(doc);
  }

  async tryAcquire({
    data,
    tx
  }: {
    data: AcquireTimerLockWriteInput;
    tx?: DbSession;
  }): Promise<AcquiredTimerLockDTO | null> {
    const parsed = AcquireTimerLockWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const ownerToken = parsed.ownerToken ?? randomUUID();
    const txOpts = this.txOpts(tx);
    // 只有已开启活跃事务的会话才会受 E11000 中止事务语义影响；普通 startSession() 走单次原子 upsert 并透传 session。
    const inActiveTransaction = txOpts.session?.inTransaction() === true;

    // 统一按数据库服务端 $$NOW 判定过期与计算新期限，避免多实例宿主机时钟偏差。
    // 使用 $add 而非 $dateAdd 以兼容 MongoDB 4.4+；注意 MongoDB 禁止在 upsert 查询条件中使用 $expr，
    // 因此先执行无 upsert 的原子过期抢占，再执行仅在不存在时触发的原子条件插入。
    // 读契约严格仅接受 BSON Date；对非 Date 损坏记录（missing/null/string/bool/array 等无法触发 TTL 清理），
    // 显式按 $type != 'date' 判定为损坏并原地自愈覆写，不依赖隐式 BSON 跨类型排序，避免 timerId 永久死锁。
    const expiredLockFilter = {
      timerId: parsed.timerId,
      $expr: {
        $or: [{ $ne: [{ $type: '$expiredTime' }, 'date'] }, { $lte: ['$expiredTime', '$$NOW'] }]
      }
    };

    const preempted = await this.model
      .findOneAndUpdate(
        expiredLockFilter,
        [
          {
            $set: {
              expiredTime: { $add: ['$$NOW', parsed.ttlMs] },
              // 外部字符串必须包进 $literal，防止以 `$` 开头的 ownerToken 被聚合管道解释为字段路径。
              ownerToken: { $literal: ownerToken }
            }
          }
        ],
        {
          ...txOpts,
          projection: TIMER_LOCK_PROJECTION,
          returnDocument: 'after',
          setDefaultsOnInsert: false
        }
      )
      .lean();

    if (preempted !== null) {
      return this.parseRow(preempted, AcquiredTimerLockReadSchema);
    }

    // 活跃事务内不能直接用 upsert=true 试探写：MongoDB 中 E11000 会中止整个服务端事务，
    // 因此先查一次是否存在活跃锁以正常返回 null；普通会话与无会话路径直接竞争插入并兜底 E11000。
    if (inActiveTransaction) {
      const active = await this.model
        .findOne({ timerId: parsed.timerId }, { _id: 1 }, txOpts)
        .lean();
      if (active !== null) {
        return null;
      }
    }

    const lockSetPipeline = [
      {
        $set: {
          // 外部字符串必须包进 $literal，防止以 `$` 开头的 timerId / ownerToken 被聚合管道解释为字段路径。
          timerId: { $literal: parsed.timerId },
          expiredTime: { $add: ['$$NOW', parsed.ttlMs] },
          ownerToken: { $literal: ownerToken }
        }
      }
    ];

    try {
      const created = await this.model
        .findOneAndUpdate(
          {
            _id: this.oid(id),
            timerId: parsed.timerId,
            // 防止调用方显式传入与活跃锁相同的 _id 时误匹配覆盖活跃锁
            expiredTime: { $exists: false }
          },
          lockSetPipeline,
          {
            ...txOpts,
            projection: TIMER_LOCK_PROJECTION,
            upsert: true,
            returnDocument: 'after',
            setDefaultsOnInsert: false
          }
        )
        .lean();

      return this.parseNullable(created, AcquiredTimerLockReadSchema);
    } catch (error) {
      if (isTimerIdDuplicateConflict(error)) {
        if (inActiveTransaction) {
          // 同名锁在事务快照后被并发插入导致事务中止，转为可重试冲突由 runInTransaction 重开会话。
          throw new DbTransactionConflictError(
            error,
            'TimerLock concurrent insert conflict inside transaction'
          );
        }
        return null;
      }
      if (isDbUniqueConflictError(error)) {
        throw new DbUniqueConflictError({ table: this.tableName, cause: error });
      }
      throw error;
    }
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
    if (timerId.length === 0 || ownerToken.length === 0) {
      return 0;
    }

    const res = await this.model.deleteOne({ timerId, ownerToken }, this.txOpts(tx));
    return res.deletedCount ?? 0;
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
      { timerId: new RegExp(`${replaceRegChars(suffix)}$`) },
      this.txOpts(tx)
    );
    return res.deletedCount ?? 0;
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
    if (!Number.isInteger(limit) || limit <= 0) {
      return 0;
    }

    const cutoff = before !== undefined ? z.date().parse(before) : await this.getServerTime();
    const txOpts = this.txOpts(tx);
    // 沿 expiredTime_1 索引有序投影 _id，避免全表扫描与内存 SORT。
    const expiredDocs = await this.model
      .find(
        { expiredTime: { $lte: cutoff } },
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

    // 二次附带 expiredTime <= cutoff 守卫，防止在读批与删除间隙被原地抢占延期的锁遭误删。
    const res = await this.model.deleteMany(
      {
        _id: { $in: expiredDocs.map((doc) => doc._id) },
        expiredTime: { $lte: cutoff }
      },
      txOpts
    );

    return res.deletedCount ?? 0;
  }
}
