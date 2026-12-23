import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  AccountCancellationStatus,
  accountCancellationActiveStatuses
} from '@fastgpt/global/support/user/account/cancellation/constants';
import { MongoRepositoryBase } from '../../../mongo/base';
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
import { accountCancellationMongoCollection, type AccountCancellationMongoDoc } from './schema';

const ACCOUNT_CANCELLATION_PROJECTION = {
  _id: 1,
  userId: 1,
  status: 1,
  requestedAt: 1,
  notificationStatus: 1
} as const;

/** AccountCancellation 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoAccountCancellationRepository
  extends MongoRepositoryBase<AccountCancellationMongoDoc, typeof AccountCancellationReadSchema>
  implements AccountCancellationRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: accountCancellationMongoCollection,
      readSchema: AccountCancellationReadSchema,
      runtime
    });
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOid = this.tryOid(userId);
    if (userOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ userId: userOid }, ACCOUNT_CANCELLATION_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const userOid = this.tryOid(userId);
    if (userOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          userId: userOid,
          status: { $in: [...accountCancellationActiveStatuses] }
        },
        ACCOUNT_CANCELLATION_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validUserOids = this.validUniqueOids(userIds);
    if (validUserOids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: validUserOids,
      buildFilter: (userIdFilter) => ({
        userId: userIdFilter,
        status: { $in: [...accountCancellationActiveStatuses] }
      }),
      projection: ACCOUNT_CANCELLATION_PROJECTION,
      readOpts
    });
  }

  async create({
    data,
    tx
  }: {
    data: CreateAccountCancellationWriteInput;
    tx?: DbSession;
  }): Promise<AccountCancellationDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateAccountCancellationWriteSchema.parse(data);
    const id = this.oid(parsed._id ?? createEntityId());

    return this.createOne({
      doc: {
        _id: id,
        userId: this.oid(parsed.userId),
        status: parsed.status,
        requestedAt: parsed.requestedAt,
        notificationStatus: parsed.notificationStatus ?? 0
      },
      txOpts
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
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    const userOid = this.tryOid(userId);
    if (idOid === null || userOid === null) {
      return false;
    }

    const deletedCount = await this.deleteOneCount(
      {
        _id: idOid,
        userId: userOid,
        status: AccountCancellationStatus.pending
      },
      txOpts
    );
    return deletedCount === 1;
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
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    const userOid = this.tryOid(userId);
    if (idOid === null || userOid === null) {
      return null;
    }

    const doc = await this.model
      .findOneAndUpdate(
        {
          _id: idOid,
          userId: userOid,
          status: AccountCancellationStatus.pending
        },
        {
          $set: {
            status: AccountCancellationStatus.finalizing
          }
        },
        {
          ...txOpts,
          projection: ACCOUNT_CANCELLATION_PROJECTION,
          returnDocument: 'after'
        }
      )
      .lean();
    return this.parseNullable(doc);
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
    const txOpts = this.txOpts(tx);
    const { fromStatus: parsedFromStatus, toStatus: parsedToStatus } =
      UpdateAccountCancellationStatusWriteSchema.parse({ fromStatus, toStatus });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }
    const userOid = userId !== undefined ? this.tryOid(userId) : undefined;
    if (userOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        _id: idOid,
        ...(userOid !== undefined ? { userId: userOid } : {}),
        status: parsedFromStatus
      },
      {
        $set: {
          status: parsedToStatus
        }
      },
      txOpts
    );
    return res.modifiedCount === 1;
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const parsedFrom = PersistedDateSchema.parse(fromInclusive);
    const parsedTo = PersistedDateSchema.parse(toExclusive);
    if (parsedFrom.getTime() >= parsedTo.getTime()) {
      return [];
    }

    const docs = await this.model
      .find(
        {
          status: AccountCancellationStatus.pending,
          requestedAt: {
            $gte: parsedFrom,
            $lt: parsedTo
          }
        },
        ACCOUNT_CANCELLATION_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs);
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
    const txOpts = this.txOpts(tx);
    const parsedBit = AccountCancellationReminderBitSchema.parse(bit);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        _id: idOid,
        status: AccountCancellationStatus.pending,
        notificationStatus: { $bitsAllClear: parsedBit }
      },
      {
        $bit: {
          notificationStatus: { or: parsedBit }
        }
      },
      txOpts
    );
    return res.modifiedCount === 1;
  }

  async *iterateFinalizationCandidates(
    params: FinalizationScanParams
  ): AsyncGenerator<AccountCancellationDTO> {
    const readOpts = this.readOpts({ tx: params.tx, useReadReplica: params.useReadReplica });
    const filter =
      params.status === AccountCancellationStatus.pending
        ? {
            status: params.status,
            requestedAt: { $lt: PersistedDateSchema.parse(params.requestedBefore) }
          }
        : { status: AccountCancellationStatus.finalizing };

    // 沿用 (status, requestedAt) 索引和同一个 Mongo 游标，认领后记录移出 pending 也不会跳页。
    const cursor = this.model
      .find(filter, ACCOUNT_CANCELLATION_PROJECTION, readOpts)
      .sort({ requestedAt: 1 })
      .lean()
      .cursor({ batchSize: 100 });
    try {
      for await (const doc of cursor) {
        // 与列表读取一致，记录并跳过无效数据，继续处理后续申请。
        yield* this.parseList([doc]);
      }
    } finally {
      await cursor.close().catch(() => undefined);
    }
  }
}
