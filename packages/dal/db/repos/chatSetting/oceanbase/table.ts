import type { ColumnType, Selectable } from 'kysely';

export const ChatSettingTableName = 'chat_settings';
export const ChatSettingQuickAppTableName = 'chat_setting_quick_apps';

export type ChatSettingOceanBaseRow = {
  _id: string;
  team_id: string;
  app_id: string;
  enable_home: number | null;
  slogan: string | null;
  dialog_tips: string | null;
  selected_tools: ColumnType<unknown, string | null, string | null>;
  home_tab_title: string | null;
  wide_logo_url: string | null;
  square_logo_url: string | null;
  favourite_tags: ColumnType<unknown, string | null, string | null>;
};

export type ChatSettingSelectableRow = Selectable<ChatSettingOceanBaseRow>;

export type ChatSettingQuickAppOceanBaseRow = {
  _id: string;
  setting_id: string;
  app_id: string;
  seq: number;
};

export type ChatSettingDatabase = {
  chat_settings: ChatSettingOceanBaseRow;
  chat_setting_quick_apps: ChatSettingQuickAppOceanBaseRow;
};

/**
 * ChatSetting 主表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 显式声明 `utf8mb4_bin` 保持区分大小写等值语义；联合索引 `fg_cs_team_app` 同时覆盖按团队查询与按团队+应用定位。
 */
export const CHAT_SETTING_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`chat_settings\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`enable_home\` TINYINT(1) NULL DEFAULT 1,
  \`slogan\` TEXT NULL,
  \`dialog_tips\` TEXT NULL,
  \`selected_tools\` JSON NULL,
  \`home_tab_title\` VARCHAR(255) NULL,
  \`wide_logo_url\` TEXT NULL,
  \`square_logo_url\` TEXT NULL,
  \`favourite_tags\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_cs_team_app\` (\`team_id\`, \`app_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

/**
 * ChatSetting 快捷应用列表 ER 子表 DDL（保留 `quickAppIds` 顺序，支持跨团队批量移除已删除应用）。
 */
export const CHAT_SETTING_QUICK_APP_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`chat_setting_quick_apps\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`setting_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`seq\` INT NOT NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_csqa_setting_seq\` (\`setting_id\`, \`seq\`),
  KEY \`fg_csqa_app_setting\` (\`app_id\`, \`setting_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
