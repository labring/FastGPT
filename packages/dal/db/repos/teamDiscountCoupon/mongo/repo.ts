import type { FilterQuery } from 'mongoose';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateTeamDiscountCouponWriteSchema,
  TeamDiscountCouponReadSchema,
  type CreateTeamDiscountCouponWriteInput,
  type TeamDiscountCouponDTO,
  type TeamDiscountCouponRedeemResult,
  type TeamDiscountCouponRepository
} from '../repo.type';
import { teamDiscountCouponMongoCollection, type TeamDiscountCouponMongoDoc } from './schema';

const TEAM_DISCOUNT_COUPON_PROJECTION = {
  _id: 1,
  teamId: 1,
  type: 1,
  startTime: 1,
  expiredTime: 1,
  usedAt: 1,
  createTime: 1
} as const;

const TEAM_DISCOUNT_COUPON_ID_PROJECTION = {
  _id: 1
} as const;

/** 团队折扣券仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoTeamDiscountCouponRepository
  extends MongoRepositoryBase<TeamDiscountCouponMongoDoc, typeof TeamDiscountCouponReadSchema>
  implements TeamDiscountCouponRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: teamDiscountCouponMongoCollection,
      readSchema: TeamDiscountCouponReadSchema,
      runtime
    });
  }

  async findById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId?: string } & DbReadOptions): Promise<TeamDiscountCouponDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const couponOid = this.tryOid(id);
    if (couponOid === null) {
      return null;
    }
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: couponOid,
          ...(teamOid !== undefined ? { teamId: teamOid } : {})
        },
        TEAM_DISCOUNT_COUPON_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc);
  }

  async listByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<TeamDiscountCouponDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const docs = await this.model
      .find({ teamId: teamOid }, TEAM_DISCOUNT_COUPON_PROJECTION, {
        ...readOpts,
        sort: { createTime: -1, _id: -1 }
      })
      .lean();
    return this.parseList(docs);
  }

  async create({
    data,
    tx
  }: {
    data: CreateTeamDiscountCouponWriteInput;
  } & DbWriteOptions): Promise<TeamDiscountCouponDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateTeamDiscountCouponWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();

    return this.createOne({
      doc: {
        _id: this.oid(id),
        teamId: this.oid(parsed.teamId),
        type: parsed.type,
        ...(parsed.startTime !== undefined ? { startTime: parsed.startTime } : {}),
        expiredTime: parsed.expiredTime,
        ...(parsed.usedAt !== undefined ? { usedAt: parsed.usedAt } : {}),
        createTime: parsed.createTime ?? new Date()
      },
      txOpts
    });
  }

  async redeemIfActive({
    id,
    teamId,
    tx
  }: { id: string; teamId?: string } & DbWriteOptions): Promise<TeamDiscountCouponRedeemResult> {
    const txOpts = this.txOpts(tx);
    const couponOid = this.tryOid(id);
    if (couponOid === null) {
      return 'not_found';
    }
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return 'not_found';
    }

    const baseFilter: FilterQuery<TeamDiscountCouponMongoDoc> = {
      _id: couponOid,
      ...(teamOid !== undefined ? { teamId: teamOid } : {})
    };

    // 单次原子 CAS 核销：以数据库服务端 $$NOW 同时校验未核销（兼容缺失与 null）、
    // 未过期且已到生效时间，并约束日期 BSON 类型，防止并发双花与跨宿主机时钟偏差。
    const updateRes = await this.model.updateOne(
      {
        ...baseFilter,
        usedAt: null,
        $expr: {
          $and: [
            { $eq: [{ $type: '$expiredTime' }, 'date'] },
            { $gte: ['$expiredTime', '$$NOW'] },
            {
              $or: [
                { $in: [{ $type: '$startTime' }, ['missing', 'null']] },
                {
                  $and: [
                    { $eq: [{ $type: '$startTime' }, 'date'] },
                    { $lte: ['$startTime', '$$NOW'] }
                  ]
                }
              ]
            }
          ]
        }
      },
      [{ $set: { usedAt: '$$NOW' } }],
      txOpts
    );
    if ((updateRes.modifiedCount ?? 0) === 1) {
      return 'redeemed';
    }

    // 未命中时仅投影 _id 区分“不存在”与“不可用”，避免无关历史脏字段触发写后解析异常。
    const existing = await this.model
      .findOne(baseFilter, TEAM_DISCOUNT_COUPON_ID_PROJECTION, txOpts)
      .lean();
    return existing === null ? 'not_found' : 'unavailable';
  }

  async releaseUsedById({
    id,
    teamId,
    tx
  }: { id: string; teamId?: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const couponOid = this.tryOid(id);
    if (couponOid === null) {
      return false;
    }
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        _id: couponOid,
        ...(teamOid !== undefined ? { teamId: teamOid } : {}),
        usedAt: { $ne: null }
      },
      {
        $unset: { usedAt: 1 }
      },
      txOpts
    );
    return (res.modifiedCount ?? 0) > 0;
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    return this.deleteManyCount({ teamId: teamOid }, txOpts);
  }
}
