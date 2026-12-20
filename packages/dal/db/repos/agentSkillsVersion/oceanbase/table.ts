export const AgentSkillsVersionTableName = 'agent_skills_versions' as const;

export type AgentSkillsVersionOceanBaseRow = {
  _id: string;
  skill_id: string;
  tmb_id: string;
  version_name: string | null;
  storage_key: string;
  runtime_skills_json: unknown;
  import_source_json: unknown | null;
  created_at: Date;
};

export type AgentSkillsVersionDatabase = {
  agent_skills_versions: AgentSkillsVersionOceanBaseRow;
};

/**
 * AgentSkillsVersion 表的 OceanBase（4.3+ / SeekDB MySQL 兼容模式）原生建表 DDL。
 *
 * 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义，`DATETIME(3)` 保留毫秒精度，
 * `version_name` 选用 `MEDIUMTEXT NULL` 以容纳拷贝拼接或未设上限的版本名称并兼容历史空值；托管索引以 `fg_` 命名。
 */
export const AGENT_SKILLS_VERSION_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`agent_skills_versions\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`skill_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`version_name\` MEDIUMTEXT NULL,
  \`storage_key\` VARCHAR(1024) NOT NULL,
  \`runtime_skills_json\` JSON NULL,
  \`import_source_json\` JSON NULL,
  \`created_at\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_asv_skill_ctime_id\` (\`skill_id\`, \`created_at\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
