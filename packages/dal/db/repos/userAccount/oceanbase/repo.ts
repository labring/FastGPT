import {
  createEntityId,
  normalizeEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { DbTransactionConflictError, DbUniqueConflictError } from '../../../errors';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { dedupeNonEmptyStrings, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import { runInTransaction } from '../../../transaction';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import {
  BindUserAccountWriteSchema,
  UserAccountReadSchema,
  type BindUserAccountWriteInput,
  type UserAccountDTO,
  type UserAccountRepository
} from '../repo.type';
import {
  USER_ACCOUNT_IDENTITY_INDEX_NAME,
  UserAccountTableName,
  type UserAccountDatabase,
  type UserAccountOceanBaseRow
} from './table';

const makeIdentityKey = (type: string, externalId: string) => `${type}\0${externalId}`;

/** `user_external_accounts` 领域仓储的 OceanBase（Kysely + mysql2）实现。 */
export class OceanBaseUserAccountRepository
  extends OceanBaseRepositoryBase<
    UserAccountDatabase,
    typeof UserAccountTableName,
    typeof UserAccountReadSchema
  >
  implements UserAccountRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: UserAccountTableName,
      readSchema: UserAccountReadSchema,
      runtime
    });
  }

  private mapRow(row: UserAccountOceanBaseRow) {
    return {
      _id: row._id,
      userId: row.user_id,
      type: row.type,
      externalId: row.external_id,
      rawUsername: row.raw_username ?? undefined,
      boundAt: row.bound_at,
      lastLoginAt: row.last_login_at ?? undefined,
      updateTime: row.update_time
    };
  }

  private buildCrossUserConflictError(
    type: string,
    externalId: string,
    cause?: unknown
  ): DbUniqueConflictError {
    return new DbUniqueConflictError({
      table: this.tableName,
      constraint: USER_ACCOUNT_IDENTITY_INDEX_NAME,
      message: `External account (${type}, ${externalId}) is already bound to another user`,
      cause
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
  } & DbReadOptions): Promise<UserAccountDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedType = type.trim();
    const normalizedExternalId = externalId.trim();
    if (normalizedType.length === 0 || normalizedExternalId.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(UserAccountTableName)
      .selectAll()
      .where('type', '=', normalizedType)
      .where('external_id', '=', normalizedExternalId)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async findByIdentities({
    type,
    externalIds,
    tx,
    useReadReplica
  }: {
    type: string;
    externalIds: readonly string[];
  } & DbReadOptions): Promise<UserAccountDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedType = type.trim();
    if (normalizedType.length === 0 || externalIds.length === 0) {
      return [];
    }

    const uniqueExternalIds = dedupeNonEmptyStrings(externalIds.map((value) => value.trim()));
    if (uniqueExternalIds.length === 0) {
      return [];
    }

    const results: UserAccountDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueExternalIds)) {
      const rows = await executor
        .selectFrom(UserAccountTableName)
        .selectAll()
        .where('type', '=', normalizedType)
        .where('external_id', 'in', chunk)
        .execute();
      results.push(...this.parseList(rows.map((row) => this.mapRow(row))));
    }
    return results;
  }

  async listByUserId({
    userId,
    type,
    tx,
    useReadReplica
  }: {
    userId: string;
    type?: string;
  } & DbReadOptions): Promise<UserAccountDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedUserId === null) {
      return [];
    }

    let query = executor
      .selectFrom(UserAccountTableName)
      .selectAll()
      .where('user_id', '=', normalizedUserId);

    if (type !== undefined) {
      const normalizedType = type.trim();
      if (normalizedType.length === 0) {
        return [];
      }
      query = query.where('type', '=', normalizedType);
    }

    const rows = await query.orderBy('bound_at', 'asc').orderBy('_id', 'asc').execute();
    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async listByUserIds({
    userIds,
    type,
    tx,
    useReadReplica
  }: {
    userIds: readonly string[];
    type?: string;
  } & DbReadOptions): Promise<UserAccountDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueUserIds = toUniqueEntityIds(userIds);
    if (uniqueUserIds.length === 0) {
      return [];
    }

    let normalizedType: string | undefined;
    if (type !== undefined) {
      normalizedType = type.trim();
      if (normalizedType.length === 0) {
        return [];
      }
    }

    const results: UserAccountDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueUserIds)) {
      let query = executor
        .selectFrom(UserAccountTableName)
        .selectAll()
        .where('user_id', 'in', chunk);

      if (normalizedType !== undefined) {
        query = query.where('type', '=', normalizedType);
      }

      const rows = await query.orderBy('bound_at', 'asc').orderBy('_id', 'asc').execute();
      results.push(...this.parseList(rows.map((row) => this.mapRow(row))));
    }

    return results.sort((a, b) => {
      const diff = a.boundAt.getTime() - b.boundAt.getTime();
      return diff !== 0 ? diff : a._id.localeCompare(b._id);
    });
  }

  async bind({
    data,
    tx
  }: {
    data: BindUserAccountWriteInput;
  } & DbWriteOptions): Promise<UserAccountDTO> {
    const executor = this.db(tx);
    void executor;
    const parsed = BindUserAccountWriteSchema.parse(data);
    const normalizedUserId = normalizeEntityId(parsed.userId);
    const now = new Date();
    const boundAt = parsed.boundAt ?? now;

    const executeBind = async (activeTx: DbSession): Promise<UserAccountDTO> => {
      const db = this.db(activeTx);
      const locked = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (q) =>
          q
            .selectFrom(UserAccountTableName)
            .selectAll()
            .where('type', '=', parsed.type)
            .where('external_id', '=', parsed.externalId)
      });

      const existing = locked[0];
      if (existing !== undefined) {
        if (existing.user_id !== normalizedUserId) {
          throw this.buildCrossUserConflictError(parsed.type, parsed.externalId);
        }

        const nextRawUsername = parsed.rawUsername ?? existing.raw_username;
        const nextLastLoginAt = parsed.lastLoginAt ?? existing.last_login_at;
        await db
          .updateTable(UserAccountTableName)
          .set({
            update_time: now,
            ...(parsed.rawUsername !== undefined ? { raw_username: parsed.rawUsername } : {}),
            ...(parsed.lastLoginAt !== undefined ? { last_login_at: parsed.lastLoginAt } : {})
          })
          .where('_id', '=', existing._id)
          .execute();

        return this.parseRow(
          this.mapRow({
            ...existing,
            raw_username: nextRawUsername,
            last_login_at: nextLastLoginAt,
            update_time: now
          })
        );
      }

      const newRow: UserAccountOceanBaseRow = {
        _id: createEntityId(),
        user_id: normalizedUserId,
        type: parsed.type,
        external_id: parsed.externalId,
        raw_username: parsed.rawUsername ?? null,
        bound_at: boundAt,
        last_login_at: parsed.lastLoginAt ?? null,
        update_time: now
      };

      // 使用 INSERT IGNORE 避开 1062 唯一冲突导致的事务中止，随后回查行锁收敛同用户幂等/跨用户冲突。
      const insertRes = await db
        .insertInto(UserAccountTableName)
        .ignore()
        .values(newRow)
        .executeTakeFirst();

      if (Number(insertRes.numInsertedOrUpdatedRows ?? 0n) === 1) {
        return this.parseRow(this.mapRow(newRow));
      }

      const racedRows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (q) =>
          q
            .selectFrom(UserAccountTableName)
            .selectAll()
            .where('type', '=', parsed.type)
            .where('external_id', '=', parsed.externalId)
      });
      const raced = racedRows[0];
      if (raced === undefined) {
        throw new DbTransactionConflictError(
          undefined,
          `${this.tableName} concurrent bind lost visibility inside transaction`
        );
      }
      if (raced.user_id !== normalizedUserId) {
        throw this.buildCrossUserConflictError(parsed.type, parsed.externalId);
      }

      const nextRawUsername = parsed.rawUsername ?? raced.raw_username;
      const nextLastLoginAt = parsed.lastLoginAt ?? raced.last_login_at;
      await db
        .updateTable(UserAccountTableName)
        .set({
          update_time: now,
          ...(parsed.rawUsername !== undefined ? { raw_username: parsed.rawUsername } : {}),
          ...(parsed.lastLoginAt !== undefined ? { last_login_at: parsed.lastLoginAt } : {})
        })
        .where('_id', '=', raced._id)
        .execute();

      return this.parseRow(
        this.mapRow({
          ...raced,
          raw_username: nextRawUsername,
          last_login_at: nextLastLoginAt,
          update_time: now
        })
      );
    };

    if (tx !== undefined) {
      return executeBind(tx);
    }
    return runInTransaction(executeBind, {
      dialect: 'oceanbase',
      datasource: this.datasource
    });
  }

  async bulkBind({
    items,
    tx
  }: {
    items: readonly BindUserAccountWriteInput[];
  } & DbWriteOptions): Promise<{ boundCount: number; existingCount: number }> {
    const executor = this.db(tx);
    if (items.length === 0) {
      return { boundCount: 0, existingCount: 0 };
    }

    type NormalizedBindItem = ReturnType<typeof BindUserAccountWriteSchema.parse> & {
      userId: string;
    };

    const dedupedByKey = new Map<string, NormalizedBindItem>();
    let duplicateWithinBatch = 0;
    for (const rawItem of items) {
      const parsed = BindUserAccountWriteSchema.parse(rawItem);
      const normalizedUserId = normalizeEntityId(parsed.userId);
      const key = makeIdentityKey(parsed.type, parsed.externalId);
      const prev = dedupedByKey.get(key);
      if (prev !== undefined) {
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

    const externalIdsByType = new Map<string, string[]>();
    for (const item of dedupedByKey.values()) {
      const list = externalIdsByType.get(item.type) ?? [];
      list.push(item.externalId);
      externalIdsByType.set(item.type, list);
    }

    const existingOwnerByKey = new Map<string, string>();
    for (const [type, externalIds] of externalIdsByType.entries()) {
      for (const chunk of this.chunkBatch(externalIds)) {
        const rows = await executor
          .selectFrom(UserAccountTableName)
          .select(['type', 'external_id', 'user_id'])
          .where('type', '=', type)
          .where('external_id', 'in', chunk)
          .execute();
        for (const row of rows) {
          existingOwnerByKey.set(makeIdentityKey(row.type, row.external_id), row.user_id);
        }
      }
    }

    const now = new Date();
    const toInsert: Array<{
      item: NormalizedBindItem;
      row: UserAccountOceanBaseRow;
    }> = [];
    let existingCount = duplicateWithinBatch;

    for (const [key, item] of dedupedByKey.entries()) {
      const existingOwner = existingOwnerByKey.get(key);
      if (existingOwner !== undefined) {
        if (existingOwner !== item.userId) {
          throw this.buildCrossUserConflictError(item.type, item.externalId);
        }
        existingCount += 1;
        continue;
      }

      toInsert.push({
        item,
        row: {
          _id: createEntityId(),
          user_id: item.userId,
          type: item.type,
          external_id: item.externalId,
          raw_username: item.rawUsername ?? null,
          bound_at: item.boundAt ?? now,
          last_login_at: item.lastLoginAt ?? null,
          update_time: now
        }
      });
    }

    if (toInsert.length === 0) {
      return { boundCount: 0, existingCount };
    }

    let boundCount = 0;
    for (const chunk of this.chunkBatch(toInsert)) {
      const inserted = await this.insertChunked({
        rows: chunk.map((entry) => entry.row),
        ignore: true,
        tx
      });
      if (inserted === chunk.length) {
        boundCount += inserted;
        continue;
      }

      // 部分行被并发写入抢先插入时，逐项核查真实归属：跨用户抛 DbUniqueConflictError，同用户计入 existingCount。
      const insertedByType = new Map<string, string[]>();
      for (const entry of chunk) {
        const list = insertedByType.get(entry.item.type) ?? [];
        list.push(entry.item.externalId);
        insertedByType.set(entry.item.type, list);
      }
      const ownerLookup = new Map<string, { id: string; userId: string }>();
      for (const [type, externalIds] of insertedByType.entries()) {
        const currentRows = await executor
          .selectFrom(UserAccountTableName)
          .select(['_id', 'type', 'external_id', 'user_id'])
          .where('type', '=', type)
          .where('external_id', 'in', externalIds)
          .execute();
        for (const row of currentRows) {
          ownerLookup.set(makeIdentityKey(row.type, row.external_id), {
            id: row._id,
            userId: row.user_id
          });
        }
      }

      for (const entry of chunk) {
        const current = ownerLookup.get(makeIdentityKey(entry.item.type, entry.item.externalId));
        if (current === undefined) {
          await this.bind({ data: entry.item, tx });
          boundCount += 1;
        } else if (current.id === entry.row._id) {
          boundCount += 1;
        } else if (current.userId !== entry.item.userId) {
          throw this.buildCrossUserConflictError(entry.item.type, entry.item.externalId);
        } else {
          existingCount += 1;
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
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedUserId = this.tryNormalizeId(userId);
    const normalizedType = type.trim();
    const normalizedExternalId = externalId.trim();
    if (
      normalizedUserId === null ||
      normalizedType.length === 0 ||
      normalizedExternalId.length === 0
    ) {
      return false;
    }

    const now = lastLoginAt !== undefined ? PersistedDateSchema.parse(lastLoginAt) : new Date();
    const res = await executor
      .updateTable(UserAccountTableName)
      .set({
        last_login_at: now,
        update_time: now
      })
      .where('type', '=', normalizedType)
      .where('external_id', '=', normalizedExternalId)
      .where('user_id', '=', normalizedUserId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async deleteByUserId({ userId, tx }: { userId: string } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedUserId === null) {
      return 0;
    }

    const res = await executor
      .deleteFrom(UserAccountTableName)
      .where('user_id', '=', normalizedUserId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n);
  }
}
