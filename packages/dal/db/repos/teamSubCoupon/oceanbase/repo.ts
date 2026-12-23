import { sql } from 'kysely';
import type z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import {
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  sqlBinaryEq,
  sqlBinaryIn,
  sqlBitmaskClear,
  sqlBitmaskHasNone,
  sqlOceanBaseJson,
  sqlOceanBaseNullableUtf8Bin,
  sqlOceanBaseUtf8Bin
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

/** 兑换码详情显式投影列（排除内部 `explicit_null_mask`）。 */
const TEAM_SUB_COUPON_SELECT_COLUMNS = [
  '_id',
  'coupon_key',
  'type',
  'price',
  'paid_amount',
  'transaction_id',
  'description',
  'subscriptions_json',
  'created_at',
  'redeemed_at',
  'redeemed_team_id',
  'expired_at'
] as const;

type TeamSubCouponSelectedRow = Pick<
  TeamSubCouponOceanBaseRow,
  (typeof TEAM_SUB_COUPON_SELECT_COLUMNS)[number]
>;

/** 区分缺失 `redeemedAt`（bit=0）与历史显式 `null`（bit=1）：列表排除显式 null，核销兼容 null。 */
const TEAM_SUB_COUPON_NULL_MASK_BITS = {
  redeemedAt: 1 << 0
} as const;

type CreateTeamSubCouponSubWriteOutput = z.output<typeof CreateTeamSubCouponSubWriteSchema>;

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

  private mapRow(row: TeamSubCouponSelectedRow) {
    return {
      _id: row._id,
      key: row.coupon_key,
      type: row.type,
      price: row.price,
      paidAmount: row.paid_amount,
      transactionId: row.transaction_id,
      description: row.description,
      subscriptions: parseOceanBaseJsonColumn(row.subscriptions_json),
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
      .select(TEAM_SUB_COUPON_SELECT_COLUMNS)
      // 先走 coupon_key_sha256 命中 fg_tsc_key 唯一索引，再用原始字节等值防哈希碰撞并拒绝 PAD SPACE 尾空格误匹配。
      .where('coupon_key_sha256', '=', hashStr(key))
      .where(sqlBinaryEq('coupon_key', key))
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
      // 管理端列表对齐 Mongo `{ redeemedAt: { $exists: false } }`：排除显式 null 历史券。
      .where(sqlBitmaskHasNone('explicit_null_mask', TEAM_SUB_COUPON_NULL_MASK_BITS.redeemedAt))
      .where('expired_at', 'is not', null)
      .where('expired_at', '>', sql<Date>`UTC_TIMESTAMP(3)`)
      .orderBy('expired_at', 'asc')
      .orderBy('_id', 'asc')
      .execute();

    return this.parseList(
      rows.map((row) => ({
        key: row.coupon_key,
        subscriptions: parseOceanBaseJsonColumn(row.subscriptions_json),
        expiredAt: row.expired_at
      })),
      TeamSubCouponActiveListItemReadSchema
    );
  }

  async createMany({
    items,
    tx
  }: { items: readonly CreateTeamSubCouponWriteInput[] } & DbWriteOptions): Promise<number> {
    // 由 insertChunked 首行绑定唯一执行器后再惰性校验构行，确保外方言 tx 优先拒绝且仅解析会话一次。
    return this.insertChunked({
      tx,
      constraint: 'fg_tsc_key',
      rows: () => {
        if (items.length === 0) {
          return [];
        }
        const now = new Date();
        return items.map((item) => {
          const parsed = CreateTeamSubCouponWriteSchema.parse(item);
          const createdAt = parsed.createdAt ?? now;
          const expiredAt =
            parsed.expiredAt ?? new Date(now.getTime() + DEFAULT_SUB_COUPON_EXPIRE_MS);

          return {
            _id: parsed._id ?? createEntityId(),
            coupon_key: sqlOceanBaseUtf8Bin(parsed.key),
            type: parsed.type,
            price: parsed.price ?? null,
            paid_amount: parsed.paidAmount ?? null,
            transaction_id: sqlOceanBaseNullableUtf8Bin(parsed.transactionId ?? null),
            description: sqlOceanBaseNullableUtf8Bin(parsed.description ?? null),
            subscriptions_json: sqlOceanBaseJson(parsed.subscriptions.map(buildSubDoc)),
            created_at: createdAt,
            redeemed_at: parsed.redeemedAt ?? null,
            redeemed_team_id: parsed.redeemedTeamId ?? null,
            expired_at: expiredAt,
            explicit_null_mask: 0
          };
        });
      }
    });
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
        redeemed_team_id: normalizedTeamId,
        explicit_null_mask: sqlBitmaskClear(
          'explicit_null_mask',
          TEAM_SUB_COUPON_NULL_MASK_BITS.redeemedAt
        )
      })
      .where('coupon_key_sha256', '=', hashStr(key))
      .where(sqlBinaryEq('coupon_key', key))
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
    // 每键绑定哈希与原始字节两个参数，按 500 分片保持单条 SQL <= 1,000 参数。
    for (const chunk of this.chunkBatch(uniqueKeys, 500)) {
      const res = await executor
        .updateTable(TeamSubCouponTableName)
        .set({
          expired_at: sql<Date>`UTC_TIMESTAMP(3)`
        })
        .where(
          'coupon_key_sha256',
          'in',
          chunk.map((item) => hashStr(item))
        )
        .where(sqlBinaryIn('coupon_key', chunk))
        .executeTakeFirst();
      modified += Number(res?.numUpdatedRows ?? 0n);
    }
    return modified;
  }
}
