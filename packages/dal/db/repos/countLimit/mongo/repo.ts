import type { ClientSession } from 'mongoose';
import z from 'zod';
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
  COUNT_LIMIT_TTL_MS,
  CountLimitDomainReadSchema,
  DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT,
  RequiredPersistedDateSchema,
  TryIncrementCountLimitWriteSchema,
  type CountLimitDomainDTO,
  type CountLimitRepository,
  type TryIncrementCountLimitWriteInput
} from '../repo.type';
import { countLimitMongoCollection, type CountLimitMongoDoc } from './schema';

const MAX_NON_TX_TRY_INCREMENT_ATTEMPTS = 5;

const PositiveTtlMsSchema = z.number().int().positive();

const COUNT_LIMIT_PROJECTION = {
  _id: 1,
  type: 1,
  key: 1,
  count: 1,
  createTime: 1
} as const;

const COUNT_LIMIT_PROJECTION_WITH_NOW = {
  ...COUNT_LIMIT_PROJECTION,
  __dbNow: '$$NOW'
} as const;

const extractDbNow = (doc: unknown): Date => {
  if (
    doc !== null &&
    doc !== undefined &&
    typeof doc === 'object' &&
    '__dbNow' in doc &&
    doc.__dbNow instanceof Date
  ) {
    return doc.__dbNow;
  }
  throw new Error('MongoDB projection did not return server $$NOW');
};

/**
 * 使用聚合表达式 `$type` 严格校验标量字段自身类型，防止 MongoDB 查询级 `$type` 穿透数组元素
 * （如 `count: [1]`、`createTime: [Date]`）导致损坏记录被原子重置或递增改写。
 */
const VALID_SCALAR_COUNT_LIMIT_EXPR = [
  { $eq: [{ $type: '$type' }, 'string'] },
  { $eq: [{ $type: '$key' }, 'string'] },
  { $eq: [{ $type: '$createTime' }, 'date'] },
  { $in: [{ $type: '$count' }, ['double', 'int', 'long']] },
  { $gte: ['$count', -Number.MAX_VALUE] },
  { $lte: ['$count', Number.MAX_VALUE] }
] as const;

type ParsedTryIncrementInput = z.output<typeof TryIncrementCountLimitWriteSchema>;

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

/** 区分业务复合唯一键 `type_1_key_1` 竞争与主键 `_id_` 冲突，避免将重复 `_id` 误判为并发计数竞争。 */
const isTypeKeyDuplicateConflict = (error: unknown): boolean => {
  if (!isDbUniqueConflictError(error)) {
    return false;
  }
  const hasType = hasKeyPatternField({ error, field: 'type' });
  const hasKey = hasKeyPatternField({ error, field: 'key' });
  if (hasType === undefined || hasKey === undefined) {
    return hasType !== false && hasKey !== false;
  }
  return hasType && hasKey;
};

