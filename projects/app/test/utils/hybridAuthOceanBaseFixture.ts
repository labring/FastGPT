import { vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import type { DbTransactionRunner } from '@fastgpt/dal/db/types';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { extractOceanBaseCreateTableNames } from '@fastgpt/dal/testing/schemaGuard';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import * as modelCatalogService from '@fastgpt/service/core/ai/model/catalog/service';
import { getCachedSystemModelHandle } from '@fastgpt/service/core/ai/model/catalog/cache';
import { createDefaultTestModelHandle } from '@test/modelCache';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';

export const HYBRID_AUTH_OCEANBASE_TABLES = [
  'resource_permissions',
  'account_cancellation',
  'team_member_groups',
  'team_group_members',
  'team_orgs',
  'team_org_members',
  'users',
  'teams',
  'team_members'
] as const;

export type HybridAuthDefaultGroupSeed = {
  _id: string;
  teamId: string;
  name: string;
};

export type HybridAuthOwnerIdentity = {
  userId: string;
  teamId: string;
  tmbId: string;
};

export type HybridAuthOwnerSeedOptions = {
  memberName?: string;
  teamName?: string;
  username?: string;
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

export type HybridReadOnlyQueryResponse = {
  /** 仅匹配归一化后 SQL 包含指定片段的 SELECT（大小写不敏感）。 */
  sqlIncludes?: string;
  /** 进一步用正则限定 SQL 形态（如 count 查询）。 */
  sqlMatches?: RegExp;
  /** 绑定参数必须全部包含这些值，避免无关租户/资源误命中。 */
  parametersInclude?: readonly unknown[];
  rows: Record<string, unknown>[];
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

export const createHybridAuthMockExecutor = ({
  defaultGroup,
  seededPermissionRows = [],
  owner,
  ownerOptions,
  readOnlyQueryResponses = [],
  mockObHandler
}: {
  defaultGroup?: HybridAuthDefaultGroupSeed;
  seededPermissionRows?: SeededPermissionRow[];
  owner?: HybridAuthOwnerIdentity;
  ownerOptions?: HybridAuthOwnerSeedOptions;
  readOnlyQueryResponses?: readonly HybridReadOnlyQueryResponse[];
  mockObHandler?: Parameters<typeof createMockOceanBaseKysely>[0];
}) =>
  createMockOceanBaseKysely((query) => {
    const normalizedSql = query.sql.trim().toLowerCase();
    if (!normalizedSql.startsWith('select')) {
      if (mockObHandler) {
        return mockObHandler(query);
      }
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
    if (owner && normalizedSql.includes('from `team_members`')) {
      return {
        rows: [
          {
            _id: owner.tmbId,
            team_id: owner.teamId,
            user_id: owner.userId,
            name: ownerOptions?.memberName ?? 'Owner',
            is_set_member_name: 1,
            avatar: null,
            role: TeamMemberRoleEnum.owner,
            status: TeamMemberStatusEnum.active,
            status_is_null: 0,
            last_switch_time: null
          }
        ]
      };
    }
    if (owner && normalizedSql.includes('from `teams`')) {
      return {
        rows: [
          {
            _id: owner.teamId,
            name: ownerOptions?.teamName ?? 'Owner Team',
            owner_id: owner.userId,
            avatar: null,
            create_time: new Date(),
            balance: 0,
            last_export_dataset_time: null,
            last_website_sync_time: null,
            openai_account: null,
            external_workflow_variables: null,
            notification_account: null,
            notification_account_is_null: 0,
            meta: null,
            wecom_corp_id: null,
            wecom_permanent_code: null,
            wecom_license_capacity: null,
            wecom_license_pending_capacity: null,
            delete_time: null
          }
        ]
      };
    }
    if (owner && normalizedSql.includes('from `users`')) {
      return {
        rows: [
          {
            _id: owner.userId,
            username: ownerOptions?.username ?? `owner-${owner.userId}`
          }
        ]
      };
    }
    for (const response of readOnlyQueryResponses) {
      if (
        response.sqlIncludes !== undefined &&
        !normalizedSql.includes(response.sqlIncludes.toLowerCase())
      ) {
        continue;
      }
      if (response.sqlMatches !== undefined && !response.sqlMatches.test(query.sql)) {
        continue;
      }
      if (
        response.parametersInclude !== undefined &&
        !response.parametersInclude.every((value) => query.parameters.includes(value))
      ) {
        continue;
      }
      return { rows: response.rows };
    }
    if (mockObHandler) {
      return mockObHandler(query);
    }
    throw new Error(`Unexpected OceanBase read during hybrid reject test: ${query.sql}`);
  });

/** 确保当前运行库中的团队默认成员组存在，供混库鉴权夹具复用。 */
export const ensureHybridAuthDefaultGroup = (teamId: string) =>
  injectRepo(MemberGroupRepoToken).ensureDefaultGroup({ teamId });

/** 在真实 OceanBase 模式下幂等补齐鉴权所需的 owner 用户、团队与 owner 成员记录。 */
const ensureHybridAuthOwnerRows = async (
  owner: HybridAuthOwnerIdentity,
  ownerOptions?: HybridAuthOwnerSeedOptions
): Promise<void> => {
  const userRepo = injectRepo(UserRepoToken);
  if (!(await userRepo.findUsernameById({ id: owner.userId }))) {
    await userRepo.create({
      data: {
        _id: owner.userId,
        username: ownerOptions?.username ?? `owner-${owner.userId}`
      }
    });
  }
  const teamRepo = injectRepo(TeamRepoToken);
  if (!(await teamRepo.findById({ id: owner.teamId }))) {
    await teamRepo.create({
      data: {
        _id: owner.teamId,
        name: ownerOptions?.teamName ?? 'Owner Team',
        ownerId: owner.userId
      }
    });
  }
  const teamMemberRepo = injectRepo(TeamMemberRepoToken);
  if (!(await teamMemberRepo.findByTeamAndId({ teamId: owner.teamId, id: owner.tmbId }))) {
    const memberName = ownerOptions?.memberName ?? 'Owner';
    await teamMemberRepo.create({
      data: {
        _id: owner.tmbId,
        teamId: owner.teamId,
        userId: owner.userId,
        name: memberName,
        nameSortKey: buildTeamMemberNameSortKey(memberName),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active
      }
    });
  }
};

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
    owner?: HybridAuthOwnerIdentity;
    ownerOptions?: HybridAuthOwnerSeedOptions;
    defaultGroup?: HybridAuthDefaultGroupSeed;
    transactionRunner?: DbTransactionRunner;
    readOnlyQueryResponses?: readonly HybridReadOnlyQueryResponse[];
    mockObHandler?: Parameters<typeof createMockOceanBaseKysely>[0];
  }
): Promise<void> => {
  const resolvedAuthTeamId = options?.authTeamId ?? options?.owner?.teamId;
  const mockDefaultGroup =
    !options?.oceanBaseUrl && !options?.defaultGroup && resolvedAuthTeamId
      ? await ensureHybridAuthDefaultGroup(resolvedAuthTeamId)
      : options?.defaultGroup;
  const modelHandleSpy = vi
    .spyOn(modelCatalogService, 'getTeamModelHandle')
    .mockImplementation(async () => getCachedSystemModelHandle() ?? createDefaultTestModelHandle());
  try {
    await closeDbRuntime();
    if (options?.oceanBaseUrl) {
      configureDalRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: options.oceanBaseUrl,
        requireLegacyMongo: true,
        ...(options.transactionRunner ? { transactionRunner: options.transactionRunner } : {})
      });
      if (options.owner) {
        await ensureHybridAuthOwnerRows(options.owner, options.ownerOptions);
      }
      if (resolvedAuthTeamId) {
        await ensureHybridAuthDefaultGroup(resolvedAuthTeamId);
      }
    } else {
      const readOnlyMockOb = createHybridAuthMockExecutor({
        defaultGroup: mockDefaultGroup,
        seededPermissionRows: options?.seededPermissionRows ?? [],
        owner: options?.owner,
        ownerOptions: options?.ownerOptions,
        readOnlyQueryResponses: options?.readOnlyQueryResponses,
        mockObHandler: options?.mockObHandler
      });
      const mongoDeps = createMongoRuntimeDeps({ getMainClient: () => connectionMongo });
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_hybrid_boundary',
        oceanBaseExecutorResolver: () => readOnlyMockOb.db,
        transactionRunner:
          options?.transactionRunner ??
          (async ({ execute }) =>
            execute(options?.mockObHandler ? readOnlyMockOb.db : { engine: 'oceanbase-hybrid' })),
        fallbackMongo: {
          mainWriteUrl: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/fastgpt',
          mongoModelBinder: mongoDeps.mongoModelBinder,
          transactionRunner: mongoDeps.transactionRunner
        }
      });
    }
    await fn();
  } finally {
    modelHandleSpy.mockRestore();
    await restoreMongoRuntime();
  }
};
