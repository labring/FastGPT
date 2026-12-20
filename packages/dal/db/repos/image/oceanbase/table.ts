export const ImageTableName = 'images';

export type ImageOceanBaseRow = {
  _id: string;
  team_id: string;
  related_id: Buffer | null;
  create_time: Date | null;
  expired_time: Date | null;
  binary: Buffer | null;
  metadata: unknown;
};

export type ImageDatabase = {
  images: ImageOceanBaseRow;
};

/**
 * Image 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - 提取 `related_id` 标量列（`VARBINARY(2048)`）承载团队级精确字节批量关联删除，避免尾空格碰撞与全表回扫 `metadata` JSON；
 * - 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义，托管索引以 `fg_` 命名。
 */
export const IMAGE_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`images\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`related_id\` VARBINARY(2048) NULL,
  \`create_time\` DATETIME(3) NULL,
  \`expired_time\` DATETIME(3) NULL,
  \`binary\` LONGBLOB NULL,
  \`metadata\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_images_expired_time\` (\`expired_time\`),
  KEY \`fg_images_team_related\` (\`team_id\`, \`related_id\`),
  KEY \`fg_images_create_time\` (\`create_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
