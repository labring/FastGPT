import type { FilterQuery } from 'mongoose';
import { createEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import {
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import {
  collectMongoErrorChain,
  getMongoBulkWriteErrors,
  isMongoUniqueConflictOnFields,
  isNonNullObject
} from '../../../mongo/errors';
import { buildEqOrInFilter, DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS } from '../../../mongo/query';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  BindUserAccountWriteSchema,
  UserAccountReadSchema,
  type BindUserAccountWriteInput,
  type UserAccountDTO,
  type UserAccountRepository
} from '../repo.type';
import {
  USER_ACCOUNT_IDENTITY_INDEX_NAME,
  userAccountMongoCollection,
  type UserAccountMongoDoc
} from './schema';

const USER_ACCOUNT_PROJECTION = {
  _id: 1,
  userId: 1,
  type: 1,
  externalId: 1,
  rawUsername: 1,
  boundAt: 1,
  lastLoginAt: 1,
  updateTime: 1
} as const;

const makeIdentityKey = (type: string, externalId: string) => `${type}\0${externalId}`;

const compareUserAccounts = (a: UserAccountDTO, b: UserAccountDTO): number => {
  const diff = a.boundAt.getTime() - b.boundAt.getTime();
  if (diff !== 0) return diff;
  return a._id.localeCompare(b._id);
};

const extractBulkWriteErrorIndices = (error: unknown, chunkLength: number): Set<number> | null => {
  const indices = new Set<number>();
  for (const node of collectMongoErrorChain(error)) {
    const writeErrors = getMongoBulkWriteErrors(node);
    if (writeErrors === undefined) continue;
    for (const entry of writeErrors) {
      if (!isNonNullObject(entry)) continue;
      const directIndex = 'index' in entry ? Reflect.get(entry, 'index') : undefined;
      const nestedErr = 'err' in entry ? Reflect.get(entry, 'err') : undefined;
      const nestedIndex =
        isNonNullObject(nestedErr) && 'index' in nestedErr
          ? Reflect.get(nestedErr, 'index')
          : undefined;
      const idx = typeof directIndex === 'number' ? directIndex : nestedIndex;
      if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0 && idx < chunkLength) {
        indices.add(idx);
      }
    }
    if (indices.size > 0) {
      return indices;
    }
  }
  return chunkLength === 1 ? new Set([0]) : null;
};

