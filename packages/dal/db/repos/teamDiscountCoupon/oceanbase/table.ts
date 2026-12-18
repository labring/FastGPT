export const TeamDiscountCouponTableName = 'team_discount_coupons';

export type TeamDiscountCouponOceanBaseRow = {
  _id: string;
  team_id: string;
  type: string;
  start_time: Date | null;
  expired_time: Date | null;
  used_at: Date | null;
  create_time: Date | null;
};

export type TeamDiscountCouponDatabase = {
  team_discount_coupons: TeamDiscountCouponOceanBaseRow;
};

/**
 * TeamDiscountCoupon 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 与 MongoDB 集合一样不建已废弃的 `status` 脏列，保留 `(team_id, create_time, _id)` 复合索引（前缀 `fg_`）。
 */
export const TEAM_DISCOUNT_COUPON_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`team_discount_coupons\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`type\` VARCHAR(64) NOT NULL,
  \`start_time\` DATETIME(3) NULL,
  \`expired_time\` DATETIME(3) NULL,
  \`used_at\` DATETIME(3) NULL,
  \`create_time\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_tdc_team_create_id\` (\`team_id\`, \`create_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
