import type z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter } from '../../../mongo/query';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateTeamSubCouponWriteSchema,
  TeamSubCouponActiveListItemReadSchema,
  TeamSubCouponReadSchema,
  type CreateTeamSubCouponSubWriteSchema,
  type CreateTeamSubCouponWriteInput,
  type TeamSubCouponActiveListItemDTO,
  type TeamSubCouponDTO,
  type TeamSubCouponRepository
} from '../repo.type';
import {
  DEFAULT_TEAM_SUB_COUPON_EXPIRE_MS,
  teamSubCouponMongoCollection,
  type TeamSubCouponMongoDoc
} from './schema';

type CreateTeamSubCouponSubWriteOutput = z.output<typeof CreateTeamSubCouponSubWriteSchema>;

const TEAM_SUB_COUPON_PROJECTION = {
  _id: 1,
  key: 1,
  type: 1,
  price: 1,
  paidAmount: 1,
  transactionId: 1,
  description: 1,
  subscriptions: 1,
  createdAt: 1,
  redeemedAt: 1,
  redeemedTeamId: 1,
  expiredAt: 1
} as const;

const TEAM_SUB_COUPON_ACTIVE_LIST_PROJECTION = {
  _id: 1,
  key: 1,
  subscriptions: 1,
  expiredAt: 1
} as const;

/** 团队兑换码仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoTeamSubCouponRepository
  extends MongoRepositoryBase<TeamSubCouponMongoDoc, typeof TeamSubCouponReadSchema>
  implements TeamSubCouponRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: teamSubCouponMongoCollection,
      readSchema: TeamSubCouponReadSchema,
      runtime
    });
  }

  async findByKey({
    key,
    tx,
    useReadReplica
  }: { key: string } & DbReadOptions): Promise<TeamSubCouponDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (key.length === 0) {
      return null;
    }

    const doc = await this.model.findOne({ key }, TEAM_SUB_COUPON_PROJECTION, readOpts).lean();
    return this.parseNullable(doc);
  }

  async listActive({ tx, useReadReplica }: DbReadOptions = {}): Promise<
    TeamSubCouponActiveListItemDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    // 以数据库服务端权威时钟判定未过期，结合 redeemedAt: null（同时覆盖缺失与显式 null）命中 fg_tsc_redeemed_expired_id。
    const serverNow = await this.getServerTime();

    const docs = await this.model
      .find(
        {
          redeemedAt: null,
          expiredAt: { $gt: serverNow }
        },
        TEAM_SUB_COUPON_ACTIVE_LIST_PROJECTION,
        {
          ...readOpts,
          sort: { expiredAt: 1, _id: 1 }
        }
      )
      .lean();
    return this.parseList(docs, TeamSubCouponActiveListItemReadSchema);
  }

  async createMany({
    items,
    tx
  }: { items: readonly CreateTeamSubCouponWriteInput[] } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return 0;
    }

    const buildSubDoc = (sub: CreateTeamSubCouponSubWriteOutput): Record<string, unknown> => ({
      type: sub.type,
      durationDay: sub.durationDay,
      ...(sub.level !== undefined ? { level: sub.level } : {}),
      ...(sub.extraDatasetSize !== undefined ? { extraDatasetSize: sub.extraDatasetSize } : {}),
      ...(sub.totalPoints !== undefined ? { totalPoints: sub.totalPoints } : {}),
      ...(sub.customConfig !== undefined ? { customConfig: sub.customConfig } : {})
    });

    const now = new Date();
    const docs = items.map((item) => {
      const parsed = CreateTeamSubCouponWriteSchema.parse(item);
      const createdAt = parsed.createdAt ?? now;
      const expiredAt =
        parsed.expiredAt ?? new Date(now.getTime() + DEFAULT_TEAM_SUB_COUPON_EXPIRE_MS);

      return {
        _id: this.oid(parsed._id ?? createEntityId()),
        key: parsed.key,
        type: parsed.type,
        ...(parsed.price !== undefined ? { price: parsed.price } : {}),
        ...(parsed.paidAmount !== undefined ? { paidAmount: parsed.paidAmount } : {}),
        ...(parsed.transactionId !== undefined ? { transactionId: parsed.transactionId } : {}),
        ...(parsed.description !== undefined ? { description: parsed.description } : {}),
        subscriptions: parsed.subscriptions.map(buildSubDoc),
        createdAt,
        ...(parsed.redeemedAt !== undefined ? { redeemedAt: parsed.redeemedAt } : {}),
        ...(parsed.redeemedTeamId !== undefined
          ? { redeemedTeamId: this.oid(parsed.redeemedTeamId) }
          : {}),
        expiredAt
      };
    });

    return this.insertChunkedCount({ docs, txOpts });
  }

  async markRedeemedByKey({
    key,
    teamId,
    tx
  }: { key: string; teamId: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (key.length === 0 || teamOid === null) {
      return false;
    }

    // 原子 CAS 核销：以数据库服务端 $$NOW 校验未兑换（兼容缺失与 null）且未过期（或无过期时间），
    // 并返回窄布尔值避免写后整行 DTO 解析阻断账务事务。
    const res = await this.model.updateOne(
      {
        key,
        redeemedAt: null,
        $expr: {
          $or: [
            { $in: [{ $type: '$expiredAt' }, ['missing', 'null']] },
            {
              $and: [{ $eq: [{ $type: '$expiredAt' }, 'date'] }, { $gt: ['$expiredAt', '$$NOW'] }]
            }
          ]
        }
      },
      [
        {
          $set: {
            redeemedAt: '$$NOW',
            redeemedTeamId: teamOid
          }
        }
      ],
      txOpts
    );
    return (res.modifiedCount ?? 0) === 1;
  }

  async disableByKeys({ keys, tx }: { keys: readonly string[] } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const uniqueKeys = dedupeNonEmptyStrings(keys);
    if (uniqueKeys.length === 0) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(uniqueKeys)) {
      // 使用数据库服务端 $$NOW 置过期，与 listActive / markRedeemedByKey 共享同一时钟基线。
      const res = await this.model.updateMany(
        { key: buildEqOrInFilter(chunk) },
        [{ $set: { expiredAt: '$$NOW' } }],
        txOpts
      );
      modified += res.modifiedCount ?? 0;
    }
    return modified;
  }
}
