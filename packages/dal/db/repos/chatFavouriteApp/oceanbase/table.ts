import type { Generated } from 'kysely';

export const ChatFavouriteAppTableName = 'chat_favourite_apps';
export const ChatFavouriteAppTagTableName = 'chat_favourite_app_tags';

export type ChatFavouriteAppOceanBaseRow = {
  _id: string;
  team_id: string;
  app_id: string;
  order: number | null;
};

export type ChatFavouriteAppTagOceanBaseRow = {
  _id: string;
  favourite_app_id: string;
  tag_id: string;
  tag_id_hash: Generated<string>;
  seq: number;
};

export type ChatFavouriteAppDatabase = {
  chat_favourite_apps: ChatFavouriteAppOceanBaseRow;
  chat_favourite_app_tags: ChatFavouriteAppTagOceanBaseRow;
};

/**
 * ChatFavouriteApp 主表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 显式声明 `utf8mb4_bin` 保持区分大小写等值语义；唯一键 `fg_cfa_team_app` 同时支撑按团队查询与原子 `ON DUPLICATE KEY UPDATE`。
 */
export const CHAT_FAVOURITE_APP_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`chat_favourite_apps\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`order\` DOUBLE NULL DEFAULT 10000000,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_cfa_team_app\` (\`team_id\`, \`app_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

/**
 * ChatFavouriteApp 精选标签 ER 子表 DDL（使用 `TEXT` + 生成列 `tag_id_hash` 支持任意长度标签过滤与数组保序）。
 */
export const CHAT_FAVOURITE_APP_TAG_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`chat_favourite_app_tags\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`favourite_app_id\` VARCHAR(24) NOT NULL,
  \`tag_id\` TEXT NOT NULL,
  \`tag_id_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`tag_id\`, 256)) STORED,
  \`seq\` INT NOT NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_cfat_fav_seq\` (\`favourite_app_id\`, \`seq\`),
  KEY \`fg_cfat_tag_hash_fav\` (\`tag_id_hash\`, \`favourite_app_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