/** 外部身份绑定仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoUserAccountRepository
  extends MongoRepositoryBase<UserAccountMongoDoc, typeof UserAccountReadSchema>
  implements UserAccountRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: userAccountMongoCollection,
      readSchema: UserAccountReadSchema,
      runtime
    });
  }

  async findByIdentity({
    type,
    externalId,
    tx,
    useReadReplica
  }: {
    type: string;
    externalId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<UserAccountDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const normalizedType = type.trim();
    const normalizedExternalId = externalId.trim();
    if (normalizedType.length === 0 || normalizedExternalId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        { type: normalizedType, externalId: normalizedExternalId },
        USER_ACCOUNT_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc);
  }

  async findByIdentities({
    type,
    externalIds,
    tx,
    useReadReplica
  }: {
    type: string;
    externalIds: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<UserAccountDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const normalizedType = type.trim();
    if (normalizedType.length === 0 || externalIds.length === 0) {
      return [];
    }

    const uniqueExternalIds = dedupeNonEmptyStrings(externalIds.map((value) => value.trim()));
    if (uniqueExternalIds.length === 0) {
      return [];
    }

    const docs: UserAccountDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueExternalIds)) {
      const rows = await this.model
        .find(
          {
            type: normalizedType,
            externalId: buildEqOrInFilter(chunk)
          },
          USER_ACCOUNT_PROJECTION,
          readOpts
        )
        .lean();
      docs.push(...this.parseList(rows));
    }
    return docs;
  }

  async listByUserId({
    userId,
    type,
    tx,
    useReadReplica
  }: {
    userId: string;
    type?: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<UserAccountDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOid = this.tryOid(userId);
    if (userOid === null) {
      return [];
    }

    const filter: FilterQuery<UserAccountMongoDoc> = { userId: userOid };
    if (type !== undefined) {
      const normalizedType = type.trim();
      if (normalizedType.length === 0) {
        return [];
      }
      filter.type = normalizedType;
    }

    const docs = await this.model.find(filter, USER_ACCOUNT_PROJECTION, readOpts).lean();
    return this.parseList(docs).sort(compareUserAccounts);
  }

  async listByUserIds({
    userIds,
    type,
    tx,
    useReadReplica
  }: {
    userIds: readonly string[];
    type?: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<UserAccountDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (userIds.length === 0) {
      return [];
    }

    const userOids = this.validUniqueOids(userIds);
    if (userOids.length === 0) {
      return [];
    }

    let normalizedType: string | undefined;
    if (type !== undefined) {
      normalizedType = type.trim();
      if (normalizedType.length === 0) {
        return [];
      }
    }

    const docs: UserAccountDTO[] = [];
    for (const chunk of this.chunkBatch(userOids)) {
      const filter: FilterQuery<UserAccountMongoDoc> =
        normalizedType !== undefined
          ? { type: normalizedType, userId: buildEqOrInFilter(chunk) }
          : { userId: buildEqOrInFilter(chunk) };
      const rows = await this.model.find(filter, USER_ACCOUNT_PROJECTION, readOpts).lean();
      docs.push(...this.parseList(rows));
    }
    return docs.sort(compareUserAccounts);
  }

  async bind({
    data,
    tx
  }: {
    data: BindUserAccountWriteInput;
    tx?: DbSession;
  }): Promise<UserAccountDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = BindUserAccountWriteSchema.parse(data);
    const normalizedUserId = normalizeEntityId(parsed.userId);
    const userOid = this.oid(normalizedUserId);
    const now = new Date();
    const boundAt = parsed.boundAt ?? now;
    const setFields: Record<string, unknown> = {
      updateTime: now,
      ...(parsed.rawUsername !== undefined ? { rawUsername: parsed.rawUsername } : {}),
      ...(parsed.lastLoginAt !== undefined ? { lastLoginAt: parsed.lastLoginAt } : {})
    };

    // 活跃事务内先读后写：跨用户冲突时在写入前主动抛出 DbUniqueConflictError，避免 E11000 中止外部事务。
    if (this.isInActiveTransaction(txOpts)) {
      const existing = await this.model
        .findOne(
          { type: parsed.type, externalId: parsed.externalId },
          USER_ACCOUNT_PROJECTION,
          txOpts
        )
        .lean();

      if (existing) {
        const existingUserId = normalizeEntityId(String(existing.userId));
        if (existingUserId !== normalizedUserId) {
          throw new DbUniqueConflictError({
            table: this.tableName,
            constraint: USER_ACCOUNT_IDENTITY_INDEX_NAME,
            message: `External account (${parsed.type}, ${parsed.externalId}) is already bound to another user`
          });
        }
        const updated = await this.model
          .findOneAndUpdate(
            { _id: existing._id },
            { $set: setFields },
            {
              ...txOpts,
              returnDocument: 'after',
              projection: USER_ACCOUNT_PROJECTION
            }
          )
          .lean();
        return this.parseRow(updated);
      }

      try {
        return await this.createOne({
          doc: {
            _id: this.oid(createEntityId()),
            userId: userOid,
            type: parsed.type,
            externalId: parsed.externalId,
            ...(parsed.rawUsername !== undefined ? { rawUsername: parsed.rawUsername } : {}),
            boundAt,
            ...(parsed.lastLoginAt !== undefined ? { lastLoginAt: parsed.lastLoginAt } : {}),
            updateTime: now
          },
          txOpts
        });
      } catch (error) {
        // 活跃事务内发生并发 E11000 时服务端已中止该事务：严禁复用 txOpts 回查，直接转抛可重试的 DbTransactionConflictError。
        if (isMongoUniqueConflictOnFields({ error, fields: ['type', 'externalId'] })) {
          throw new DbTransactionConflictError(
            error,
            `${this.tableName} concurrent bind conflict inside transaction`
          );
        }
        throw error;
      }
    }

    // 非事务路径通过带 userId 过滤的原子 upsert 保证：同用户幂等更新，跨用户必触发唯一索引冲突绝不劫持归属。
    for (let attempt = 0; attempt < DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS; attempt += 1) {
      try {
        const doc = await this.model
          .findOneAndUpdate(
            {
              type: parsed.type,
              externalId: parsed.externalId,
              userId: userOid
            },
            {
              $set: setFields,
              $setOnInsert: {
                _id: this.oid(createEntityId()),
                boundAt
              }
            },
            {
              ...txOpts,
              upsert: true,
              returnDocument: 'after',
              projection: USER_ACCOUNT_PROJECTION
            }
          )
          .lean();
        return this.parseRow(doc);
      } catch (error) {
        if (!isMongoUniqueConflictOnFields({ error, fields: ['type', 'externalId'] })) {
          throw error;
        }
        const existing = await this.model
          .findOne(
            { type: parsed.type, externalId: parsed.externalId },
            USER_ACCOUNT_PROJECTION,
            txOpts
          )
          .lean();
        if (existing && normalizeEntityId(String(existing.userId)) !== normalizedUserId) {
          throw new DbUniqueConflictError({
            table: this.tableName,
            constraint: USER_ACCOUNT_IDENTITY_INDEX_NAME,
            message: `External account (${parsed.type}, ${parsed.externalId}) is already bound to another user`,
            cause: error
          });
        }
        if (attempt + 1 < DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS) {
          // 同用户并发首次绑定竞争或并发删除后瞬态冲突：下一次重试会收敛。
          continue;
        }
        throw new DbTransactionConflictError(
          error,
          `${this.tableName} concurrent bind exceeded retry attempts`
        );
      }
    }

    throw new DbTransactionConflictError(
      undefined,
      `${this.tableName} concurrent bind exceeded retry attempts`
    );
  }

  async bulkBind({
    items,
    tx
  }: {
    items: readonly BindUserAccountWriteInput[];
    tx?: DbSession;
  }): Promise<{ boundCount: number; existingCount: number }> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return { boundCount: 0, existingCount: 0 };
    }

    const dedupedByKey = new Map<
      string,
      ReturnType<typeof BindUserAccountWriteSchema.parse> & { userId: string }
    >();
    let duplicateWithinBatch = 0;
    for (const rawItem of items) {
      const parsed = BindUserAccountWriteSchema.parse(rawItem);
      const normalizedUserId = normalizeEntityId(parsed.userId);
      const key = makeIdentityKey(parsed.type, parsed.externalId);
      const prev = dedupedByKey.get(key);
      if (prev) {
        if (prev.userId !== normalizedUserId) {
          throw new DbUniqueConflictError({
            table: this.tableName,
            constraint: USER_ACCOUNT_IDENTITY_INDEX_NAME,
            message: `Duplicate external account (${parsed.type}, ${parsed.externalId}) mapped to different users in bulkBind`
          });
        }
        duplicateWithinBatch += 1;
        continue;
      }
      dedupedByKey.set(key, { ...parsed, userId: normalizedUserId });
    }

    // 按 type 分组预查询已有绑定，精准区分同用户幂等跳过与跨用户唯一冲突。
    const externalIdsByType = new Map<string, string[]>();
    for (const item of dedupedByKey.values()) {
      const list = externalIdsByType.get(item.type) ?? [];
      list.push(item.externalId);
      externalIdsByType.set(item.type, list);
    }

    const existingOwnerByKey = new Map<string, string>();
    for (const [type, externalIds] of externalIdsByType.entries()) {
      for (const chunk of this.chunkBatch(externalIds)) {
        const rows = await this.model
          .find(
            { type, externalId: buildEqOrInFilter(chunk) },
            { type: 1, externalId: 1, userId: 1 },
            txOpts
          )
          .lean();
        for (const row of rows) {
          existingOwnerByKey.set(
            makeIdentityKey(row.type, row.externalId),
            normalizeEntityId(String(row.userId))
          );
        }
      }
    }

    const now = new Date();
    const toInsert: Array<{
      item: ReturnType<typeof BindUserAccountWriteSchema.parse> & { userId: string };
      doc: Record<string, unknown>;
    }> = [];
    let existingCount = duplicateWithinBatch;

    for (const [key, item] of dedupedByKey.entries()) {
      const existingOwner = existingOwnerByKey.get(key);
      if (existingOwner !== undefined) {
        if (existingOwner !== item.userId) {
          throw new DbUniqueConflictError({
            table: this.tableName,
            constraint: USER_ACCOUNT_IDENTITY_INDEX_NAME,
            message: `External account (${item.type}, ${item.externalId}) is already bound to another user`
          });
        }
        existingCount += 1;
        continue;
      }

      toInsert.push({
        item,
        doc: {
          _id: this.oid(createEntityId()),
          userId: this.oid(item.userId),
          type: item.type,
          externalId: item.externalId,
          ...(item.rawUsername !== undefined ? { rawUsername: item.rawUsername } : {}),
          boundAt: item.boundAt ?? now,
          ...(item.lastLoginAt !== undefined ? { lastLoginAt: item.lastLoginAt } : {}),
          updateTime: now
        }
      });
    }

    if (toInsert.length === 0) {
      return { boundCount: 0, existingCount };
    }

    if (this.isInActiveTransaction(txOpts)) {
      try {
        const boundCount = await this.insertChunkedCount({
          docs: toInsert.map((entry) => entry.doc),
          txOpts
        });
        return { boundCount, existingCount };
      } catch (error) {
        // 活跃事务内预查后并发写入触发目标唯一键 E11000 时事务已中止，映射为可重试 DbTransactionConflictError，
        // 外层事务重试后将在预查阶段精确收敛为同用户跳过或跨用户 DbUniqueConflictError。
        const rawCause = error instanceof DbUniqueConflictError ? error.cause : error;
        if (
          isDbUniqueConflictError(error) &&
          (this.isPureBulkUniqueConflictOnFields({
            error: rawCause,
            fields: ['type', 'externalId']
          }) ||
            isMongoUniqueConflictOnFields({ error, fields: ['type', 'externalId'] }))
        ) {
          throw new DbTransactionConflictError(
            error,
            `${this.tableName} concurrent bulkBind conflict inside transaction`
          );
        }
        throw error;
      }
    }

    // 非事务批量写入采用 ordered: false，确保单条并发冲突不阻塞同片其他正常文档，并精确统计成功与冲突条数。
    let boundCount = 0;
    for (const chunk of this.chunkBatch(toInsert)) {
      try {
        const res = await this.model.collection.insertMany(
          chunk.map((entry) => entry.doc),
          { ...txOpts, ordered: false }
        );
        boundCount += res.insertedCount ?? chunk.length;
      } catch (error) {
        if (!this.isPureBulkUniqueConflictOnFields({ error, fields: ['type', 'externalId'] })) {
          throw error;
        }
        const failedIndices = extractBulkWriteErrorIndices(error, chunk.length);
        if (failedIndices === null) {
          throw error;
        }

        // ordered: false 下，所有未进入 writeErrors 的文档已在本批成功落库。
        boundCount += chunk.length - failedIndices.size;

        for (const failedIndex of failedIndices) {
          const entry = chunk[failedIndex];
          const existing = await this.findByIdentity({
            type: entry.item.type,
            externalId: entry.item.externalId,
            tx
          });
          if (existing) {
            if (existing.userId !== entry.item.userId) {
              throw new DbUniqueConflictError({
                table: this.tableName,
                constraint: USER_ACCOUNT_IDENTITY_INDEX_NAME,
                message: `External account (${entry.item.type}, ${entry.item.externalId}) is already bound to another user`,
                cause: error
              });
            }
            existingCount += 1;
            continue;
          }
          await this.bind({ data: entry.item, tx });
          boundCount += 1;
        }
      }
    }

    return { boundCount, existingCount };
  }

  async touchLastLogin({
    type,
    externalId,
    userId,
    lastLoginAt,
    tx
  }: {
    type: string;
    externalId: string;
    userId: string;
    lastLoginAt?: Date;
    tx?: DbSession;
  }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const userOid = this.tryOid(userId);
    const normalizedType = type.trim();
    const normalizedExternalId = externalId.trim();
    if (userOid === null || normalizedType.length === 0 || normalizedExternalId.length === 0) {
      return false;
    }

    const now = lastLoginAt ?? new Date();
    const res = await this.model.updateOne(
      {
        type: normalizedType,
        externalId: normalizedExternalId,
        userId: userOid
      },
      {
        $set: {
          lastLoginAt: now,
          updateTime: now
        }
      },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async deleteByUserId({ userId, tx }: { userId: string; tx?: DbSession }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const userOid = this.tryOid(userId);
    if (userOid === null) {
      return 0;
    }

    return this.deleteManyCount({ userId: userOid }, txOpts);
  }
}
