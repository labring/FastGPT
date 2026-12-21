import { injectRepo } from '@fastgpt/dal/db/container';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import type { DbTransactionRunner } from '@fastgpt/dal/db/types';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { extractOceanBaseCreateTableNames } from '@fastgpt/dal/testing/schemaGuard';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { connectionMongo } from '@fastgpt/service/common/mongo';

export const HYBRID_AUTH_OCEANBASE_TABLES = [
  'resource_permissions',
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

export type SeededPermissionRow = {
  _id: string;
  team_id: string;
  resource_type: string;
  resource_id: string;
  resource_id_is_null?: number;
  resource_name: string;
  collaborator_type: string;
  collaborator_id: string;
  permission: number;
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
 * 严格仅放行 5 张鉴权表的 SELECT（默认组表返回本团队默认组行，权限表返回传入的种子行），任何写入或意外表查询均立即抛错。
 */
export const createHybridAuthReadOnlyMockExecutor = (
  defaultGroup?: HybridAuthDefaultGroupSeed,
  seededPermissionRows: SeededPermissionRow[] = []
) =>
  createMockOceanBaseKysely((query) => {
    const normalizedSql = query.sql.trim().toLowerCase();
    if (!normalizedSql.startsWith('select')) {
      throw new Error(`Unexpected OceanBase write during hybrid reject test: ${query.sql}`);
    }
    if (normalizedSql.includes('`resource_permissions`')) {
      return { rows: seededPermissionRows };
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

/** 关闭当前数据库运行时并恢复默认 MongoDB 运行态。 */
export const restoreMongoRuntime = async (): Promise<void> => {
  await closeDbRuntime();
  configureDalRuntime({ dialect: 'mongo' });
};

/** 构造团队级权限行；传入真实 `oceanBaseUrl` 时同步写入 OceanBase `resource_permissions` 表。 */
export const seedOceanBaseTeamPermissionRow = async ({
  teamId,
  tmbId,
  permission,
  oceanBaseUrl
}: {
  teamId: string;
  tmbId: string;
  permission: number;
  oceanBaseUrl?: string;
}): Promise<SeededPermissionRow> => {
  const row: SeededPermissionRow = {
    _id: createEntityId(),
    team_id: String(teamId),
    resource_type: PerResourceTypeEnum.team,
    resource_id: '',
    resource_id_is_null: 0,
    resource_name: '',
    collaborator_type: 'tmb',
    collaborator_id: String(tmbId),
    permission
  };
  if (oceanBaseUrl) {
    await closeDbRuntime();
    try {
      configureDalRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: oceanBaseUrl,
        requireLegacyMongo: true
      });
      await dalTransaction.runInTransaction(
        (tx) =>
          injectRepo(ResourcePermissionRepoToken).replaceTeam({
            teamId: row.team_id,
            collaborators: [{ tmbId: row.collaborator_id, permission: row.permission }],
            tx
          }),
        { repos: [ResourcePermissionRepoToken] }
      );
    } finally {
      await restoreMongoRuntime();
    }
  }
  return row;
};

/** 在 OceanBase + `fallbackMongo` 混合运行时下执行回调，并在退出时确定恢复 Mongo 运行态。 */
export const withHybridOceanBaseMongoRuntime = async (
  fn: () => Promise<void>,
  options?: {
    oceanBaseUrl?: string;
    seededPermissionRows?: SeededPermissionRow[];
    authTeamId?: string;
    defaultGroup?: HybridAuthDefaultGroupSeed;
    transactionRunner?: DbTransactionRunner;
  }
): Promise<void> => {
  const mockDefaultGroup =
    !options?.oceanBaseUrl && !options?.defaultGroup && options?.authTeamId
      ? await ensureHybridAuthDefaultGroup(options.authTeamId)
      : options?.defaultGroup;
  await closeDbRuntime();
  try {
    if (options?.oceanBaseUrl) {
      configureDalRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: options.oceanBaseUrl,
        requireLegacyMongo: true,
        ...(options.transactionRunner ? { transactionRunner: options.transactionRunner } : {})
      });
      if (options.authTeamId) {
        await ensureHybridAuthDefaultGroup(options.authTeamId);
      }
    } else {
      const readOnlyMockOb = createHybridAuthReadOnlyMockExecutor(
        mockDefaultGroup,
        options?.seededPermissionRows ?? []
      );
      const mongoDeps = createMongoRuntimeDeps({ getMainClient: () => connectionMongo });
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_hybrid_boundary',
        oceanBaseExecutorResolver: () => readOnlyMockOb.db,
        transactionRunner:
          options?.transactionRunner ??
          (async ({ execute }) => execute({ engine: 'oceanbase-hybrid' })),
        fallbackMongo: {
          mainWriteUrl: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/fastgpt',
          mongoModelBinder: mongoDeps.mongoModelBinder,
          transactionRunner: mongoDeps.transactionRunner
        }
      });
    }
    await fn();
  } finally {
    await restoreMongoRuntime();
  }
};
