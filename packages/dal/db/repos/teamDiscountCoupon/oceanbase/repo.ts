import { sql } from 'kysely';
import { DiscountCouponTypeEnum } from '@fastgpt/global/support/wallet/sub/discountCoupon/constants';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  TeamDiscountCouponReadSchema,
  type TeamDiscountCouponDTO,
  type TeamDiscountCouponRedeemResult,
  type TeamDiscountCouponRepository
} from '../repo.type';
import {
  TeamDiscountCouponTableName,
  type TeamDiscountCouponDatabase,
  type TeamDiscountCouponOceanBaseRow
} from './table';

/** 折扣券显式投影列。 */
const TEAM_DISCOUNT_COUPON_SELECT_COLUMNS = [
  '_id',
  'team_id',
  'type',
  'start_time',
  'expired_time',
  'used_at',
  'create_time'
] as const;

type TeamDiscountCouponSelectedRow = Pick<
  TeamDiscountCouponOceanBaseRow,
  (typeof TEAM_DISCOUNT_COUPON_SELECT_COLUMNS)[number]
>;

const KNOWN_DISCOUNT_COUPON_TYPES: string[] = Object.values(DiscountCouponTypeEnum);

/** TeamDiscountCoupon 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseTeamDiscountCouponRepository
  extends OceanBaseRepositoryBase<
    TeamDiscountCouponDatabase,
    typeof TeamDiscountCouponTableName,
    typeof TeamDiscountCouponReadSchema
  >
  implements TeamDiscountCouponRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: TeamDiscountCouponTableName,
      readSchema: TeamDiscountCouponReadSchema,
      runtime
    });
  }

  private mapRow(row: TeamDiscountCouponSelectedRow) {
    return {
      _id: row._id,
      teamId: row.team_id,
      type: row.type,
      startTime: row.start_time,
      expiredTime: row.expired_time,
      usedAt: row.used_at,
      createTime: row.create_time
    };
  }

  async findById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId?: string } & DbReadOptions): Promise<TeamDiscountCouponDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedTeamId === null) {
      return null;
    }

    let query = executor
      .selectFrom(TeamDiscountCouponTableName)
      .select(TEAM_DISCOUNT_COUPON_SELECT_COLUMNS)
      .where('_id', '=', normalizedId);

    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }

    const row = await query.limit(1).executeTakeFirst();
    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async listByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<TeamDiscountCouponDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(TeamDiscountCouponTableName)
      .select(TEAM_DISCOUNT_COUPON_SELECT_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .orderBy('create_time', 'desc')
      .orderBy('_id', 'desc')
      .execute();

    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async redeemIfActive({
    id,
    teamId,
    tx
  }: { id: string; teamId: string } & DbWriteOptions): Promise<TeamDiscountCouponRedeemResult> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return 'not_found';
    }

    const updateRes = await executor
      .updateTable(TeamDiscountCouponTableName)
      .set({
        used_at: sql<Date>`UTC_TIMESTAMP(3)`
      })
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('used_at', 'is', null)
      .where('type', 'in', KNOWN_DISCOUNT_COUPON_TYPES)
      .where('expired_time', 'is not', null)
      .where('expired_time', '>=', sql<Date>`UTC_TIMESTAMP(3)`)
      .where((eb) =>
        eb.or([eb('start_time', 'is', null), eb('start_time', '<=', sql<Date>`UTC_TIMESTAMP(3)`)])
      )
      .executeTakeFirst();

    if (Number(updateRes?.numUpdatedRows ?? 0n) === 1) {
      return 'redeemed';
    }

    const existing = await executor
      .selectFrom(TeamDiscountCouponTableName)
      .select('_id')
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .limit(1)
      .executeTakeFirst();

    return existing === undefined ? 'not_found' : 'unavailable';
  }

  async releaseUsedById({
    id,
    teamId,
    tx
  }: { id: string; teamId: string } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return false;
    }

    const res = await executor
      .updateTable(TeamDiscountCouponTableName)
      .set({ used_at: null })
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('used_at', 'is not', null)
      .executeTakeFirst();

    return Number(res?.numUpdatedRows ?? 0n) > 0;
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    const res = await executor
      .deleteFrom(TeamDiscountCouponTableName)
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirst();

    return Number(res?.numDeletedRows ?? 0n);
  }
}
