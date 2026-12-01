import type { ClientSession } from 'mongoose';
import z from 'zod';
import { createEntityId, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { DbUniqueConflictError, isDbUniqueConflictError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateS3DownloadAliasWriteSchema,
  DEFAULT_S3_DOWNLOAD_ALIAS_DELETE_BATCH_LIMIT,
  S3DownloadAliasDomainReadSchema,
  TouchS3DownloadAliasLeaseSchema,
  type CreateS3DownloadAliasWriteInput,
  type S3DownloadAliasDomainDTO,
  type S3DownloadAliasLookupBatchResult,
  type S3DownloadAliasRepository,
  type TouchS3DownloadAliasLeaseInput
} from '../repo.type';
import { s3DownloadAliasMongoCollection, type S3DownloadAliasMongoDoc } from './schema';

type PreparedCreateItem = {
  id: string;
  aliasId: string;
  aliasKey: string;
  bucketName: string;
  objectKey: string;
  filename?: string;
  responseContentType?: string;
  createTime?: Date;
  updateTime?: Date;
  lastIssuedAt: Date;
  purgeAt: Date;
  disabledAt?: Date;
};

const S3_DOWNLOAD_ALIAS_PROJECTION = {
  _id: 1,
  aliasId: 1,
  aliasKey: 1,
  bucketName: 1,
  objectKey: 1,
  filename: 1,
  responseContentType: 1,
  createTime: 1,
  updateTime: 1,
  lastIssuedAt: 1,
  purgeAt: 1,
  disabledAt: 1
} as const;

const S3_DOWNLOAD_ALIAS_PROJECTION_WITH_NOW = {
  ...S3_DOWNLOAD_ALIAS_PROJECTION,
  __dbNow: '$$NOW'
} as const;

// 统一基于数据库服务端 $$NOW 判定活跃/过期，并显式约束 purgeAt 为 BSON Date，避免宿主机时钟偏差与跨类型比较。
const ACTIVE_PURGE_AT_EXPR = {
  $expr: {
    $and: [{ $eq: [{ $type: '$purgeAt' }, 'date'] }, { $gt: ['$purgeAt', '$$NOW'] }]
  }
} as const;

const EXPIRED_PURGE_AT_EXPR = {
  $expr: {
    $and: [{ $eq: [{ $type: '$purgeAt' }, 'date'] }, { $lte: ['$purgeAt', '$$NOW'] }]
  }
} as const;

const buildOnlyActiveFilter = (onlyActive?: boolean) => (onlyActive ? ACTIVE_PURGE_AT_EXPR : {});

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

const toPlainDoc = (doc: unknown): unknown => {
  if (
    doc !== null &&
    doc !== undefined &&
    typeof doc === 'object' &&
    'toObject' in doc &&
    typeof doc.toObject === 'function'
  ) {
    return doc.toObject();
  }
  return doc;
};

const getWriteErrorCode = (entry: unknown): unknown => {
  if (entry === null || entry === undefined || typeof entry !== 'object') {
    return undefined;
  }
  if ('code' in entry && entry.code !== undefined) {
    return entry.code;
  }
  if (
    'err' in entry &&
    entry.err !== null &&
    entry.err !== undefined &&
    typeof entry.err === 'object' &&
    'code' in entry.err
  ) {
    return entry.err.code;
  }
  return undefined;
};

const isPureUniqueConflictError = (error: unknown): boolean => {
  if (!isDbUniqueConflictError(error)) {
    return false;
  }
  if (
    error !== null &&
    error !== undefined &&
    typeof error === 'object' &&
    'writeErrors' in error &&
    Array.isArray(error.writeErrors) &&
    error.writeErrors.length > 0
  ) {
    return error.writeErrors.every((entry) => getWriteErrorCode(entry) === 11000);
  }
  return true;
};

const extractInsertedDocs = (error: unknown): unknown[] => {
  if (
    error !== null &&
    error !== undefined &&
    typeof error === 'object' &&
    'insertedDocs' in error &&
    Array.isArray(error.insertedDocs)
  ) {
    return error.insertedDocs;
  }
  return [];
};

const getDocIdString = (doc: unknown): string | undefined => {
  if (doc !== null && doc !== undefined && typeof doc === 'object' && '_id' in doc) {
    return doc._id !== null && doc._id !== undefined ? String(doc._id) : undefined;
  }
  return undefined;
};

const buildInsertDoc = ({
  entry,
  oid,
  defaultNow
}: {
  entry: PreparedCreateItem;
  oid: (id: string) => unknown;
  defaultNow?: Date;
}) => {
  const createTime = entry.createTime ?? defaultNow;
  const updateTime = entry.updateTime ?? defaultNow;
  if (createTime === undefined || updateTime === undefined) {
    throw new Error(
      'Default server timestamp is required when createTime or updateTime is omitted'
    );
  }

  return {
    _id: oid(entry.id),
    aliasId: entry.aliasId,
    aliasKey: entry.aliasKey,
    bucketName: entry.bucketName,
    objectKey: entry.objectKey,
    ...(entry.filename !== undefined ? { filename: entry.filename } : {}),
    ...(entry.responseContentType !== undefined
      ? { responseContentType: entry.responseContentType }
      : {}),
    createTime,
    updateTime,
    lastIssuedAt: entry.lastIssuedAt,
    purgeAt: entry.purgeAt,
    ...(entry.disabledAt !== undefined ? { disabledAt: entry.disabledAt } : {})
  };
};

/** S3DownloadAlias 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoS3DownloadAliasRepository
  extends MongoRepositoryBase<S3DownloadAliasMongoDoc, typeof S3DownloadAliasDomainReadSchema>
  implements S3DownloadAliasRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: s3DownloadAliasMongoCollection,
      readSchema: S3DownloadAliasDomainReadSchema,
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

  async findById({
    id,
    tx
  }: {
    id: string;
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO | null> {
    if (!isValidEntityId(id)) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: this.oid(id) }, S3_DOWNLOAD_ALIAS_PROJECTION, this.txOpts(tx))
      .lean();
    return this.parseNullable(doc);
  }

  async findByAliasId({
    aliasId,
    onlyActive,
    tx
  }: {
    aliasId: string;
    onlyActive?: boolean;
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO | null> {
    // 按唯一键读取后先做 ReadSchema 校验再按同次查询投影的 $$NOW 判活，确保日期损坏行不会因条件过滤被误判为不存在。
    const projection = onlyActive
      ? S3_DOWNLOAD_ALIAS_PROJECTION_WITH_NOW
      : S3_DOWNLOAD_ALIAS_PROJECTION;
    const doc = await this.model.findOne({ aliasId }, projection, this.txOpts(tx)).lean();
    const parsed = this.parseNullable(doc);
    if (parsed !== null && onlyActive && parsed.purgeAt <= extractDbNow(doc)) {
      return null;
    }
    return parsed;
  }

  async findByAliasKey({
    aliasKey,
    onlyActive,
    tx
  }: {
    aliasKey: string;
    onlyActive?: boolean;
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO | null> {
    const projection = onlyActive
      ? S3_DOWNLOAD_ALIAS_PROJECTION_WITH_NOW
      : S3_DOWNLOAD_ALIAS_PROJECTION;
    const doc = await this.model.findOne({ aliasKey }, projection, this.txOpts(tx)).lean();
    const parsed = this.parseNullable(doc);
    if (parsed !== null && onlyActive && parsed.purgeAt <= extractDbNow(doc)) {
      return null;
    }
    return parsed;
  }

  async findByAliasKeys({
    aliasKeys,
    onlyActive,
    tx
  }: {
    aliasKeys: string[];
    onlyActive?: boolean;
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO[]> {
    const uniqueKeys = Array.from(new Set(aliasKeys));
    if (uniqueKeys.length === 0) {
      return [];
    }

    const docs = await this.model
      .find(
        { aliasKey: { $in: uniqueKeys }, ...buildOnlyActiveFilter(onlyActive) },
        S3_DOWNLOAD_ALIAS_PROJECTION,
        this.txOpts(tx)
      )
      .lean();
    return this.parseList(docs);
  }

  async findByAliasKeysWithServerTime({
    aliasKeys,
    onlyActive,
    tx
  }: {
    aliasKeys: string[];
    onlyActive?: boolean;
    tx?: DbSession;
  }): Promise<S3DownloadAliasLookupBatchResult> {
    const uniqueKeys = Array.from(new Set(aliasKeys));
    if (uniqueKeys.length === 0) {
      return {
        items: [],
        serverTime: await this.getServerTime()
      };
    }

    // 通过 $facet 在单次 aggregate 往返内同时获取匹配记录与服务端权威时钟 $$NOW（0 命中也输出单行）。
    const [result] = await this.model.aggregate<{ docs?: unknown[]; serverTime?: unknown }>(
      [
        {
          $match: {
            aliasKey: { $in: uniqueKeys },
            ...buildOnlyActiveFilter(onlyActive)
          }
        },
        {
          $facet: {
            docs: [{ $project: S3_DOWNLOAD_ALIAS_PROJECTION }]
          }
        },
        {
          $project: {
            docs: 1,
            serverTime: '$$NOW'
          }
        }
      ],
      this.txOpts(tx)
    );

    if (!(result?.serverTime instanceof Date)) {
      throw new Error('MongoDB aggregation did not return server $$NOW');
    }

    return {
      items: this.parseList(Array.isArray(result.docs) ? result.docs : []),
      serverTime: result.serverTime
    };
  }

  async findByObject({
    bucketName,
    objectKey,
    onlyActive,
    tx
  }: {
    bucketName: string;
    objectKey: string;
    onlyActive?: boolean;
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO[]> {
    const docs = await this.model
      .find(
        { bucketName, objectKey, ...buildOnlyActiveFilter(onlyActive) },
        S3_DOWNLOAD_ALIAS_PROJECTION,
        this.txOpts(tx)
      )
      .lean();
    return this.parseList(docs);
  }

  private async preemptExpiredRow({
    entry,
    txOpts
  }: {
    entry: PreparedCreateItem;
    txOpts: { session?: ClientSession };
  }): Promise<unknown | null> {
    // 聚合更新管道内所有外部字符串字段均以 $literal 包裹，防止 `$` 前缀被解释为字段路径；
    // 未显式指定的 createTime/updateTime 统一回退到数据库服务端 $$NOW。
    const setStage: Record<string, unknown> = {
      aliasId: { $literal: entry.aliasId },
      bucketName: { $literal: entry.bucketName },
      objectKey: { $literal: entry.objectKey },
      createTime: entry.createTime ?? '$$NOW',
      updateTime: entry.updateTime ?? '$$NOW',
      lastIssuedAt: entry.lastIssuedAt,
      purgeAt: entry.purgeAt
    };
    const unsetFields: string[] = [];

    if (entry.filename !== undefined) {
      setStage.filename = { $literal: entry.filename };
    } else {
      unsetFields.push('filename');
    }

    if (entry.responseContentType !== undefined) {
      setStage.responseContentType = { $literal: entry.responseContentType };
    } else {
      unsetFields.push('responseContentType');
    }

    if (entry.disabledAt !== undefined) {
      setStage.disabledAt = entry.disabledAt;
    } else {
      unsetFields.push('disabledAt');
    }

    const updatePipeline: Record<string, unknown>[] = [{ $set: setStage }];
    if (unsetFields.length > 0) {
      updatePipeline.push({ $unset: unsetFields });
    }

    // 抢占过期别名时不覆写不可变 _id，并显式 $unset 省略的可选字段防止旧元数据与 revoked 状态泄漏。
    try {
      return await this.model
        .findOneAndUpdate(
          {
            aliasKey: entry.aliasKey,
            ...EXPIRED_PURGE_AT_EXPR
          },
          updatePipeline,
          {
            ...txOpts,
            projection: S3_DOWNLOAD_ALIAS_PROJECTION,
            returnDocument: 'after'
          }
        )
        .lean();
    } catch (error) {
      if (isDbUniqueConflictError(error)) {
        throw new DbUniqueConflictError({ table: this.tableName, cause: error });
      }
      throw error;
    }
  }

  private prepareCreateItems(
    items: readonly CreateS3DownloadAliasWriteInput[]
  ): PreparedCreateItem[] {
    const prepared = items.map((item) => {
      const parsed = CreateS3DownloadAliasWriteSchema.parse(item);
      return {
        id: createEntityId(),
        aliasId: parsed.aliasId,
        aliasKey: parsed.aliasKey,
        bucketName: parsed.bucketName,
        objectKey: parsed.objectKey,
        ...(parsed.filename !== undefined ? { filename: parsed.filename } : {}),
        ...(parsed.responseContentType !== undefined
          ? { responseContentType: parsed.responseContentType }
          : {}),
        ...(parsed.createTime !== undefined ? { createTime: parsed.createTime } : {}),
        ...(parsed.updateTime !== undefined ? { updateTime: parsed.updateTime } : {}),
        lastIssuedAt: parsed.lastIssuedAt,
        purgeAt: parsed.purgeAt,
        ...(parsed.disabledAt !== undefined ? { disabledAt: parsed.disabledAt } : {})
      };
    });

    if (prepared.length > 1) {
      const seenAliasIds = new Set<string>();
      const seenAliasKeys = new Set<string>();
      for (const entry of prepared) {
        if (seenAliasIds.has(entry.aliasId) || seenAliasKeys.has(entry.aliasKey)) {
          throw new DbUniqueConflictError({ table: this.tableName });
        }
        seenAliasIds.add(entry.aliasId);
        seenAliasKeys.add(entry.aliasKey);
      }
    }

    return prepared;
  }

  async create({
    data,
    preemptExpired,
    tx
  }: {
    data: CreateS3DownloadAliasWriteInput;
    preemptExpired?: boolean;
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO> {
    const [created] = await this.createMany({
      items: [data],
      preemptExpired,
      tx
    });
    return created!;
  }

  async createMany({
    items,
    preemptExpired = false,
    tx
  }: {
    items: CreateS3DownloadAliasWriteInput[];
    preemptExpired?: boolean;
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO[]> {
    if (items.length === 0) {
      return [];
    }

    const prepared = this.prepareCreateItems(items);
    const txOpts = this.txOpts(tx);
    // 只有已开启活跃事务的会话才会受 E11000 中止事务影响；普通 ClientSession 走 unordered insertMany + 过期抢占并透传 session。
    const inActiveTransaction = txOpts.session?.inTransaction() === true;

    const resolveInsertDefaultNow = async (
      entries: readonly PreparedCreateItem[]
    ): Promise<Date | undefined> =>
      entries.some((entry) => entry.createTime === undefined || entry.updateTime === undefined)
        ? this.getServerTime()
        : undefined;

    // 1. 活跃事务内禁止先 insert 再捕获 E11000（MongoDB 事务遇唯一索引冲突会直接中止当前会话）：
    //    启用过期抢占时先原子尝试更新已知过期 aliasKey，再批量插入剩余未抢占记录。
    if (inActiveTransaction) {
      const resultsByIndex = new Array<unknown>(prepared.length);
      const pendingInsertIndices: number[] = [];

      if (preemptExpired) {
        for (let i = 0; i < prepared.length; i += 1) {
          const preempted = await this.preemptExpiredRow({
            entry: prepared[i]!,
            txOpts
          });
          if (preempted !== null) {
            resultsByIndex[i] = preempted;
          } else {
            pendingInsertIndices.push(i);
          }
        }
      } else {
        for (let i = 0; i < prepared.length; i += 1) {
          pendingInsertIndices.push(i);
        }
      }

      if (pendingInsertIndices.length > 0) {
        const pendingEntries = pendingInsertIndices.map((index) => prepared[index]!);
        const defaultNow = await resolveInsertDefaultNow(pendingEntries);
        const docsToInsert = pendingEntries.map((entry) =>
          buildInsertDoc({ entry, oid: (id) => this.oid(id), defaultNow })
        );
        try {
          const inserted = await this.model.insertMany(docsToInsert, {
            ...txOpts,
            ordered: true
          });
          for (let j = 0; j < pendingInsertIndices.length; j += 1) {
            resultsByIndex[pendingInsertIndices[j]!] = toPlainDoc(inserted[j]);
          }
        } catch (error) {
          if (isPureUniqueConflictError(error)) {
            throw new DbUniqueConflictError({ table: this.tableName, cause: error });
          }
          throw error;
        }
      }

      return resultsByIndex.map((doc) => this.parseRow(doc));
    }

    // 2. 非事务路径保持单次 unordered insertMany 热路径，遇到唯一索引冲突时先完成整批剩余过期项抢占后再汇总抛出冲突。
    const defaultNow = await resolveInsertDefaultNow(prepared);
    const docsToInsert = prepared.map((entry) =>
      buildInsertDoc({ entry, oid: (id) => this.oid(id), defaultNow })
    );
    try {
      const inserted = await this.model.insertMany(docsToInsert, {
        ...txOpts,
        ordered: false
      });
      return inserted.map((doc) => this.parseRow(toPlainDoc(doc)));
    } catch (error) {
      if (!isPureUniqueConflictError(error)) {
        throw error;
      }
      if (!preemptExpired) {
        throw new DbUniqueConflictError({ table: this.tableName, cause: error });
      }

      const insertedById = new Map<string, unknown>();
      for (const insertedDoc of extractInsertedDocs(error)) {
        const plain = toPlainDoc(insertedDoc);
        const docId = getDocIdString(plain);
        if (docId !== undefined) {
          insertedById.set(docId, plain);
        }
      }

      const resultsByIndex = new Array<unknown>(prepared.length);
      let firstConflictError: DbUniqueConflictError | undefined;
      for (let i = 0; i < prepared.length; i += 1) {
        const entry = prepared[i]!;
        const alreadyInserted = insertedById.get(entry.id);
        if (alreadyInserted !== undefined) {
          resultsByIndex[i] = alreadyInserted;
          continue;
        }

        try {
          const preempted = await this.preemptExpiredRow({
            entry,
            txOpts
          });
          if (preempted === null) {
            firstConflictError ??= new DbUniqueConflictError({
              table: this.tableName,
              cause: error
            });
          } else {
            resultsByIndex[i] = preempted;
          }
        } catch (preemptError) {
          if (preemptError instanceof DbUniqueConflictError) {
            firstConflictError ??= preemptError;
            continue;
          }
          // 仅延后领域唯一键冲突以便完成剩余过期行抢占；连接中断/超时等非冲突系统异常立即原样抛出，避免被前序冲突掩盖。
          throw preemptError;
        }
      }

      if (firstConflictError !== undefined) {
        throw firstConflictError;
      }

      return resultsByIndex.map((doc) => this.parseRow(doc));
    }
  }

  async touchLeases({
    items,
    tx
  }: {
    items: TouchS3DownloadAliasLeaseInput[];
    tx?: DbSession;
  }): Promise<void> {
    if (items.length === 0) {
      return;
    }

    const parsedItems = items.map((item) => TouchS3DownloadAliasLeaseSchema.parse(item));
    await this.model.bulkWrite(
      parsedItems.map((item) => ({
        updateOne: {
          filter: { aliasId: item.aliasId },
          update:
            item.lastIssuedAt !== undefined
              ? {
                  $set: {
                    updateTime: item.lastIssuedAt,
                    lastIssuedAt: item.lastIssuedAt
                  },
                  $max: {
                    purgeAt: item.purgeAt
                  }
                }
              : [
                  {
                    $set: {
                      updateTime: '$$NOW',
                      lastIssuedAt: '$$NOW',
                      purgeAt: {
                        $cond: {
                          if: {
                            $and: [
                              { $eq: [{ $type: '$purgeAt' }, 'date'] },
                              { $gt: ['$purgeAt', item.purgeAt] }
                            ]
                          },
                          then: '$purgeAt',
                          else: item.purgeAt
                        }
                      }
                    }
                  }
                ]
        }
      })),
      {
        ...this.txOpts(tx),
        ordered: false
      }
    );
  }

  async disableByAliasId({
    aliasId,
    disabledAt,
    tx
  }: {
    aliasId: string;
    disabledAt?: Date;
    tx?: DbSession;
  }): Promise<boolean> {
    const update =
      disabledAt !== undefined
        ? {
            $set: {
              disabledAt: z.date().parse(disabledAt),
              updateTime: z.date().parse(disabledAt)
            }
          }
        : [
            {
              $set: {
                disabledAt: '$$NOW',
                updateTime: '$$NOW'
              }
            }
          ];
    const res = await this.model.updateOne({ aliasId }, update, this.txOpts(tx));
    return (res.matchedCount ?? 0) > 0;
  }

  async deleteByObject({
    bucketName,
    objectKey,
    tx
  }: {
    bucketName: string;
    objectKey: string;
    tx?: DbSession;
  }): Promise<number> {
    const res = await this.model.deleteMany(
      {
        bucketName,
        objectKey
      },
      this.txOpts(tx)
    );
    return res.deletedCount ?? 0;
  }

  async deleteByObjects({
    bucketName,
    objectKeys,
    tx
  }: {
    bucketName: string;
    objectKeys: string[];
    tx?: DbSession;
  }): Promise<number> {
    const uniqueObjectKeys = Array.from(new Set(objectKeys));
    if (uniqueObjectKeys.length === 0) {
      return 0;
    }

    const res = await this.model.deleteMany(
      {
        bucketName,
        objectKey: { $in: uniqueObjectKeys }
      },
      this.txOpts(tx)
    );
    return res.deletedCount ?? 0;
  }

  async deleteExpiredBefore({
    before,
    limit = DEFAULT_S3_DOWNLOAD_ALIAS_DELETE_BATCH_LIMIT,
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
    // 沿 purgeAt_1 索引最旧优先分批投影 _id，避免全表扫描与大事务锁表。
    const expiredDocs = await this.model
      .find(
        { purgeAt: { $lte: cutoff } },
        { _id: 1 },
        {
          ...txOpts,
          sort: { purgeAt: 1 },
          limit
        }
      )
      .lean();
    if (expiredDocs.length === 0) {
      return 0;
    }

    // 二次附带 purgeAt <= cutoff 守卫，防止选批后被并发续租或抢占的活跃记录遭误删。
    const res = await this.model.deleteMany(
      {
        _id: { $in: expiredDocs.map((doc) => doc._id) },
        purgeAt: { $lte: cutoff }
      },
      txOpts
    );
    return res.deletedCount ?? 0;
  }
}
