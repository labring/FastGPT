import { sql, type InsertObject } from 'kysely';
import type z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  OceanBaseRepositoryBase
} from '../../../oceanbase/base';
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
  TeamSubCouponTableName,
  type TeamSubCouponDatabase,
  type TeamSubCouponOceanBaseRow
} from './table';

const DEFAULT_SUB_COUPON_EXPIRE_MS = 7 * 24 * 60 * 60 * 1000;

type CreateTeamSubCouponSubWriteOutput = z.output<typeof CreateTeamSubCouponSubWriteSchema>;

const parseJsonValue = (raw: unknown): unknown => {
  if (raw === null || raw === undefined) {
    return undefined;
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
};

const buildSubDoc = (sub: CreateTeamSubCouponSubWriteOutput) => ({
  type: sub.type,
  durationDay: sub.durationDay,
  ...(sub.level !== undefined ? { level: sub.level } : {}),
  ...(sub.extraDatasetSize !== undefined ? { extraDatasetSize: sub.extraDatasetSize } : {}),
  ...(sub.totalPoints !== undefined ? { totalPoints: sub.totalPoints } : {}),
  ...(sub.customConfig !== undefined ? { customConfig: sub.customConfig } : {})
});

/** TeamSubCoupon 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseTeamSubCouponRepository
  extends OceanBaseRepositoryBase<
    TeamSubCouponDatabase,
    typeof TeamSubCouponTableName,
    typeof TeamSubCouponReadSchema
  >
  implements TeamSubCouponRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: TeamSubCouponTableName,
      readSchema: TeamSubCouponReadSchema,
      runtime
    });
  }

  private mapRow(row: TeamSubCouponOceanBaseRow) {
    return {
      _id: row._id,
      key: row.coupon_key,
      type: row.type,
      price: row.price,
      paidAmount: row.paid_amount,
      transactionId: row.transaction_id,
      description: row.description,
      subscriptions: parseJsonValue(row.subscriptions_json),
      createdAt: row.created_at,
      redeemedAt: row.redeemed_at,
      redeemedTeamId: row.redeemed_team_id,
      expiredAt: row.expired_at
    };
  }

  async findByKey({
    key,
    tx,
    useReadReplica
  }: { key: string } & DbReadOptions): Promise<TeamSubCouponDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    if (key.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamSubCouponTableName)
      .selectAll()
      .where('coupon_key', '=', key)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async listActive({ tx, useReadReplica }: DbReadOptions = {}): Promise<
    TeamSubCouponActiveListItemDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });

    const rows = await executor
      .selectFrom(TeamSubCouponTableName)
      .select(['coupon_key', 'subscriptions_json', 'expired_at'])
      .where('redeemed_at', 'is', null)
      .where('expired_at', 'is not', null)
      .where('expired_at', '>', sql<Date>`UTC_TIMESTAMP(3)`)
      .orderBy('expired_at', 'asc')
      .orderBy('_id', 'asc')
      .execute();

    return this.parseList(
      rows.map((row) => ({
        key: row.coupon_key,
        subscriptions: parseJsonValue(row.subscriptions_json),
        expiredAt: row.expired_at
      })),
      TeamSubCouponActiveListItemReadSchema
    );
  }

  async createMany({
    items,
    tx
  }: { items: readonly CreateTeamSubCouponWriteInput[] } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    if (items.length === 0) {
      return 0;
    }

    const now = new Date();
    const rows: InsertObject<TeamSubCouponDatabase, typeof TeamSubCouponTableName>[] = items.map(
      (item) => {
        const parsed = CreateTeamSubCouponWriteSchema.parse(item);
        const createdAt = parsed.createdAt ?? now;
        const expiredAt =
          parsed.expiredAt ?? new Date(now.getTime() + DEFAULT_SUB_COUPON_EXPIRE_MS);

        return {
          _id: parsed._id ?? createEntityId(),
          coupon_key: parsed.key,
          type: parsed.type,
          price: parsed.price ?? null,
          paid_amount: parsed.paidAmount ?? null,
          transaction_id: parsed.transactionId ?? null,
          description: parsed.description ?? null,
          subscriptions_json: JSON.stringify(parsed.subscriptions.map(buildSubDoc)),
          created_at: createdAt,
          redeemed_at: parsed.redeemedAt ?? null,
          redeemed_team_id: parsed.redeemedTeamId ?? null,
          expired_at: expiredAt
        };
      }
    );

    let totalInserted = 0;
    for (const chunk of this.chunkBatch(rows, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const result = await this.withUniqueConflict(
        () => executor.insertInto(TeamSubCouponTableName).values(chunk).executeTakeFirst(),
        {
          table: TeamSubCouponTableName,
          constraint: 'fg_tsc_key'
        }
      );
      totalInserted += Number(result?.numInsertedOrUpdatedRows ?? 0n);
    }
    return totalInserted;
  }

  async markRedeemedByKey({
    key,
    teamId,
    tx
  }: { key: string; teamId: string } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (key.length === 0 || normalizedTeamId === null) {
      return false;
    }

    const res = await executor
      .updateTable(TeamSubCouponTableName)
      .set({
        redeemed_at: sql<Date>`UTC_TIMESTAMP(3)`,
        redeemed_team_id: normalizedTeamId
      })
      .where('coupon_key', '=', key)
      .where('redeemed_at', 'is', null)
      .where((eb) =>
        eb.or([eb('expired_at', 'is', null), eb('expired_at', '>', sql<Date>`UTC_TIMESTAMP(3)`)])
      )
      .executeTakeFirst();

    return Number(res?.numUpdatedRows ?? 0n) === 1;
  }

  async disableByKeys({ keys, tx }: { keys: readonly string[] } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const uniqueKeys = dedupeNonEmptyStrings(keys);
    if (uniqueKeys.length === 0) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(uniqueKeys)) {
      const res = await executor
        .updateTable(TeamSubCouponTableName)
        .set({
          expired_at: sql<Date>`UTC_TIMESTAMP(3)`
        })
        .where('coupon_key', 'in', chunk)
        .executeTakeFirst();
      modified += Number(res?.numUpdatedRows ?? 0n);
    }
    return modified;
  }
}
