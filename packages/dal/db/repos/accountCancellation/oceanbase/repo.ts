import { sql, type ExpressionBuilder, type Kysely, type SqlBool } from 'kysely';
import { createEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import {
  AccountCancellationStatus,
  accountCancellationActiveStatuses
} from '@fastgpt/global/support/user/account/cancellation/constants';
import { OceanBaseRepositoryBase, sqlBitmaskHasNone, sqlBitmaskOr } from '../../../oceanbase/base';
import { PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  AccountCancellationReadSchema,
  AccountCancellationReminderBitSchema,
  CreateAccountCancellationWriteSchema,
  UpdateAccountCancellationStatusWriteSchema,
  type AccountCancellationDTO,
  type AccountCancellationRepository,
  type CreateAccountCancellationWriteInput,
  type FinalizationScanParams
} from '../repo.type';
import {
  AccountCancellationTableName,
  type AccountCancellationDatabase,
  type AccountCancellationOceanBaseRow
} from './table';

const FINALIZATION_SCAN_BATCH_SIZE = 100;

const ACCOUNT_CANCELLATION_COLUMNS = [
  '_id',
  'user_id',
  'status',
  'requested_at',
  'notification_status'
] as const;

type AccountCancellationSelectedRow = Pick<
  AccountCancellationOceanBaseRow,
  (typeof ACCOUNT_CANCELLATION_COLUMNS)[number]
>;

/** 前置索引友好的普通等值条件并叠加二进制强转，规避 `utf8mb4_bin` `PAD SPACE` 忽略尾空格的误匹配。 */
const buildExactStatusEqPredicate = (
  eb: ExpressionBuilder<AccountCancellationDatabase, typeof AccountCancellationTableName>,
  status: AccountCancellationOceanBaseRow['status']
) =>
  eb.and([
    eb('status', '=', status),
    sql<SqlBool>`CAST(\`status\` AS BINARY) = CAST(${status} AS BINARY)`
  ]);

/** 前置索引友好的普通 IN 条件并叠加二进制强转，规避 `utf8mb4_bin` `PAD SPACE` 忽略尾空格的误匹配。 */
const buildExactStatusInPredicate = (
  eb: ExpressionBuilder<AccountCancellationDatabase, typeof AccountCancellationTableName>,
  statuses: readonly AccountCancellationOceanBaseRow['status'][]
) =>
  eb.and([
    eb('status', 'in', [...statuses]),
    sql<SqlBool>`CAST(\`status\` AS BINARY) IN (${sql.join(
      statuses.map((status) => sql`CAST(${status} AS BINARY)`)
    )})`
  ]);

/** AccountCancellation 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseAccountCancellationRepository
  extends OceanBaseRepositoryBase<
    AccountCancellationDatabase,
    typeof AccountCancellationTableName,
    typeof AccountCancellationReadSchema
  >
  implements AccountCancellationRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: AccountCancellationTableName,
      readSchema: AccountCancellationReadSchema,
      runtime
    });
  }

  private mapRow(row: AccountCancellationSelectedRow) {
    return {
      _id: row._id,
      userId: row.user_id,
      status: row.status,
      requestedAt: row.requested_at,
      notificationStatus: row.notification_status
    };
  }

  async findByUserId({
    userId,
    tx,
    useReadReplica
  }: {
    userId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<AccountCancellationDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedUserId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(AccountCancellationTableName)
      .select(ACCOUNT_CANCELLATION_COLUMNS)
      .where('user_id', '=', normalizedUserId)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async findActiveByUserId({
    userId,
    tx,
    useReadReplica
  }: {
    userId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<AccountCancellationDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedUserId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(AccountCancellationTableName)
      .select(ACCOUNT_CANCELLATION_COLUMNS)
      .where('user_id', '=', normalizedUserId)
      .where((eb) => buildExactStatusInPredicate(eb, accountCancellationActiveStatuses))
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async findActiveByUserIds({
    userIds,
    tx,
    useReadReplica
  }: {
    userIds: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<AccountCancellationDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const validUserIds = toUniqueEntityIds(userIds);
    if (validUserIds.length === 0) {
      return [];
    }

    const rows: AccountCancellationSelectedRow[] = [];
    for (const batch of this.chunkBatch(validUserIds)) {
      const batchRows = await executor
        .selectFrom(AccountCancellationTableName)
        .select(ACCOUNT_CANCELLATION_COLUMNS)
        .where('user_id', 'in', [...batch])
        .where((eb) => buildExactStatusInPredicate(eb, accountCancellationActiveStatuses))
        .orderBy('_id', 'asc')
        .execute();
      rows.push(...batchRows);
    }

    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async create({
    data,
    tx
  }: {
    data: CreateAccountCancellationWriteInput;
    tx?: DbSession;
  }): Promise<AccountCancellationDTO> {
    const executor = this.db(tx);
    const parsed = CreateAccountCancellationWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const notificationStatus = parsed.notificationStatus ?? 0;

    await this.withUniqueConflict(
      () =>
        executor
          .insertInto(AccountCancellationTableName)
          .values({
            _id: id,
            user_id: parsed.userId,
            status: parsed.status,
            requested_at: parsed.requestedAt,
            notification_status: notificationStatus
          })
          .execute(),
      { table: AccountCancellationTableName }
    );

    return this.parseRow({
      _id: id,
      userId: parsed.userId,
      status: parsed.status,
      requestedAt: parsed.requestedAt,
      notificationStatus
    });
  }

  async deletePendingByIdAndUser({
    id,
    userId,
    tx
  }: {
    id: string;
    userId: string;
    tx?: DbSession;
  }): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedId === null || normalizedUserId === null) {
      return false;
    }

    const res = await executor
      .deleteFrom(AccountCancellationTableName)
      .where('_id', '=', normalizedId)
      .where('user_id', '=', normalizedUserId)
      .where((eb) => buildExactStatusEqPredicate(eb, AccountCancellationStatus.pending))
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n) === 1;
  }

  async claimPendingToFinalizing({
    id,
    userId,
    tx
  }: {
    id: string;
    userId: string;
    tx?: DbSession;
  }): Promise<AccountCancellationDTO | null> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedUserId = this.tryNormalizeId(userId);
    if (normalizedId === null || normalizedUserId === null) {
      return null;
    }

    const executeClaim = async (
      txExecutor: Kysely<AccountCancellationDatabase>
    ): Promise<AccountCancellationDTO | null> => {
      const updateResult = await txExecutor
        .updateTable(AccountCancellationTableName)
        .set({ status: AccountCancellationStatus.finalizing })
        .where('_id', '=', normalizedId)
        .where('user_id', '=', normalizedUserId)
        .where((eb) => buildExactStatusEqPredicate(eb, AccountCancellationStatus.pending))
        .executeTakeFirst();

      if (Number(updateResult.numUpdatedRows ?? 0n) !== 1) {
        return null;
      }

      const row = await txExecutor
        .selectFrom(AccountCancellationTableName)
        .select(ACCOUNT_CANCELLATION_COLUMNS)
        .where('_id', '=', normalizedId)
        .where('user_id', '=', normalizedUserId)
        .where((eb) => buildExactStatusEqPredicate(eb, AccountCancellationStatus.finalizing))
        .executeTakeFirst();

      return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
    };

    // 无外部事务时自启事务包裹 CAS 更新与回读，防止提交后被并发状态流转覆盖导致回读失真。
    return this.runWithTx({
      tx,
      executor,
      fn: executeClaim
    });
  }

  async updateStatusIfMatches({
    id,
    userId,
    fromStatus,
    toStatus,
    tx
  }: {
    id: string;
    userId?: string;
    fromStatus: AccountCancellationDTO['status'];
    toStatus: AccountCancellationDTO['status'];
    tx?: DbSession;
  }): Promise<boolean> {
    const executor = this.db(tx);
    const { fromStatus: parsedFromStatus, toStatus: parsedToStatus } =
      UpdateAccountCancellationStatusWriteSchema.parse({ fromStatus, toStatus });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }
    const normalizedUserId = userId !== undefined ? this.tryNormalizeId(userId) : undefined;
    if (normalizedUserId === null) {
      return false;
    }
    if (parsedFromStatus === parsedToStatus) {
      return false;
    }

    let query = executor
      .updateTable(AccountCancellationTableName)
      .set({ status: parsedToStatus })
      .where('_id', '=', normalizedId)
      .where((eb) => buildExactStatusEqPredicate(eb, parsedFromStatus));
    if (normalizedUserId !== undefined) {
      query = query.where('user_id', '=', normalizedUserId);
    }

    const res = await query.executeTakeFirst();
    return Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n) === 1;
  }

  async findPendingInRequestedAtWindow({
    fromInclusive,
    toExclusive,
    tx,
    useReadReplica
  }: {
    fromInclusive: Date;
    toExclusive: Date;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<AccountCancellationDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const parsedFrom = PersistedDateSchema.parse(fromInclusive);
    const parsedTo = PersistedDateSchema.parse(toExclusive);
    if (parsedFrom.getTime() >= parsedTo.getTime()) {
      return [];
    }

    const rows = await executor
      .selectFrom(AccountCancellationTableName)
      .select(ACCOUNT_CANCELLATION_COLUMNS)
      .where((eb) => buildExactStatusEqPredicate(eb, AccountCancellationStatus.pending))
      .where('requested_at', '>=', parsedFrom)
      .where('requested_at', '<', parsedTo)
      .orderBy('requested_at', 'asc')
      .orderBy('_id', 'asc')
      .execute();

    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async markPendingReminderBit({
    id,
    bit,
    tx
  }: {
    id: string;
    bit: number;
    tx?: DbSession;
  }): Promise<boolean> {
    const executor = this.db(tx);
    const parsedBit = AccountCancellationReminderBitSchema.parse(bit);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(AccountCancellationTableName)
      .set({
        notification_status: sqlBitmaskOr('notification_status', parsedBit)
      })
      .where('_id', '=', normalizedId)
      .where((eb) => buildExactStatusEqPredicate(eb, AccountCancellationStatus.pending))
      .where(sqlBitmaskHasNone('notification_status', parsedBit))
      .executeTakeFirst();

    return Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n) === 1;
  }

  async *iterateFinalizationCandidates(
    params: FinalizationScanParams
  ): AsyncGenerator<AccountCancellationDTO> {
    const executor = this.readDb({ tx: params.tx, useReadReplica: params.useReadReplica });
    const requestedBefore =
      params.status === AccountCancellationStatus.pending
        ? PersistedDateSchema.parse(params.requestedBefore)
        : undefined;

    // 基于 (status, requested_at, _id) 索引游标分批推进，认领后记录状态变更也不跳页。
    let cursor: { requestedAt: Date; _id: string } | undefined;

    while (true) {
      let query = executor
        .selectFrom(AccountCancellationTableName)
        .select(ACCOUNT_CANCELLATION_COLUMNS)
        .where((eb) => buildExactStatusEqPredicate(eb, params.status));

      if (requestedBefore !== undefined) {
        query = query.where('requested_at', '<', requestedBefore);
      }

      if (cursor !== undefined) {
        const prevCursor = cursor;
        query = query.where((eb) =>
          eb.or([
            eb('requested_at', '>', prevCursor.requestedAt),
            eb.and([
              eb('requested_at', '=', prevCursor.requestedAt),
              eb('_id', '>', prevCursor._id)
            ])
          ])
        );
      }

      const rows = await query
        .orderBy('requested_at', 'asc')
        .orderBy('_id', 'asc')
        .limit(FINALIZATION_SCAN_BATCH_SIZE)
        .execute();

      if (rows.length === 0) {
        break;
      }

      for (const dto of this.parseList(rows.map((row) => this.mapRow(row)))) {
        yield dto;
      }

      if (rows.length < FINALIZATION_SCAN_BATCH_SIZE) {
        break;
      }

      const lastRow = rows[rows.length - 1];
      if (lastRow === undefined) {
        break;
      }
      cursor = {
        requestedAt: lastRow.requested_at,
        _id: lastRow._id
      };
    }
  }
}
