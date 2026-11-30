import type { ClientSession } from 'mongoose';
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
  createTime: Date;
  updateTime: Date;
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

const buildMinPurgeAtFilter = (minPurgeAt?: Date) =>
  minPurgeAt !== undefined ? { purgeAt: { $gt: minPurgeAt } } : {};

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

const buildInsertDoc = (entry: PreparedCreateItem, oid: (id: string) => unknown) => ({
  _id: oid(entry.id),
  aliasId: entry.aliasId,
  aliasKey: entry.aliasKey,
  bucketName: entry.bucketName,
  objectKey: entry.objectKey,
  ...(entry.filename !== undefined ? { filename: entry.filename } : {}),
  ...(entry.responseContentType !== undefined
    ? { responseContentType: entry.responseContentType }
    : {}),
  createTime: entry.createTime,
  updateTime: entry.updateTime,
  lastIssuedAt: entry.lastIssuedAt,
  purgeAt: entry.purgeAt,
  ...(entry.disabledAt !== undefined ? { disabledAt: entry.disabledAt } : {})
});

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
    minPurgeAt,
    tx
  }: {
    aliasId: string;
    minPurgeAt?: Date;
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO | null> {
    // 按唯一键读取后先做 ReadSchema 校验再判 minPurgeAt，确保日期损坏行不会因条件过滤被误判为不存在。
    const doc = await this.model
      .findOne({ aliasId }, S3_DOWNLOAD_ALIAS_PROJECTION, this.txOpts(tx))
      .lean();
    const parsed = this.parseNullable(doc);
    if (parsed !== null && minPurgeAt !== undefined && parsed.purgeAt <= minPurgeAt) {
      return null;
    }
    return parsed;
  }

  async findByAliasKey({
    aliasKey,
    minPurgeAt,
    tx
  }: {
    aliasKey: string;
    minPurgeAt?: Date;
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO | null> {
    const doc = await this.model
      .findOne({ aliasKey }, S3_DOWNLOAD_ALIAS_PROJECTION, this.txOpts(tx))
      .lean();
    const parsed = this.parseNullable(doc);
    if (parsed !== null && minPurgeAt !== undefined && parsed.purgeAt <= minPurgeAt) {
      return null;
    }
    return parsed;
  }

  async findByAliasKeys({
    aliasKeys,
    minPurgeAt,
    tx
  }: {
    aliasKeys: string[];
    minPurgeAt?: Date;
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO[]> {
    const uniqueKeys = Array.from(new Set(aliasKeys));
    if (uniqueKeys.length === 0) {
      return [];
    }

    const docs = await this.model
      .find(
        { aliasKey: { $in: uniqueKeys }, ...buildMinPurgeAtFilter(minPurgeAt) },
        S3_DOWNLOAD_ALIAS_PROJECTION,
        this.txOpts(tx)
      )
      .lean();
    return this.parseList(docs);
  }

  async findByObject({
    bucketName,
    objectKey,
    minPurgeAt,
    tx
  }: {
    bucketName: string;
    objectKey: string;
    minPurgeAt?: Date;
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO[]> {
    const docs = await this.model
      .find(
        { bucketName, objectKey, ...buildMinPurgeAtFilter(minPurgeAt) },
        S3_DOWNLOAD_ALIAS_PROJECTION,
        this.txOpts(tx)
      )
      .lean();
    return this.parseList(docs);
  }

  private async preemptExpiredRow({
    entry,
    preemptExpiredBefore,
    txOpts
  }: {
    entry: PreparedCreateItem;
    preemptExpiredBefore: Date;
    txOpts: { session?: ClientSession };
  }): Promise<unknown | null> {
    const setFields: Record<string, unknown> = {
      aliasId: entry.aliasId,
      bucketName: entry.bucketName,
      objectKey: entry.objectKey,
      createTime: entry.createTime,
      updateTime: entry.updateTime,
      lastIssuedAt: entry.lastIssuedAt,
      purgeAt: entry.purgeAt
    };
    const unsetFields: Record<string, 1> = {};

    if (entry.filename !== undefined) {
      setFields.filename = entry.filename;
    } else {
      unsetFields.filename = 1;
    }

    if (entry.responseContentType !== undefined) {
      setFields.responseContentType = entry.responseContentType;
    } else {
      unsetFields.responseContentType = 1;
    }

    if (entry.disabledAt !== undefined) {
      setFields.disabledAt = entry.disabledAt;
    } else {
      unsetFields.disabledAt = 1;
    }

    // 抢占过期别名时不覆写不可变 _id，并显式 $unset 省略的可选字段防止旧元数据与 revoked 状态泄漏。
    try {
      return await this.model
        .findOneAndUpdate(
          {
            aliasKey: entry.aliasKey,
            purgeAt: { $lte: preemptExpiredBefore }
          },
          {
            $set: setFields,
            ...(Object.keys(unsetFields).length > 0 ? { $unset: unsetFields } : {})
          },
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
    const now = new Date();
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
        createTime: parsed.createTime ?? now,
        updateTime: parsed.updateTime ?? now,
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
    preemptExpiredBefore,
    tx
  }: {
    data: CreateS3DownloadAliasWriteInput;
    preemptExpiredBefore?: Date;
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO> {
    const [created] = await this.createMany({
      items: [data],
      preemptExpiredBefore,
      tx
    });
    return created!;
  }

  async createMany({
    items,
    preemptExpiredBefore,
    tx
  }: {
    items: CreateS3DownloadAliasWriteInput[];
    preemptExpiredBefore?: Date;
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO[]> {
    if (items.length === 0) {
      return [];
    }

    const prepared = this.prepareCreateItems(items);
    const txOpts = this.txOpts(tx);
    // 只有已开启活跃事务的会话才会受 E11000 中止事务影响；普通 ClientSession 走 unordered insertMany + 过期抢占并透传 session。
    const inActiveTransaction = txOpts.session?.inTransaction() === true;

    // 1. 活跃事务内禁止先 insert 再捕获 E11000（MongoDB 事务遇唯一索引冲突会直接中止当前会话）：
    //    启用过期抢占时先原子尝试更新已知过期 aliasKey，再批量插入剩余未抢占记录。
    if (inActiveTransaction) {
      const resultsByIndex = new Array<unknown>(prepared.length);
      const pendingInsertIndices: number[] = [];

      if (preemptExpiredBefore !== undefined) {
        for (let i = 0; i < prepared.length; i += 1) {
          const preempted = await this.preemptExpiredRow({
            entry: prepared[i]!,
            preemptExpiredBefore,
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
        const docsToInsert = pendingInsertIndices.map((index) =>
          buildInsertDoc(prepared[index]!, (id) => this.oid(id))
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
    const docsToInsert = prepared.map((entry) => buildInsertDoc(entry, (id) => this.oid(id)));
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
      if (preemptExpiredBefore === undefined) {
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
            preemptExpiredBefore,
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
          update: {
            $set: {
              updateTime: item.lastIssuedAt,
              lastIssuedAt: item.lastIssuedAt
            },
            $max: {
              purgeAt: item.purgeAt
            }
          }
        }
      })),
      {
        ...this.txOpts(tx),
        ordered: false
      }
    );
  }

  async touchPurgeAtByAliasKey({
    aliasKey,
    purgeAt,
    now = new Date(),
    tx
  }: {
    aliasKey: string;
    purgeAt: Date;
    now?: Date;
    tx?: DbSession;
  }): Promise<boolean> {
    const res = await this.model.updateOne(
      { aliasKey },
      {
        $set: {
          updateTime: now,
          lastIssuedAt: now
        },
        $max: {
          purgeAt
        }
      },
      this.txOpts(tx)
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async disableByAliasId({
    aliasId,
    disabledAt = new Date(),
    tx
  }: {
    aliasId: string;
    disabledAt?: Date;
    tx?: DbSession;
  }): Promise<boolean> {
    const res = await this.model.updateOne(
      { aliasId },
      {
        $set: {
          disabledAt,
          updateTime: disabledAt
        }
      },
      this.txOpts(tx)
    );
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
    before: Date;
    limit?: number;
    tx?: DbSession;
  }): Promise<number> {
    if (!Number.isInteger(limit) || limit <= 0) {
      return 0;
    }

    const txOpts = this.txOpts(tx);
    // 沿 purgeAt_1 索引最旧优先分批投影 _id，避免全表扫描与大事务锁表。
    const expiredDocs = await this.model
      .find(
        { purgeAt: { $lte: before } },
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

    // 二次附带 purgeAt <= before 守卫，防止选批后被并发续租或抢占的活跃记录遭误删。
    const res = await this.model.deleteMany(
      {
        _id: { $in: expiredDocs.map((doc) => doc._id) },
        purgeAt: { $lte: before }
      },
      txOpts
    );
    return res.deletedCount ?? 0;
  }
}
