import { injectRepo } from '@fastgpt/dal/db/container';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { extractOceanBaseCreateTableNames } from '@fastgpt/dal/testing/schemaGuard';

export const HYBRID_AUTH_OCEANBASE_TABLES = [
  'account_cancellation',
  'team_member_groups',
  'team_group_members',
  'team_orgs',
  'team_org_members'
] as const;

export type HybridAuthDefaultGroupSeed = {
  _id: string;
  teamId: string;
  name: string;
};

/** 从 `coreOceanBaseDdls` 按精确表名筛选测试所需的 OceanBase 建表 DDL，缺失任意目标表时立即抛错。 */
export const selectCoreOceanBaseDdls = (tables: readonly string[]): string[] => {
  const tableSet = new Set(tables);
  const found = new Set<string>();
  const ddls = coreOceanBaseDdls.filter((ddl) => {
    const names = extractOceanBaseCreateTableNames(ddl);
    let matched = false;
    for (const name of names) {
      if (tableSet.has(name)) {
        found.add(name);
        matched = true;
      }
    }
    return matched;
  });
  const missing = tables.filter((table) => !found.has(table));
  if (missing.length > 0) {
    throw new Error(`Missing OceanBase DDLs in coreOceanBaseDdls: ${missing.join(', ')}`);
  }
  return ddls;
};

/**
 * 构造混库测试事务外鉴权预读专用的只读 OceanBase mock 执行器：
 * 严格仅放行 4 张鉴权表的 SELECT（默认组表返回本团队默认组行），任何写入或意外表查询均立即抛错。
 */
export const createHybridAuthReadOnlyMockExecutor = (defaultGroup?: HybridAuthDefaultGroupSeed) =>
  createMockOceanBaseKysely((query) => {
    const normalizedSql = query.sql.trim().toLowerCase();
    if (!normalizedSql.startsWith('select')) {
      throw new Error(`Unexpected OceanBase write during hybrid reject test: ${query.sql}`);
    }
    if (normalizedSql.includes('`account_cancellation`')) {
      return { rows: [] };
    }
    if (normalizedSql.includes('`team_group_members`')) {
      return { rows: [] };
    }
    if (normalizedSql.includes('`team_member_groups`')) {
      if (!defaultGroup) {
        throw new Error(`Unexpected team_member_groups read without default group: ${query.sql}`);
      }
      return {
        rows: [
          {
            _id: defaultGroup._id,
            team_id: defaultGroup.teamId,
            name: defaultGroup.name
          }
        ]
      };
    }
    if (normalizedSql.includes('`team_org_members`')) {
      return { rows: [] };
    }
    throw new Error(`Unexpected OceanBase read during hybrid reject test: ${query.sql}`);
  });

/** 确保当前运行库中的团队默认成员组存在，供混库鉴权夹具复用。 */
export const ensureHybridAuthDefaultGroup = (teamId: string) =>
  injectRepo(MemberGroupRepoToken).ensureDefaultGroup({ teamId });