/** CountLimit 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoCountLimitRepository
  extends MongoRepositoryBase<CountLimitMongoDoc, typeof CountLimitDomainReadSchema>
  implements CountLimitRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: countLimitMongoCollection,
      readSchema: CountLimitDomainReadSchema,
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

  async findById({ id, tx }: { id: string; tx?: DbSession }): Promise<CountLimitDomainDTO | null> {
    if (!isValidEntityId(id)) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: this.oid(id) }, COUNT_LIMIT_PROJECTION, this.txOpts(tx))
      .lean();

    return this.parseNullable(doc);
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
    if (type.length === 0 || key.length === 0) {
      return null;
    }

    const validTtlMs = ttlMs !== undefined ? PositiveTtlMsSchema.parse(ttlMs) : undefined;
    const projection =
      validTtlMs !== undefined ? COUNT_LIMIT_PROJECTION_WITH_NOW : COUNT_LIMIT_PROJECTION;

    const doc = await this.model.findOne({ type, key }, projection, this.txOpts(tx)).lean();

    const parsed = this.parseNullable(doc);
    if (
      parsed !== null &&
      validTtlMs !== undefined &&
      parsed.createTime.getTime() <= extractDbNow(doc).getTime() - validTtlMs
    ) {
      return null;
    }
    return parsed;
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
    if (key.length === 0) {
      return [];
    }

    const validTtlMs = ttlMs !== undefined ? PositiveTtlMsSchema.parse(ttlMs) : undefined;
    const docs = await this.model
      .find(
        {
          key,
          ...(validTtlMs !== undefined
            ? {
                $expr: {
                  $and: [
                    { $eq: [{ $type: '$createTime' }, 'date'] },
                    { $gt: ['$createTime', { $subtract: ['$$NOW', validTtlMs] }] }
                  ]
                }
              }
            : {})
        },
        COUNT_LIMIT_PROJECTION,
        {
          ...this.txOpts(tx),
          sort: { type: 1, _id: 1 }
        }
      )
      .lean();

    return this.parseList(docs);
  }

  private async tryResetExpired({
    parsed,
    txOpts
  }: {
    parsed: ParsedTryIncrementInput;
    txOpts: { session?: ClientSession };
  }): Promise<CountLimitDomainDTO | null> {
    // 统一按数据库服务端 $$NOW 判定窗口过期与重写新窗口起点，消除多实例宿主机时钟偏差；
    // 使用 $subtract 而非 $dateSubtract 兼容 MongoDB 4.4+。
    const doc = await this.model
      .findOneAndUpdate(
        {
          type: parsed.type,
          key: parsed.key,
          // 仅重置符合标量类型契约的合法记录；数组形态、字符串日期、非有限计数等坏数据交由后续 parseRow 报错并保留现场。
          $expr: {
            $and: [
              ...VALID_SCALAR_COUNT_LIMIT_EXPR,
              { $lte: ['$createTime', { $subtract: ['$$NOW', parsed.ttlMs] }] }
            ]
          }
        },
        [
          {
            $set: {
              count: parsed.delta,
              createTime: '$$NOW'
            }
          }
        ],
        {
          ...txOpts,
          projection: COUNT_LIMIT_PROJECTION,
          returnDocument: 'after'
        }
      )
      .lean();

    return this.parseNullable(doc);
  }

  private async tryIncrementActive({
    parsed,
    txOpts
  }: {
    parsed: ParsedTryIncrementInput;
    txOpts: { session?: ClientSession };
  }): Promise<CountLimitDomainDTO | null> {
    const doc = await this.model
      .findOneAndUpdate(
        {
          type: parsed.type,
          key: parsed.key,
          $expr: {
            $and: [
              ...VALID_SCALAR_COUNT_LIMIT_EXPR,
              { $gt: ['$createTime', { $subtract: ['$$NOW', parsed.ttlMs] }] },
              { $lt: ['$count', parsed.maxCount] }
            ]
          }
        },
        {
          $inc: { count: parsed.delta }
        },
        {
          ...txOpts,
          projection: COUNT_LIMIT_PROJECTION,
          returnDocument: 'after'
        }
      )
      .lean();

    return this.parseNullable(doc);
  }

  private async findExistingRaw({
    type,
    key,
    withNow = false,
    txOpts
  }: {
    type: string;
    key: string;
    withNow?: boolean;
    txOpts: { session?: ClientSession };
  }) {
    return this.model
      .findOne(
        { type, key },
        withNow ? COUNT_LIMIT_PROJECTION_WITH_NOW : COUNT_LIMIT_PROJECTION,
        txOpts
      )
      .lean();
  }

  private async createLimitDoc({
    id,
    parsed,
    txOpts
  }: {
    id: string;
    parsed: ParsedTryIncrementInput;
    txOpts: { session?: ClientSession };
  }): Promise<CountLimitDomainDTO> {
    // 聚合更新管道 upsert 直接以数据库服务端 $$NOW 写入 createTime；
    // 外部字符串字段均用 $literal 包裹防止 `$` 前缀注入。
    const created = await this.model
      .findOneAndUpdate(
        {
          _id: this.oid(id),
          type: parsed.type,
          key: parsed.key,
          // 防止显式传入与既有记录相同的 _id 时误覆盖既有文档
          createTime: { $exists: false }
        },
        [
          {
            $set: {
              type: { $literal: parsed.type },
              key: { $literal: parsed.key },
              count: parsed.delta,
              createTime: '$$NOW'
            }
          }
        ],
        {
          ...txOpts,
          projection: COUNT_LIMIT_PROJECTION,
          upsert: true,
          returnDocument: 'after',
          setDefaultsOnInsert: false
        }
      )
      .lean();

    return this.parseRow(created);
  }

  private async tryIncrementInTransaction({
    id,
    parsed,
    txOpts
  }: {
    id: string;
    parsed: ParsedTryIncrementInput;
    txOpts: { session?: ClientSession };
  }): Promise<CountLimitDomainDTO | null> {
    // 活跃事务内不能直接试探写入触发 E11000 中毒整个服务端事务：
    // 先尝试原子重置过期记录，再尝试原子递增未超限活跃记录，随后查一次确认是否存在已满/损坏行，最后才插入。
    const reset = await this.tryResetExpired({ parsed, txOpts });
    if (reset !== null) {
      return reset;
    }

    const incremented = await this.tryIncrementActive({ parsed, txOpts });
    if (incremented !== null) {
      return incremented;
    }

    const existing = await this.findExistingRaw({
      type: parsed.type,
      key: parsed.key,
      txOpts
    });
    if (existing !== null) {
      this.parseRow(existing);
      return null;
    }

    try {
      return await this.createLimitDoc({ id, parsed, txOpts });
    } catch (error) {
      if (isTypeKeyDuplicateConflict(error)) {
        // 同 (type, key) 在事务快照后被并发插入导致事务中止，转为可重试冲突由 runInTransaction 重开会话。
        throw new DbTransactionConflictError(
          error,
          'CountLimit concurrent insert conflict inside transaction'
        );
      }
      if (isDbUniqueConflictError(error)) {
        throw new DbUniqueConflictError({ table: this.tableName, cause: error });
      }
      throw error;
    }
  }

  private async tryIncrementNonTransactional({
    id,
    parsed,
    txOpts
  }: {
    id: string;
    parsed: ParsedTryIncrementInput;
    txOpts: { session?: ClientSession };
  }): Promise<CountLimitDomainDTO | null> {
    for (let attempt = 0; attempt < MAX_NON_TX_TRY_INCREMENT_ATTEMPTS; attempt += 1) {
      const reset = await this.tryResetExpired({ parsed, txOpts });
      if (reset !== null) {
        return reset;
      }

      const incremented = await this.tryIncrementActive({ parsed, txOpts });
      if (incremented !== null) {
        return incremented;
      }

      const existing = await this.findExistingRaw({
        type: parsed.type,
        key: parsed.key,
        withNow: true,
        txOpts
      });
      if (existing !== null) {
        const parsedExisting = this.parseRow(existing);
        if (
          parsedExisting.createTime.getTime() > extractDbNow(existing).getTime() - parsed.ttlMs &&
          parsedExisting.count >= parsed.maxCount
        ) {
          return null;
        }
        // 并发请求在 Step 2 与 Step 3 之间刚插入新行且仍未超限，或存在刚满足过期条件的边界行，进入下一轮原子尝试。
        continue;
      }

      try {
        return await this.createLimitDoc({ id, parsed, txOpts });
      } catch (error) {
        if (isTypeKeyDuplicateConflict(error)) {
          // 空槽并发插入竞争时重试：胜者已建行，其余请求下轮命中 tryIncrementActive 配额递增或超限返回 null。
          continue;
        }
        if (isDbUniqueConflictError(error)) {
          throw new DbUniqueConflictError({ table: this.tableName, cause: error });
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
    const parsed = TryIncrementCountLimitWriteSchema.parse(data);
    if (parsed.maxCount <= 0) {
      return null;
    }

    const id = parsed._id ?? createEntityId();
    const txOpts = this.txOpts(tx);
    // 只有已开启活跃事务的会话才会因 E11000 中止服务端事务；普通 ClientSession 走可重试路径并透传 session。
    const inActiveTransaction = txOpts.session?.inTransaction() === true;

    if (inActiveTransaction) {
      return this.tryIncrementInTransaction({ id, parsed, txOpts });
    }

    return this.tryIncrementNonTransactional({ id, parsed, txOpts });
  }

  async deleteByKey({ key, tx }: { key: string; tx?: DbSession }): Promise<number> {
    if (key.length === 0) {
      return 0;
    }

    const res = await this.model.deleteMany({ key }, this.txOpts(tx));
    return res.deletedCount ?? 0;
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
    if (!Number.isInteger(limit) || limit <= 0) {
      return 0;
    }

    const cutoff =
      before !== undefined
        ? RequiredPersistedDateSchema.parse(before)
        : new Date(
            (await this.getServerTime()).getTime() -
              (ttlMs !== undefined ? PositiveTtlMsSchema.parse(ttlMs) : COUNT_LIMIT_TTL_MS)
          );
    const txOpts = this.txOpts(tx);
    // 沿 createTime_1 索引有序投影 _id，避免全表扫描与内存 SORT。
    const expiredDocs = await this.model
      .find(
        { createTime: { $lte: cutoff } },
        { _id: 1 },
        {
          ...txOpts,
          sort: { createTime: 1 },
          limit
        }
      )
      .lean();

    if (expiredDocs.length === 0) {
      return 0;
    }

    // 二次附带 createTime <= cutoff 守卫，防止在读批与删除间隙被内联过期重置续期的记录遭误删。
    const res = await this.model.deleteMany(
      {
        _id: { $in: expiredDocs.map((doc) => doc._id) },
        createTime: { $lte: cutoff }
      },
      txOpts
    );

    return res.deletedCount ?? 0;
  }
}
