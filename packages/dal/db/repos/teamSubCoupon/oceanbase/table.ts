import type { GeneratedAlways } from 'kysely';

export const TeamSubCouponTableName = 'team_sub_coupons';

export type TeamSubCouponOceanBaseRow = {
  _id: string;
  coupon_key: string;
  coupon_key_sha256: GeneratedAlways<string>;
  type: string | null;
  price: number | null;
  paid_amount: number | null;
  transaction_id: string | null;
  description: string | null;
  subscriptions_json: unknown;
  created_at: Date | null;
  redeemed_at: Date | null;
  redeemed_team_id: string | null;
  expired_at: Date | null;
  explicit_null_mask: string | number;
};

export type TeamSubCouponDatabase = {
  team_sub_coupons: TeamSubCouponOceanBaseRow;
};

/**
 * TeamSubCoupon 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 将 Mongo `key` 字段映射为非保留字物理列 `coupon_key`（`MEDIUMTEXT` 无长度截断），
 * 通过生成存储列 `coupon_key_sha256`（SHA-256）承载按原始字节区分尾空格的唯一索引 `fg_tsc_key`，
 * 配置活跃兑换码扫描索引 `fg_tsc_redeemed_expired_id`，显式使用 `utf8mb4_bin` 排序。
 */
export const TEAM_SUB_COUPON_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`team_sub_coupons\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`coupon_key\` MEDIUMTEXT NOT NULL,
  \`coupon_key_sha256\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`coupon_key\`, 256)) STORED NOT NULL,
  \`type\` VARCHAR(64) NULL,
  \`price\` DOUBLE NULL,
  \`paid_amount\` DOUBLE NULL,
  \`transaction_id\` MEDIUMTEXT NULL,
  \`description\` MEDIUMTEXT NULL,
  \`subscriptions_json\` JSON NOT NULL,
  \`created_at\` DATETIME(3) NULL,
  \`redeemed_at\` DATETIME(3) NULL,
  \`redeemed_team_id\` VARCHAR(24) NULL,
  \`expired_at\` DATETIME(3) NULL,
  \`explicit_null_mask\` BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_tsc_key\` (\`coupon_key_sha256\`),
  KEY \`fg_tsc_redeemed_expired_id\` (\`redeemed_at\`, \`expired_at\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
