export const AgentSkillTableName = 'agent_skills' as const;
export const AgentSkillCategoryTableName = 'agent_skill_categories' as const;

export type AgentSkillOceanBaseRow = {
  _id: string;
  parent_id: string | null;
  type: string | null;
  inherit_permission: number | null;
  source: string | null;
  name: string | null;
  description: string | null;
  avatar: string | null;
  team_id: string | null;
  tmb_id: string | null;
  create_time: Date | null;
  update_time: Date | null;
  delete_time: Date | null;
  current_version_id: string | null;
  current_runtime_skills_json: unknown | null;
  creation_status: string | null;
  creation_error: string | null;
};

export type AgentSkillCategoryOceanBaseRow = {
  skill_id: string;
  category: string;
  position: number;
};

export type AgentSkillDatabase = {
  agent_skills: AgentSkillOceanBaseRow;
  agent_skill_categories: AgentSkillCategoryOceanBaseRow;
};

/**
 * AgentSkill 主表的 OceanBase（4.3+ / SeekDB MySQL 兼容模式）原生建表 DDL。
 *
 * - 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义，`DATETIME(3)` 保留毫秒精度；
 * - `type`/`creation_status`/`inherit_permission` 等列允许 `NULL` 以精确区分离散历史空值与显式枚举值
 *   （如 `listActive({ type: 'skill' })` 不命中 `NULL`，而后台待创建扫描显式匹配 `IS NULL`）；
 * - 托管索引均以 `fg_` 命名且控制在 63 ASCII 字节以内，覆盖目录树遍历、列表排序、软删清理与创建恢复扫表。
 */
export const AGENT_SKILL_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`agent_skills\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`parent_id\` VARCHAR(64) NULL,
  \`type\` VARCHAR(64) NULL,
  \`inherit_permission\` TINYINT(1) NULL DEFAULT 1,
  \`source\` VARCHAR(64) NULL,
  \`name\` MEDIUMTEXT NULL,
  \`description\` MEDIUMTEXT NULL,
  \`avatar\` MEDIUMTEXT NULL,
  \`team_id\` VARCHAR(24) NULL,
  \`tmb_id\` VARCHAR(64) NULL,
  \`create_time\` DATETIME(3) NULL,
  \`update_time\` DATETIME(3) NULL,
  \`delete_time\` DATETIME(3) NULL,
  \`current_version_id\` VARCHAR(24) NULL,
  \`current_runtime_skills_json\` JSON NULL,
  \`creation_status\` VARCHAR(64) NULL,
  \`creation_error\` MEDIUMTEXT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_as_team_parent_del\` (\`team_id\`, \`parent_id\`, \`delete_time\`, \`_id\`),
  KEY \`fg_as_src_team_ctime\` (\`source\`, \`team_id\`, \`create_time\`, \`_id\`),
  KEY \`fg_as_src_team_utime\` (\`source\`, \`team_id\`, \`update_time\`, \`_id\`),
  KEY \`fg_as_del_time\` (\`delete_time\`, \`_id\`),
  KEY \`fg_as_pending_create\` (\`creation_status\`, \`source\`, \`delete_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

/**
 * AgentSkill 分类 ER 子表 DDL（4-Signal 强关系拆表替代多值数组列）：
 * 通过 `(skill_id, position)` 联合主键保留原始顺序与重复元素，并建立 `fg_asc_cat_skill` 倒排索引支撑分类筛选。
 */
export const AGENT_SKILL_CATEGORY_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`agent_skill_categories\` (
  \`skill_id\` VARCHAR(24) NOT NULL,
  \`category\` VARCHAR(64) NOT NULL,
  \`position\` INT NOT NULL DEFAULT 0,
  PRIMARY KEY (\`skill_id\`, \`position\`),
  KEY \`fg_asc_cat_skill\` (\`category\`, \`skill_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
