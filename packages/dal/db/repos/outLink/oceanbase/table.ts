import type { ColumnType, GeneratedAlways } from 'kysely';

export const OutLinkTableName = 'outlinks';

export type OutLinkOceanBaseRow = {
  _id: string;
  share_id: string;
  share_id_hash: GeneratedAlways<string>;
  team_id: string;
  tmb_id: string;
  app_id: string;
  type: string;
  name: string | null;
  usage_points: number | null;
  last_time: Date | null;
  show_running_status: number | null;
  show_skill_references: number | null;
  show_cite: number | null;
  show_full_text: number | null;
  can_download_source: number | null;
  show_whole_response: number | null;
  is_show_brand: number | null;
  allow_anonymous: number | null;
  limit_config: ColumnType<unknown, string | null, string | null>;
  app: ColumnType<unknown, string | null, string | null>;
  app_last_reported_at: Date | null;
  immediate_response: string | null;
  default_response: string | null;
  response_detail: number | null;
  show_node_status: number | null;
  show_raw_source: number | null;
  wecom_bot_id: string;
  wecom_bot_id_hash: GeneratedAlways<string>;
  wechat_is_online: number;
  wechat_token: string | null;
  wechat_base_url: string | null;
  wechat_login_time: string | null;
  wechat_binding_id: string | null;
  wechat_qr_attempt_id: string | null;
  wechat_sync_buf: string | null;
};

export type OutLinkDatabase = {
  outlinks: OutLinkOceanBaseRow;
};

/**
 * OutLink 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 建模依据：
 * - 多态渠道凭据 `app` 与访问限制 `limit_config` 保留 JSON 列；
 * - 企微智能机器人长连接 `botId` 抽离为非空确定性区分键 `wecom_bot_id`
 *   （非 `wecom_websocket` 填 `other:<_id>`、长连接缺失 `botId` 填 `wecom_empty`、实际值填 `wecom:<botId>`），
 *   避免 SQL `UNIQUE KEY` 的 `NULL != NULL` 放过重复空值，精确复刻 Mongo 局部唯一索引语义；
 * - 微信轮询与 CAS 状态热字段抽离为物理列 `wechat_*` 支撑按在线状态和主键范围扫描及无 JSON 解析 CAS 更新。
 */
export const OUT_LINK_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`outlinks\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`share_id\` MEDIUMTEXT NOT NULL,
  \`share_id_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`share_id\`, 256)) STORED NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`type\` VARCHAR(64) NOT NULL,
  \`name\` MEDIUMTEXT NULL,
  \`usage_points\` DOUBLE NULL,
  \`last_time\` DATETIME(3) NULL,
  \`show_running_status\` TINYINT(1) NULL,
  \`show_skill_references\` TINYINT(1) NULL,
  \`show_cite\` TINYINT(1) NULL,
  \`show_full_text\` TINYINT(1) NULL,
  \`can_download_source\` TINYINT(1) NULL,
  \`show_whole_response\` TINYINT(1) NULL,
  \`is_show_brand\` TINYINT(1) NULL,
  \`allow_anonymous\` TINYINT(1) NULL,
  \`limit_config\` JSON NULL,
  \`app\` JSON NULL,
  \`app_last_reported_at\` DATETIME(3) NULL,
  \`immediate_response\` MEDIUMTEXT NULL,
  \`default_response\` MEDIUMTEXT NULL,
  \`response_detail\` TINYINT(1) NULL,
  \`show_node_status\` TINYINT(1) NULL,
  \`show_raw_source\` TINYINT(1) NULL,
  \`wecom_bot_id\` MEDIUMTEXT NOT NULL,
  \`wecom_bot_id_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`wecom_bot_id\`, 256)) STORED NOT NULL,
  \`wechat_is_online\` TINYINT(1) NOT NULL DEFAULT 0,
  \`wechat_token\` MEDIUMTEXT NULL,
  \`wechat_base_url\` MEDIUMTEXT NULL,
  \`wechat_login_time\` MEDIUMTEXT NULL,
  \`wechat_binding_id\` MEDIUMTEXT NULL,
  \`wechat_qr_attempt_id\` MEDIUMTEXT NULL,
  \`wechat_sync_buf\` MEDIUMTEXT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_outlinks_share_id\` (\`share_id_hash\`),
  KEY \`fg_outlinks_team_tmb_app\` (\`team_id\`, \`tmb_id\`, \`app_id\`),
  KEY \`fg_outlinks_team_app_type\` (\`team_id\`, \`app_id\`, \`type\`),
  KEY \`fg_outlinks_app_type\` (\`app_id\`, \`type\`, \`_id\`),
  UNIQUE KEY \`fg_outlinks_wecom_bot_hash\` (\`wecom_bot_id_hash\`),
  KEY \`fg_outlinks_wechat_online\` (\`type\`, \`wechat_is_online\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
