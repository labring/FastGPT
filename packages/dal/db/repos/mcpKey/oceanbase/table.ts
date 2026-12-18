export const McpKeyTableName = 'mcp_keys';
export const McpKeyAppTableName = 'mcp_key_apps';

export type McpKeyOceanBaseRow = {
  _id: string;
  name: string;
  key: string;
  team_id: string;
  tmb_id: string;
  auth_proxy: number | null;
};

export type McpKeyAppOceanBaseRow = {
  _id: string;
  mcp_key_id: string;
  app_id: string;
  seq: number;
  app_name: string | null;
  tool_name: string | null;
  description: string | null;
};

export type McpKeyDatabase = {
  mcp_keys: McpKeyOceanBaseRow;
  mcp_key_apps: McpKeyAppOceanBaseRow;
};

/**
 * McpKey 主表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 显式声明 `utf8mb4_bin` 保持区分大小写等值语义，保留 `key` 唯一键与成员/团队倒序列表覆盖索引。
 */
export const MCP_KEY_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`mcp_keys\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`name\` VARCHAR(255) NOT NULL,
  \`key\` VARCHAR(255) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`auth_proxy\` TINYINT(1) NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_mcp_keys_key\` (\`key\`),
  KEY \`fg_mcp_keys_team_tmb_id\` (\`team_id\`, \`tmb_id\`, \`_id\`),
  KEY \`fg_mcp_keys_team_id\` (\`team_id\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

/**
 * McpKey 绑定应用 ER 子表 DDL（支持单 Key 绑定同应用多个工具实例并保持顺序与团队清理语义）。
 */
export const MCP_KEY_APP_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`mcp_key_apps\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`mcp_key_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`seq\` INT NOT NULL DEFAULT 0,
  \`app_name\` VARCHAR(255) NULL,
  \`tool_name\` VARCHAR(255) NULL,
  \`description\` TEXT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_mka_key_seq\` (\`mcp_key_id\`, \`seq\`),
  KEY \`fg_mka_app_key\` (\`app_id\`, \`mcp_key_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
