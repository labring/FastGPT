import { sql } from 'kysely';
import { Query, Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultSubtreeMaxDepth } from '@fastgpt/global/common/parentFolder/subtree';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import z from 'zod';
import {
  AgentSkillCategoryEnum,
  AgentSkillCreationStatusEnum,
  AgentSkillSourceEnum,
  AgentSkillTypeEnum
} from '@fastgpt/global/core/ai/skill/constants';
import {
  AgentSkillReadSchema,
  CreateAgentSkillWriteSchema
} from '@fastgpt/dal/db/repos/agentSkill/repo.type';
import { AppListSortEnum } from '@fastgpt/global/core/app/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseTestHarness,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import {
  assertOceanBaseExplainEntries,
  createOceanBaseExplainCapture,
  type OceanBaseExplainPlanRule
} from '../oceanbaseExplainTestHelpers';
import { DEFAULT_AGENT_SKILL_CHILD_SCAN_BATCH_SIZE } from '../../../../db/repos/_shared/agentSkill';
import {
  AgentSkillCollectionName,
  agentSkillMongoCollection,
  type AgentSkillMongoDoc
} from '../../../../db/repos/agentSkill/mongo/schema';
import {
  AGENT_SKILL_CATEGORY_OCEANBASE_DDL,
  AGENT_SKILL_OCEANBASE_DDL,
  AgentSkillCategoryTableName,
  AgentSkillTableName,
  type AgentSkillDatabase
} from '../../../../db/repos/agentSkill/oceanbase/table';

describe('AgentSkillRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDLs (including ER category table) with fg_ index naming', () => {
    expect(AGENT_SKILL_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `agent_skills`');
    expect(AGENT_SKILL_OCEANBASE_DDL).toContain('`name` MEDIUMTEXT NULL');
    expect(AGENT_SKILL_OCEANBASE_DDL).toContain('`avatar` MEDIUMTEXT NULL');
    expect(AGENT_SKILL_OCEANBASE_DDL).toContain('`create_time` DATETIME(3) NULL');
    expect(AGENT_SKILL_OCEANBASE_DDL).toContain('`update_time` DATETIME(3) NULL');
    expect(AGENT_SKILL_OCEANBASE_DDL).toContain('`delete_time` DATETIME(3) NULL');
    expect(AGENT_SKILL_OCEANBASE_DDL).toContain(
      '`is_deleted` TINYINT(1) GENERATED ALWAYS AS (IF(`delete_time` IS NOT NULL, 1, 0)) STORED NOT NULL'
    );
    expect(AGENT_SKILL_OCEANBASE_DDL).toContain('KEY `fg_as_team_del_id`');
    expect(AGENT_SKILL_OCEANBASE_DDL).toContain('KEY `fg_as_team_parent_del`');
    expect(AGENT_SKILL_OCEANBASE_DDL).toContain('KEY `fg_as_src_team_ctime`');
    expect(AGENT_SKILL_OCEANBASE_DDL).toContain('KEY `fg_as_src_team_utime`');
    expect(AGENT_SKILL_OCEANBASE_DDL).toContain(
      'KEY `fg_as_del_src_id` (`is_deleted`, `source`, `_id`)'
    );
    expect(AGENT_SKILL_OCEANBASE_DDL).not.toContain('fg_as_del_time');
    expect(AGENT_SKILL_OCEANBASE_DDL).toContain('KEY `fg_as_pending_create`');
    expect(AGENT_SKILL_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');

    expect(AGENT_SKILL_CATEGORY_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `agent_skill_categories`'
    );
    expect(AGENT_SKILL_CATEGORY_OCEANBASE_DDL).toContain('PRIMARY KEY (`skill_id`, `position`)');
    expect(AGENT_SKILL_CATEGORY_OCEANBASE_DDL).toContain(
      'KEY `fg_asc_cat_skill` (`category`, `skill_id`)'
    );
    expect(AGENT_SKILL_CATEGORY_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );

    const backends = createContractBackends({
      mongoCollections: [agentSkillMongoCollection],
      oceanBaseTables: [AgentSkillTableName, AgentSkillCategoryTableName],
      oceanBaseDdls: coreOceanBaseDdls,
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });
    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });

  it('compiles Kysely SQL cleanly, enforces category batching & same-owner short-circuit, and rejects foreign tx on all methods', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const skillId = createEntityId();

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('count(*)')) {
        return { rows: [{ count: '1' }] };
      }
      if (q.sql.includes('left join `agent_skill_categories`')) {
        const baseRow = {
          _id: skillId,
          parent_id: null,
          type: AgentSkillTypeEnum.skill,
          inherit_permission: 1,
          source: AgentSkillSourceEnum.personal,
          name: 'Mock Skill',
          description: 'desc',
          avatar: null,
          team_id: teamId,
          tmb_id: tmbId,
          create_time: new Date('2026-06-01T00:00:00Z'),
          update_time: new Date('2026-06-01T00:00:00Z'),
          delete_time: null,
          current_version_id: null,
          current_runtime_skills_json: '[]',
          creation_status: AgentSkillCreationStatusEnum.ready,
          creation_error: null
        };
        return {
          rows: [
            { ...baseRow, category: AgentSkillCategoryEnum.tool },
            { ...baseRow, category: AgentSkillCategoryEnum.coding }
          ]
        };
      }
      if (q.sql.startsWith('select `skill_id`, `category` from `agent_skill_categories`')) {
        return {
          rows: [
            { skill_id: skillId, category: AgentSkillCategoryEnum.tool },
            { skill_id: skillId, category: AgentSkillCategoryEnum.coding }
          ]
        };
      }
      if (q.sql.includes('from `agent_skills`')) {
        return {
          rows: [
            {
              _id: skillId,
              parent_id: null,
              type: AgentSkillTypeEnum.skill,
              inherit_permission: 1,
              source: AgentSkillSourceEnum.personal,
              name: 'Mock Skill',
              description: 'desc',
              avatar: null,
              team_id: teamId,
              tmb_id: tmbId,
              create_time: new Date('2026-06-01T00:00:00Z'),
              update_time: new Date('2026-06-01T00:00:00Z'),
              delete_time: null,
              current_version_id: null,
              current_runtime_skills_json: '[]',
              creation_status: AgentSkillCreationStatusEnum.ready,
              creation_error: null
            }
          ]
        };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(AgentSkillRepoToken);

    // 1. listActive: category EXISTS + sqlCaseInsensitiveContains (utf8mb4_bin + REGEXP_LIKE 'c', zero utf8mb4_0900_as_ci) + offset without limit emits MAX_SAFE_INTEGER limit
    const active = await repo.listActive({
      teamId,
      category: AgentSkillCategoryEnum.tool,
      searchKey: '100%_A!',
      paged: true,
      offset: 2,
      includeTotal: false
    });
    expect(active.list[0]?.category).toEqual([
      AgentSkillCategoryEnum.tool,
      AgentSkillCategoryEnum.coding
    ]);
    const listQuery = queries.find((q) => q.sql.includes('REGEXP_LIKE'));
    const listSql = listQuery?.sql ?? '';
    expect(listSql).toContain('exists (select `skill_id` from `agent_skill_categories`');
    expect(listSql).toContain('limit ? offset ?');
    expect(listSql).toContain(
      "REGEXP_LIKE(`name`, CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin, 'c')"
    );
    expect(listSql).toContain(
      "REGEXP_LIKE(`description`, CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin, 'c')"
    );
    expect(listSql).not.toContain('utf8mb4_0900_as_ci');
    const likeParams = listQuery?.parameters ?? [];
    expect(likeParams).toContain(Number.MAX_SAFE_INTEGER);
    expect(likeParams).toContain(2);
    expect(
      likeParams.some((param) => Buffer.isBuffer(param) && param.toString('utf8') === '100%_[Aa]!')
    ).toBe(true);

    // 1b. listActive: offset > MAX_SAFE_INTEGER short-circuits row query (zero SELECT rows SQL)
    const beforeOverflowOffset = queries.length;
    const overflowPage = await repo.listActive({
      teamId,
      paged: true,
      offset: Number.MAX_SAFE_INTEGER + 1,
      includeTotal: false
    });
    expect(overflowPage).toEqual({ list: [], total: 0 });
    expect(queries.length).toBe(beforeOverflowOffset);

    // 2. findSubtree 不含 category 字段时不查 agent_skill_categories
    const queryCountBefore = queries.length;
    await repo.findSubtree({ teamId, skillId, fields: ['_id', 'parentId'] });
    expect(
      queries.slice(queryCountBefore).some((q) => q.sql.includes('agent_skill_categories'))
    ).toBe(false);

    // 3. reassignOwnerByIds 同负责人短路径返回 0 且零 SQL
    const beforeReassign = queries.length;
    expect(
      await repo.reassignOwnerByIds({
        teamId,
        ids: [skillId],
        fromTmbId: tmbId,
        toTmbId: tmbId
      })
    ).toBe(0);
    expect(queries.length).toBe(beforeReassign);

    // 4. 全部 31 个仓储方法（含早退分支）在收到外方言 / log DbSession 时 fail-closed
    const foreignMongo = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: { engine: 'mongo-mock' }
    });
    const foreignLog = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'log',
      nativeTx: { engine: 'ob-log-mock' }
    });
    try {
      for (const badTx of [foreignMongo.session, foreignLog.session]) {
        const invocations: Array<() => Promise<unknown>> = [
          () =>
            repo.create({
              data: {
                source: AgentSkillSourceEnum.personal,
                name: 'bad',
                teamId,
                tmbId
              },
              tx: badTx
            }),
          () => repo.findActiveById({ id: 'bad', tx: badTx }),
          () => repo.findActiveTeamScopeById({ id: 'bad', tx: badTx }),
          () => repo.findNodeById({ id: 'bad', tx: badTx }),
          () => repo.findFolderPathNodeById({ id: 'bad', teamId, tx: badTx }),
          () => repo.findTreeLinkById({ id: 'bad', tx: badTx }),
          () => repo.findSummariesByIds({ ids: [], tx: badTx }),
          () => repo.findNameStatusesByIds({ ids: [], tx: badTx }),
          () => repo.findActiveIdsByIds({ ids: [], tx: badTx }),
          () => repo.findDeletedIdsByIds({ ids: [], tx: badTx }),
          () => repo.findChildrenLinksByParentIds({ teamId, parentIds: [], tx: badTx }),
          () => repo.findSubtree({ teamId: 'bad', skillId, fields: ['_id'], tx: badTx }),
          () => repo.findSubtree({ teamId: 'bad', skillId, tx: badTx }),
          () => repo.listActivePersonalFolders({ teamId: 'bad', tx: badTx }),
          () => repo.listTeamTransferItems({ teamId: 'bad', tx: badTx }),
          () => repo.listTeamIds({ teamId: 'bad', tx: badTx }),
          () => repo.countByTeam({ teamId: 'bad', tx: badTx }),
          () => Array.fromAsync(repo.iteratePendingCreationSkills({ tx: badTx })),
          () =>
            repo.existsActivePersonalSkillInFolders({
              teamId,
              skillIds: [],
              parentIds: [skillId],
              tx: badTx
            }),
          () => repo.listActive({ teamId: 'bad', tx: badTx }),
          () => repo.updateMetadataById({ id: 'bad', data: { name: 'x' }, tx: badTx }),
          () =>
            repo.bindCurrentVersion({
              id: 'bad',
              data: { currentVersionId: skillId, runtimeSkills: [] },
              tx: badTx
            }),
          () => repo.markCreationFailed({ id: 'bad', error: 'x', tx: badTx }),
          () => repo.moveById({ id: 'bad', parentId: null, tx: badTx }),
          () => repo.setInheritPermission({ id: 'bad', inheritPermission: true, tx: badTx }),
          () => repo.touchUpdateTimeById({ id: 'bad', tx: badTx }),
          () =>
            repo.updateOwnerAndInheritPermission({
              id: 'bad',
              tmbId,
              inheritPermission: true,
              tx: badTx
            }),
          () =>
            repo.reassignOwnerByIds({
              teamId,
              ids: [],
              fromTmbId: tmbId,
              toTmbId: tmbId,
              tx: badTx
            }),
          () => repo.markDeletedByIds({ ids: [], tx: badTx }),
          () => repo.markDeletedByTeam({ teamId: 'bad', tx: badTx }),
          () => repo.deleteByIds({ ids: [], teamId, tx: badTx })
        ];
        for (const run of invocations) {
          await expect(run()).rejects.toThrow(DbConfigurationError);
        }
      }
    } finally {
      await foreignMongo.dispose();
      await foreignLog.dispose();
    }
  });

  it('chunks large allowedIds under parameter budget with UTF-8 cross-chunk merge and batches findSubtree by level with depth limit', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const sameTime = new Date('2026-06-10T00:00:00.000Z');
    const allIds = Array.from({ length: 1001 }, () => createEntityId()).sort();
    const matchedIds = new Set([allIds[0], allIds[500], allIds[1000]]);
    const rowById = new Map(
      Array.from(matchedIds).map((id) => [
        id,
        {
          _id: id,
          parent_id: null,
          type: AgentSkillTypeEnum.skill,
          inherit_permission: 1,
          source: AgentSkillSourceEnum.personal,
          name: `Skill ${id.slice(-4)}`,
          description: '',
          avatar: null,
          team_id: teamId,
          tmb_id: tmbId,
          create_time: sameTime,
          update_time: sameTime,
          delete_time: null,
          current_version_id: null,
          current_runtime_skills_json: '[]',
          creation_status: AgentSkillCreationStatusEnum.ready,
          creation_error: null
        }
      ])
    );

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('count(*)')) {
        const idsInQuery = q.parameters.filter((p): p is string => typeof p === 'string');
        const count = idsInQuery.filter((id) => matchedIds.has(id)).length;
        return { rows: [{ count: String(count) }] };
      }
      if (
        q.sql.includes('as `s` left join `agent_skill_categories`') &&
        q.sql.includes('from (select')
      ) {
        const idsInQuery = q.parameters.filter((p): p is string => typeof p === 'string');
        const rows = idsInQuery
          .filter((id) => matchedIds.has(id))
          .sort((a, b) => Buffer.compare(Buffer.from(b, 'utf8'), Buffer.from(a, 'utf8')))
          .flatMap((id) => {
            const row = rowById.get(id);
            return row ? [{ ...row, category: null }] : [];
          });
        return { rows };
      }
      if (q.sql.includes('from `agent_skill_categories`')) {
        return { rows: [] };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(AgentSkillRepoToken);
    const page = await repo.listActive({
      teamId,
      allowedIds: allIds,
      paged: true,
      offset: 0,
      limit: 2,
      sort: AppListSortEnum.updateTimeDesc
    });
    expect(page.total).toBe(3);
    expect(page.list.map((item) => item._id)).toEqual([allIds[1000], allIds[500]]);
    expect(queries.every((q) => q.parameters.length <= 1000)).toBe(true);
    expect(queries.filter((q) => q.sql.includes('count(*)')).length).toBe(3);
    expect(
      queries.filter((q) =>
        q.sql.includes('from `agent_skills` left join `agent_skill_categories`')
      )
    ).toHaveLength(0);

    // 默认 maxDepth=null 兼容存量 >20 层树；显式传 defaultSubtreeMaxDepth (20) 超限时必须显式失败，避免返回残缺子树。
    const chainIds = Array.from({ length: defaultSubtreeMaxDepth + 2 }, () => createEntityId());
    const childrenByParent = new Map<string, string[]>();
    for (let i = 0; i < chainIds.length - 1; i += 1) {
      childrenByParent.set(chainIds[i], [chainIds[i + 1]]);
    }
    const { db: deepDb, queries: deepQueries } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('where `_id` = ?')) {
        return { rows: [{ _id: chainIds[0], parent_id: null }] };
      }
      if (q.sql.includes('`parent_id` =') || q.sql.includes('`parent_id` in')) {
        const parentIds = q.parameters.slice(1).filter((p): p is string => typeof p === 'string');
        const rows = parentIds.flatMap((parentId) =>
          (childrenByParent.get(parentId) ?? []).map((id) => ({ _id: id, parent_id: parentId }))
        );
        return { rows };
      }
      return { rows: [] };
    });
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => deepDb
    });
    const deepRepo = injectRepo(AgentSkillRepoToken);
    const unlimitedResult = await deepRepo.findSubtree({
      teamId,
      skillId: chainIds[0],
      fields: ['_id']
    });
    expect(unlimitedResult.map((node) => node._id)).toEqual(chainIds);
    deepQueries.length = 0;
    await expect(
      deepRepo.findSubtree({
        teamId,
        skillId: chainIds[0],
        fields: ['_id'],
        maxDepth: defaultSubtreeMaxDepth
      })
    ).rejects.toThrow(`exceeded maximum depth (${defaultSubtreeMaxDepth})`);
    // 按层查询次数 = 深度（1 + defaultSubtreeMaxDepth 次子节点批查）而非串行逐节点。
    expect(
      deepQueries.filter((q) => q.sql.includes('`parent_id` =') || q.sql.includes('`parent_id` in'))
    ).toHaveLength(defaultSubtreeMaxDepth + 1);

    // 合法深度（恰好 defaultSubtreeMaxDepth）与环路均正常终止。
    const exactChainIds = chainIds.slice(0, defaultSubtreeMaxDepth + 1);
    const exactChildren = new Map<string, string[]>();
    for (let i = 0; i < exactChainIds.length - 1; i += 1) {
      exactChildren.set(exactChainIds[i], [exactChainIds[i + 1]]);
    }
    const { db: exactDb } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('where `_id` = ?')) {
        return { rows: [{ _id: exactChainIds[0], parent_id: null }] };
      }
      if (q.sql.includes('`parent_id` =') || q.sql.includes('`parent_id` in')) {
        const parentIds = q.parameters.slice(1).filter((p): p is string => typeof p === 'string');
        return {
          rows: parentIds.flatMap((parentId) =>
            (exactChildren.get(parentId) ?? []).map((id) => ({ _id: id, parent_id: parentId }))
          )
        };
      }
      return { rows: [] };
    });
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => exactDb
    });
    const exactResult = await injectRepo(AgentSkillRepoToken).findSubtree({
      teamId,
      skillId: exactChainIds[0],
      fields: ['_id'],
      maxDepth: defaultSubtreeMaxDepth
    });
    expect(exactResult.map((node) => node._id)).toEqual(exactChainIds);
    expect(Object.hasOwn(exactResult[0], 'parentId')).toBe(false);
  });

  it('paginates findChildrenLinksByParentIds and findSubtree by child _id cursor with derived-table category join', async () => {
    const teamId = createEntityId();
    const rootId = createEntityId(Date.now() - 10_000);
    const orderedChildIds = Array.from({ length: 501 }, () => createEntityId()).sort();
    // 构造第 500 条（页尾）为已访问节点（与 rootId 同 ID），验证游标取自原始末行且不会跳过或死循环。
    const cyclicPage1TailId = rootId;
    const rawPage1Ids = [...orderedChildIds.slice(0, 499), cyclicPage1TailId];
    const tailId = orderedChildIds[499];
    const extraId = orderedChildIds[500];

    const linkQueries: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const { db: linkDb } = createMockOceanBaseKysely((q) => {
      linkQueries.push({ sql: q.sql, parameters: q.parameters });
      if (linkQueries.length === 1) {
        return {
          rows: orderedChildIds.slice(0, 500).map((id) => ({
            _id: id,
            parent_id: rootId,
            type: AgentSkillTypeEnum.skill,
            inherit_permission: 1
          }))
        };
      }
      return {
        rows: [
          {
            _id: extraId,
            parent_id: rootId,
            type: AgentSkillTypeEnum.skill,
            inherit_permission: 0
          }
        ]
      };
    });
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => linkDb
    });
    const links = await injectRepo(AgentSkillRepoToken).findChildrenLinksByParentIds({
      teamId,
      parentIds: [rootId]
    });
    expect(links).toHaveLength(501);
    expect(linkQueries).toHaveLength(2);
    expect(linkQueries[0].sql).toMatch(/order by `parent_id` asc, `_id` asc limit \?/i);
    expect(linkQueries[0].parameters.at(-1)).toBe(DEFAULT_AGENT_SKILL_CHILD_SCAN_BATCH_SIZE);
    expect(linkQueries[1].sql).toMatch(
      /`_id` > \?.*order by `parent_id` asc, `_id` asc limit \?/is
    );
    expect(linkQueries[1].parameters).toContain(tailId);
    expect(linkQueries[1].parameters.at(-1)).toBe(DEFAULT_AGENT_SKILL_CHILD_SCAN_BATCH_SIZE);

    const subtreeQueries: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const { db: subtreeDb } = createMockOceanBaseKysely((q) => {
      subtreeQueries.push({ sql: q.sql, parameters: q.parameters });
      if (q.sql.includes('where `agent_skills`.`_id` = ?')) {
        return { rows: [{ _id: rootId, name: 'Root', category: AgentSkillCategoryEnum.tool }] };
      }
      if (subtreeQueries.length === 2) {
        return {
          rows: rawPage1Ids.flatMap((id, idx) =>
            idx === 498
              ? [
                  {
                    _id: id,
                    parent_id: rootId,
                    name: `c-${idx}`,
                    category: AgentSkillCategoryEnum.tool as AgentSkillCategoryEnum | null
                  },
                  {
                    _id: id,
                    parent_id: rootId,
                    name: `c-${idx}`,
                    category: AgentSkillCategoryEnum.coding as AgentSkillCategoryEnum | null
                  },
                  {
                    _id: id,
                    parent_id: rootId,
                    name: `c-${idx}`,
                    category: AgentSkillCategoryEnum.tool as AgentSkillCategoryEnum | null
                  }
                ]
              : [
                  {
                    _id: id,
                    parent_id: rootId,
                    name: `c-${idx}`,
                    category: null as AgentSkillCategoryEnum | null
                  }
                ]
          )
        };
      }
      if (q.sql.includes('`_id` > ?')) {
        return {
          rows: [
            {
              _id: extraId,
              parent_id: rootId,
              name: 'c-500',
              category: AgentSkillCategoryEnum.coding
            }
          ]
        };
      }
      return { rows: [] };
    });
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => subtreeDb
    });
    const subtree = await injectRepo(AgentSkillRepoToken).findSubtree({
      teamId,
      skillId: rootId,
      fields: ['name', 'category']
    });
    expect(subtree).toHaveLength(501);
    expect(subtree.find((item) => item._id === orderedChildIds[498])?.category).toEqual([
      AgentSkillCategoryEnum.tool,
      AgentSkillCategoryEnum.coding,
      AgentSkillCategoryEnum.tool
    ]);
    const childSqls = subtreeQueries.slice(1);
    // depth1 首页 + depth1 续页 + depth2 空扫（500 个子节点恰好 1 个分片）
    expect(childSqls).toHaveLength(3);
    for (const childSql of childSqls) {
      expect(childSql.sql).toMatch(
        /from\s*\(\s*select\b[\s\S]*\blimit\s+\?\s*\)\s*as\s*`s`\s*left\s+join\s*`agent_skill_categories`/i
      );
      expect(childSql.sql).not.toMatch(/order by `agent_skill_categories`\.`position` asc limit/i);
    }
    expect(childSqls[0].parameters.at(-1)).toBe(DEFAULT_AGENT_SKILL_CHILD_SCAN_BATCH_SIZE);
    expect(childSqls[1].sql).toMatch(/`_id` > \?/);
    expect(childSqls[1].parameters).toContain(cyclicPage1TailId);
  });

  it('keeps single-statement snapshot consistency under concurrent rename+recategory in sharded listActive and findSubtree', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const t1 = new Date('2026-06-20T00:00:01.000Z');
    const t2 = new Date('2026-06-20T00:00:02.000Z');

    type SkillSnapshot = {
      row: Record<string, unknown> & { _id: string; parent_id: string | null; name: string };
      categories: string[];
    };

    const makeSnapshot = ({
      id,
      parentId = null,
      name,
      categories,
      updateTime = t1
    }: {
      id: string;
      parentId?: string | null;
      name: string;
      categories: string[];
      updateTime?: Date;
    }): SkillSnapshot => ({
      row: {
        _id: id,
        parent_id: parentId,
        type: AgentSkillTypeEnum.skill,
        inherit_permission: 1,
        source: AgentSkillSourceEnum.personal,
        name,
        description: '',
        avatar: null,
        team_id: teamId,
        tmb_id: tmbId,
        create_time: updateTime,
        update_time: updateTime,
        delete_time: null,
        current_version_id: null,
        current_runtime_skills_json: '[]',
        creation_status: AgentSkillCreationStatusEnum.ready,
        creation_error: null
      },
      categories: [...categories]
    });

    const expandJoined = (
      items: SkillSnapshot[]
    ): Array<SkillSnapshot['row'] & { category: string | null }> =>
      items.flatMap(
        ({ row, categories }): Array<SkillSnapshot['row'] & { category: string | null }> =>
          categories.length === 0
            ? [{ ...row, category: null }]
            : categories.map((category) => ({ ...row, category }))
      );

    // 1. 分片 listActive（501 与 1001 条可读 ID × 运行时投影开关）：
    // 在首条语句执行后立刻模拟并发提交 Old / [tool, coding, tool] → New / [coding]，
    // 验证每条分片查询在单条 SQL 内完成筛选 + 排序限量 + LEFT JOIN，不返回不匹配项且保留重复分类顺序。
    for (const totalReadableIds of [501, 1001] as const) {
      for (const includeRuntimeSkills of [false, true] as const) {
        const allIds = Array.from({ length: totalReadableIds }, () => createEntityId()).sort();
        const targetId = allIds[0];
        const secondaryId = allIds[1];
        const state = new Map<string, SkillSnapshot>([
          [
            targetId,
            makeSnapshot({
              id: targetId,
              name: 'Old',
              categories: [
                AgentSkillCategoryEnum.tool,
                AgentSkillCategoryEnum.coding,
                AgentSkillCategoryEnum.tool
              ],
              updateTime: t2
            })
          ],
          [
            secondaryId,
            makeSnapshot({
              id: secondaryId,
              name: 'Old Secondary',
              categories: [AgentSkillCategoryEnum.tool],
              updateTime: t1
            })
          ]
        ]);
        let committedAfterFirstQuery = false;
        const commitFlip = () => {
          if (committedAfterFirstQuery) return;
          committedAfterFirstQuery = true;
          const prev = state.get(targetId)!;
          state.set(targetId, {
            row: { ...prev.row, name: 'New' },
            categories: [AgentSkillCategoryEnum.coding]
          });
        };

        const { db, queries } = createMockOceanBaseKysely((q) => {
          const idsInQuery = new Set(
            q.parameters.filter(
              (p): p is string => typeof p === 'string' && /^[0-9a-f]{24}$/.test(p)
            )
          );
          if (q.sql.includes('count(*)')) {
            const matched = Array.from(state.values()).filter(
              (item) =>
                idsInQuery.has(item.row._id) &&
                item.row.name.toLowerCase().includes('old') &&
                item.categories.includes(AgentSkillCategoryEnum.tool)
            );
            return { rows: [{ count: String(matched.length) }] };
          }
          if (
            q.sql.includes('as `s` left join `agent_skill_categories`') &&
            q.sql.includes('from (select')
          ) {
            const matched = Array.from(state.values())
              .filter(
                (item) =>
                  idsInQuery.has(item.row._id) &&
                  item.row.name.toLowerCase().includes('old') &&
                  item.categories.includes(AgentSkillCategoryEnum.tool)
              )
              .sort(
                (a, b) =>
                  (b.row.update_time as Date).getTime() - (a.row.update_time as Date).getTime() ||
                  Buffer.compare(Buffer.from(b.row._id, 'utf8'), Buffer.from(a.row._id, 'utf8'))
              );
            const limitParam = q.sql.includes('limit ? offset ?')
              ? (q.parameters.at(-2) as number | undefined)
              : q.sql.includes('limit ?')
                ? (q.parameters.at(-1) as number | undefined)
                : undefined;
            const limited = limitParam !== undefined ? matched.slice(0, limitParam) : matched;
            commitFlip();
            return { rows: expandJoined(limited) };
          }
          // 若退回旧版两阶段 ID 查询 + 二次回表，此处会复现返回 New / [coding]。
          if (q.sql.includes('from `agent_skills` left join `agent_skill_categories`')) {
            const rows = Array.from(state.values()).filter((item) => idsInQuery.has(item.row._id));
            return { rows: expandJoined(rows) };
          }
          if (q.sql.startsWith('select `_id`, `update_time` from `agent_skills`')) {
            const matched = Array.from(state.values())
              .filter(
                (item) =>
                  idsInQuery.has(item.row._id) &&
                  item.row.name.toLowerCase().includes('old') &&
                  item.categories.includes(AgentSkillCategoryEnum.tool)
              )
              .map((item) => ({ _id: item.row._id, update_time: item.row.update_time }));
            commitFlip();
            return { rows: matched };
          }
          return { rows: [] };
        });

        await closeDbRuntime();
        configureDbRuntime({
          dialect: 'oceanbase',
          mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
          oceanBaseExecutorResolver: () => db
        });

        const page = await injectRepo(AgentSkillRepoToken).listActive({
          teamId,
          allowedIds: allIds,
          searchKey: 'Old',
          category: AgentSkillCategoryEnum.tool,
          includeRuntimeSkills,
          paged: true,
          offset: 0,
          limit: 1,
          sort: AppListSortEnum.updateTimeDesc
        });

        // 父行 LIMIT 1 不被 3 条重复分类行放大，且仅返回命中筛选的完整旧版本。
        expect(page.list).toHaveLength(1);
        expect(page.list[0]._id).toBe(targetId);
        expect(page.list[0].name).toBe('Old');
        expect(page.list[0].category).toEqual([
          AgentSkillCategoryEnum.tool,
          AgentSkillCategoryEnum.coding,
          AgentSkillCategoryEnum.tool
        ]);
        expect(
          queries.filter((q) =>
            q.sql.includes('from `agent_skills` left join `agent_skill_categories`')
          )
        ).toHaveLength(0);
        const shardQueries = queries.filter((q) =>
          q.sql.includes('as `s` left join `agent_skill_categories`')
        );
        expect(shardQueries.length).toBeGreaterThanOrEqual(2);
        expect(
          shardQueries.every(
            (q) => q.sql.includes('exists') && q.sql.toLowerCase().includes('like')
          )
        ).toBe(true);
      }
    }

    // 2. findSubtree 单节点与多层树（['name', 'category'] 与默认完整投影）：
    // 在根节点查询后提交换名 + 换分类，验证每个节点仅出现完整旧版或完整新版，绝无 Old / [coding] 撕裂态。
    for (const fields of [['name', 'category'] as const, undefined]) {
      for (const multiLevel of [false, true] as const) {
        const rootId = createEntityId();
        const childId = createEntityId(Date.now() + 1000);
        const treeState = new Map<string, SkillSnapshot>([
          [
            rootId,
            makeSnapshot({
              id: rootId,
              name: 'Old',
              categories: [
                AgentSkillCategoryEnum.tool,
                AgentSkillCategoryEnum.coding,
                AgentSkillCategoryEnum.tool
              ]
            })
          ]
        ]);
        if (multiLevel) {
          treeState.set(
            childId,
            makeSnapshot({
              id: childId,
              parentId: rootId,
              name: 'Old',
              categories: [
                AgentSkillCategoryEnum.tool,
                AgentSkillCategoryEnum.coding,
                AgentSkillCategoryEnum.tool
              ]
            })
          );
        }

        const commitTreeFlip = () => {
          for (const [id, snap] of treeState.entries()) {
            treeState.set(id, {
              row: { ...snap.row, name: 'New' },
              categories: [AgentSkillCategoryEnum.coding]
            });
          }
        };

        const { db, queries } = createMockOceanBaseKysely((q) => {
          const isJoined = q.sql.includes('left join `agent_skill_categories`');
          if (
            q.sql.includes('where `agent_skills`.`_id` = ?') ||
            q.sql.includes('where `_id` = ?')
          ) {
            const snap = treeState.get(rootId)!;
            commitTreeFlip();
            return { rows: isJoined ? expandJoined([snap]) : [{ ...snap.row }] };
          }
          if (q.sql.includes('`parent_id` =') || q.sql.includes('`parent_id` in')) {
            const parentIds = new Set(
              q.parameters.filter(
                (p): p is string => typeof p === 'string' && /^[0-9a-f]{24}$/.test(p)
              )
            );
            const children = Array.from(treeState.values()).filter(
              (item) => item.row.parent_id !== null && parentIds.has(item.row.parent_id)
            );
            return {
              rows: isJoined ? expandJoined(children) : children.map((item) => ({ ...item.row }))
            };
          }
          if (q.sql.includes('from `agent_skill_categories`')) {
            return {
              rows: Array.from(treeState.values()).flatMap((snap) =>
                snap.categories.map((category, position) => ({
                  skill_id: snap.row._id,
                  category,
                  position
                }))
              )
            };
          }
          return { rows: [] };
        });

        await closeDbRuntime();
        configureDbRuntime({
          dialect: 'oceanbase',
          mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
          oceanBaseExecutorResolver: () => db
        });

        const nodes = await injectRepo(AgentSkillRepoToken).findSubtree({
          teamId,
          skillId: rootId,
          ...(fields ? { fields } : {})
        });

        expect(nodes).toHaveLength(multiLevel ? 2 : 1);
        expect(nodes[0].name).toBe('Old');
        expect(nodes[0].category).toEqual([
          AgentSkillCategoryEnum.tool,
          AgentSkillCategoryEnum.coding,
          AgentSkillCategoryEnum.tool
        ]);
        if (multiLevel) {
          expect(nodes[1].name).toBe('New');
          expect(nodes[1].category).toEqual([AgentSkillCategoryEnum.coding]);
        }
        if (fields) {
          expect(Object.hasOwn(nodes[0], 'parentId')).toBe(false);
        }
        expect(queries.filter((q) => q.sql.includes('from `agent_skill_categories`'))).toHaveLength(
          0
        );
        expect(
          queries.filter((q) => q.sql.includes('left join `agent_skill_categories`')).length
        ).toBe(multiLevel ? 3 : 2);
      }
    }

    // 3. findSubtree 未请求 category 时保持轻量单表查询，不 JOIN 分类子表。
    const plainRootId = createEntityId();
    const { db: plainDb, queries: plainQueries } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('where `_id` = ?')) {
        return { rows: [{ _id: plainRootId, name: 'Plain' }] };
      }
      return { rows: [] };
    });
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => plainDb
    });
    const plainNodes = await injectRepo(AgentSkillRepoToken).findSubtree({
      teamId,
      skillId: plainRootId,
      fields: ['_id', 'name']
    });
    expect(plainNodes).toEqual([{ _id: plainRootId, name: 'Plain' }]);
    expect(plainQueries.some((q) => q.sql.includes('agent_skill_categories'))).toBe(false);
  });

  it('continues cursor-bounded markDeletedByTeam when the first full batch is concurrently soft-deleted', async () => {
    const teamId = createEntityId();
    const idA = createEntityId(Date.now());
    const idB = createEntityId(Date.now() + 1000);
    const activeIds = [idA, idB].sort();
    const selectCursors: Array<string | undefined> = [];
    let updateAttempt = 0;

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('from `agent_skills`')) {
        const cursor = q.parameters.find(
          (param, idx) => idx > 0 && typeof param === 'string' && param.length === 24
        ) as string | undefined;
        selectCursors.push(cursor);
        const remaining = cursor ? activeIds.filter((id) => id > cursor) : activeIds;
        return { rows: remaining.slice(0, 1).map((id) => ({ _id: id })) };
      }
      if (q.sql.startsWith('update `agent_skills` set `delete_time`')) {
        updateAttempt += 1;
        // 模拟首批候选在 SELECT 与 UPDATE 之间被并发软删，导致首轮更新 0 命中。
        return { rows: [], numAffectedRows: updateAttempt === 1 ? 0n : 1n };
      }
      return { rows: [], numAffectedRows: 0n };
    });

    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const modified = await injectRepo(AgentSkillRepoToken).markDeletedByTeam({
      teamId,
      batchSize: 1
    });
    expect(modified).toBe(1);
    expect(updateAttempt).toBe(2);
    expect(selectCursors).toEqual([undefined, activeIds[0], activeIds[1]]);
    expect(queries.filter((q) => q.sql.startsWith('update `agent_skills`'))).toHaveLength(2);
  });
});

describe('AgentSkillRepository live contract (MongoDB & OceanBase)', () => {
  const backends = createContractBackends({
    mongoCollections: [agentSkillMongoCollection],
    oceanBaseTables: [AgentSkillTableName, AgentSkillCategoryTableName],
    // 全量注册表幂等建表由 schema-drift-guard.test.ts 覆盖，单域契约仅建本域表避免共享 SeekDB 启动超时。
    oceanBaseDdls: [AGENT_SKILL_OCEANBASE_DDL, AGENT_SKILL_CATEGORY_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(AgentSkillRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('supports CRUD, strict write validation, partial update, CAS transitions, tree queries, and list filtering', async () => {
        const teamId1 = createEntityId();
        const teamId2 = createEntityId();
        const tmbId1 = createEntityId();
        const tmbId2 = createEntityId();

        // 1. 非法 ID 与空数组早退守卫
        expect(await repo.findActiveById({ id: 'bad-id' })).toBeNull();
        expect(await repo.findActiveById({ id: createEntityId(), teamId: 'bad-team' })).toBeNull();
        expect(await repo.findActiveTeamScopeById({ id: 'bad-id' })).toBeNull();
        expect(await repo.findNodeById({ id: 'bad-id' })).toBeNull();
        expect(await repo.findFolderPathNodeById({ id: 'bad-id', teamId: teamId1 })).toBeNull();
        expect(await repo.findFolderPathNodeById({ id: teamId1, teamId: 'bad-team' })).toBeNull();
        expect(await repo.findTreeLinkById({ id: 'bad-id' })).toBeNull();
        expect(await repo.findSummariesByIds({ ids: [] })).toEqual([]);
        expect(await repo.findSummariesByIds({ ids: ['bad-id'] })).toEqual([]);
        expect(await repo.findNameStatusesByIds({ ids: [] })).toEqual([]);
        expect(await repo.findNameStatusesByIds({ ids: ['bad-id'] })).toEqual([]);
        expect(await repo.findActiveIdsByIds({ ids: [] })).toEqual([]);
        expect(await repo.findActiveIdsByIds({ ids: ['bad-id'] })).toEqual([]);
        expect(await repo.findActiveIdsByIds({ ids: [teamId1], teamId: 'bad-team' })).toEqual([]);
        expect(
          await repo.findActiveIdsByIds({ ids: [teamId1], teamId: 'bad-team', allowSystem: true })
        ).toEqual([]);
        expect(await repo.findDeletedIdsByIds({ ids: [] })).toEqual([]);
        expect(await repo.findDeletedIdsByIds({ ids: ['bad-id'] })).toEqual([]);
        expect(
          await repo.findChildrenLinksByParentIds({ teamId: 'bad-team', parentIds: [teamId1] })
        ).toEqual([]);
        expect(
          await repo.findSubtree({ teamId: 'bad-team', skillId: teamId1, fields: ['_id'] })
        ).toEqual([]);
        expect(await repo.findSubtree({ teamId: 'bad-team', skillId: teamId1 })).toEqual([]);
        expect(await repo.listActivePersonalFolders({ teamId: 'bad-team' })).toEqual([]);
        expect(await repo.listTeamTransferItems({ teamId: 'bad-team' })).toEqual([]);
        expect(await repo.listTeamIds({ teamId: 'bad-team' })).toEqual([]);
        expect(
          await repo.existsActivePersonalSkillInFolders({
            teamId: teamId1,
            skillIds: [],
            parentIds: [teamId1]
          })
        ).toBe(false);
        expect(await repo.listActive({ teamId: 'bad-team' })).toEqual({ list: [], total: 0 });
        expect(await repo.listActive({ teamId: teamId1, ids: [] })).toEqual({
          list: [],
          total: 0
        });
        expect(await repo.updateMetadataById({ id: 'bad-id', data: { name: 'x' } })).toBeNull();
        expect(
          await repo.bindCurrentVersion({
            id: 'bad-id',
            data: { currentVersionId: createEntityId(), runtimeSkills: [] }
          })
        ).toBe(false);
        expect(await repo.markCreationFailed({ id: 'bad-id', error: 'err' })).toBe(false);
        expect(await repo.moveById({ id: 'bad-id', teamId: teamId1, parentId: null })).toBe(false);
        expect(
          await repo.setInheritPermission({
            id: 'bad-id',
            teamId: teamId1,
            inheritPermission: true
          })
        ).toBe(false);
        expect(await repo.touchUpdateTimeById({ id: 'bad-id' })).toBeNull();
        expect(
          await repo.updateOwnerAndInheritPermission({
            id: 'bad-id',
            teamId: teamId1,
            tmbId: tmbId1,
            inheritPermission: false
          })
        ).toBe(false);
        expect(
          await repo.reassignOwnerByIds({
            teamId: teamId1,
            ids: [],
            fromTmbId: tmbId1,
            toTmbId: tmbId2
          })
        ).toBe(0);
        expect(await repo.markDeletedByIds({ ids: [] })).toBe(0);
        expect(await repo.deleteByIds({ ids: [], teamId: teamId1 })).toBe(0);

        // 2. 写契约严格校验
        await expect(
          repo.create({
            data: { source: AgentSkillSourceEnum.personal, name: '', teamId: teamId1 }
          })
        ).rejects.toThrow();
        await expect(
          repo.create({
            data: {
              id: 'bad-id',
              source: AgentSkillSourceEnum.personal,
              name: 'bad',
              teamId: teamId1
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.updateMetadataById({
            id: createEntityId(),
            data: { category: ['invalid-category' as AgentSkillCategoryEnum] }
          })
        ).rejects.toThrow();

        // 3. 创建文件夹、技能与全局系统技能，校验底层 BSON 存储形态与唯一冲突映射
        const folderId = createEntityId();
        const folder = await repo.create({
          data: {
            id: folderId.toUpperCase(),
            source: AgentSkillSourceEnum.personal,
            type: AgentSkillTypeEnum.folder,
            name: 'Root Folder',
            teamId: teamId1.toUpperCase(),
            tmbId: tmbId1.toUpperCase(),
            createTime: new Date('2026-06-01T10:00:00.000Z'),
            updateTime: new Date('2026-06-01T10:00:00.000Z')
          }
        });
        expect(folder._id).toBe(folderId);
        expect(folder.type).toBe(AgentSkillTypeEnum.folder);
        expect(folder.parentId).toBeNull();
        expect(folder.inheritPermission).toBe(true);
        expect(folder.deleteTime).toBeNull();

        await expect(
          repo.create({
            data: {
              id: folderId,
              source: AgentSkillSourceEnum.personal,
              name: 'Dup Folder',
              teamId: teamId1,
              tmbId: tmbId1
            }
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        const skillId = createEntityId();
        const versionId = createEntityId();
        const createdSkill = await repo.create({
          data: {
            id: skillId,
            parentId: folderId,
            source: AgentSkillSourceEnum.personal,
            type: AgentSkillTypeEnum.skill,
            name: 'Alpha (v1)+',
            description: 'First [searchable] skill',
            avatar: '/api/system/img/old-avatar.png',
            teamId: teamId1,
            tmbId: tmbId1,
            category: [AgentSkillCategoryEnum.coding, AgentSkillCategoryEnum.tool],
            creationStatus: AgentSkillCreationStatusEnum.creating,
            createTime: new Date('2026-06-02T10:00:00.000Z'),
            updateTime: new Date('2026-06-02T10:00:00.000Z')
          }
        });

        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            AgentSkillMongoDoc,
            Model<AgentSkillMongoDoc>
          >(agentSkillMongoCollection);
          const rawDoc = await model.collection.findOne({ _id: new Types.ObjectId(skillId) });
          expect(rawDoc).not.toBeNull();
          expect(rawDoc?._id).toBeInstanceOf(Types.ObjectId);
          expect(rawDoc?.parentId).toBeInstanceOf(Types.ObjectId);
          expect(rawDoc?.teamId).toBeInstanceOf(Types.ObjectId);
          expect(rawDoc?.tmbId).toBeInstanceOf(Types.ObjectId);
          expect(rawDoc?.createTime).toBeInstanceOf(Date);
          expect(rawDoc?.updateTime).toBeInstanceOf(Date);
          expect(rawDoc?.deleteTime).toBeNull();
          expect(Object.hasOwn(rawDoc ?? {}, '__v')).toBe(false);
        } else {
          const obExecutor = getOceanBaseExecutor<AgentSkillDatabase>({
            datasource: 'main'
          });
          const rawRow = await obExecutor
            .selectFrom(AgentSkillTableName)
            .selectAll()
            .where('_id', '=', skillId)
            .executeTakeFirst();
          expect(rawRow?._id).toBe(skillId);
          expect(rawRow?.parent_id).toBe(folderId);
          expect(rawRow?.team_id).toBe(teamId1);
          expect(rawRow?.tmb_id).toBe(tmbId1);
          expect(rawRow?.delete_time).toBeNull();
          expect(rawRow?.is_deleted).toBe(0);
          const catRows = await obExecutor
            .selectFrom(AgentSkillCategoryTableName)
            .select(['category', 'position'])
            .where('skill_id', '=', skillId)
            .orderBy('position', 'asc')
            .execute();
          expect(catRows).toEqual([
            { category: AgentSkillCategoryEnum.coding, position: 0 },
            { category: AgentSkillCategoryEnum.tool, position: 1 }
          ]);
        }

        const systemSkill = await repo.create({
          data: {
            source: AgentSkillSourceEnum.system,
            name: 'System Builtin',
            description: 'Global helper',
            category: [AgentSkillCategoryEnum.search],
            createTime: new Date('2026-06-03T10:00:00.000Z'),
            updateTime: new Date('2026-06-03T10:00:00.000Z')
          }
        });
        expect(systemSkill.teamId).toBeUndefined();
        expect(systemSkill.tmbId).toBeUndefined();

        // 4. allowSystem 与租户隔离
        expect(await repo.findActiveById({ id: systemSkill._id, teamId: teamId1 })).toBeNull();
        expect(
          await repo.findActiveById({ id: systemSkill._id, teamId: teamId1, allowSystem: true })
        ).toEqual({
          ...systemSkill,
          currentRuntimeSkills: undefined
        });
        expect(
          await repo.findActiveById({
            id: systemSkill._id,
            teamId: teamId1,
            allowSystem: true,
            includeRuntimeSkills: true
          })
        ).toEqual(systemSkill);
        expect(await repo.findActiveById({ id: createdSkill._id, teamId: teamId2 })).toBeNull();
        expect(
          await repo.findActiveIdsByIds({
            ids: [createdSkill._id, systemSkill._id],
            teamId: teamId1,
            allowSystem: true
          })
        ).toEqual(expect.arrayContaining([createdSkill._id, systemSkill._id]));
        expect(
          await repo.findActiveIdsByIds({
            ids: [createdSkill._id, systemSkill._id],
            teamId: teamId1,
            allowSystem: false
          })
        ).toEqual([createdSkill._id]);
        expect(
          await repo.findActiveIdsByIds({
            ids: [createdSkill._id, systemSkill._id],
            teamId: teamId2,
            allowSystem: true
          })
        ).toEqual([systemSkill._id]);
        // 显式传入非法 teamId 时即使开启 allowSystem 也必须短路为空，不放行系统技能
        expect(
          await repo.findActiveById({
            id: systemSkill._id,
            teamId: 'bad-team',
            allowSystem: true
          })
        ).toBeNull();
        expect(
          await repo.findActiveIdsByIds({
            ids: [systemSkill._id],
            teamId: 'bad-team',
            allowSystem: true
          })
        ).toEqual([]);

        // 5. 局部元数据更新：仅修改传入字段，不覆写未传存量字段，并返回更新前头像窄快照
        const beforeSnapshot = await repo.updateMetadataById({
          id: skillId,
          teamId: teamId1,
          data: {
            name: 'Alpha Renamed',
            avatar: '/api/system/img/new-avatar.png'
          }
        });
        expect(beforeSnapshot).toEqual({
          _id: skillId,
          avatar: '/api/system/img/old-avatar.png'
        });
        const afterPartialUpdate = await repo.findActiveById({ id: skillId, teamId: teamId1 });
        expect(afterPartialUpdate?.name).toBe('Alpha Renamed');
        expect(afterPartialUpdate?.avatar).toBe('/api/system/img/new-avatar.png');
        expect(afterPartialUpdate?.description).toBe('First [searchable] skill');
        expect(afterPartialUpdate?.category).toEqual([
          AgentSkillCategoryEnum.coding,
          AgentSkillCategoryEnum.tool
        ]);

        // 6. iteratePendingCreationSkills + bindCurrentVersion + markCreationFailed 原子 CAS
        const pendingBefore = await Array.fromAsync(repo.iteratePendingCreationSkills());
        expect(pendingBefore.map((row) => row._id)).toEqual([skillId]);

        // 先设历史 creationPayload / creationError 确认 bindCurrentVersion(markReady: true) 同步清理
        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            AgentSkillMongoDoc,
            Model<AgentSkillMongoDoc>
          >(agentSkillMongoCollection);
          await model.collection.updateOne(
            { _id: new Types.ObjectId(skillId) },
            { $set: { creationPayload: { legacy: true }, creationError: 'transient' } }
          );
        } else {
          const obExecutor = getOceanBaseExecutor<AgentSkillDatabase>({
            datasource: 'main'
          });
          await obExecutor
            .updateTable(AgentSkillTableName)
            .set({ creation_error: 'transient' })
            .where('_id', '=', skillId)
            .executeTakeFirst();
        }
        expect(
          await repo.bindCurrentVersion({
            id: skillId,
            teamId: teamId1,
            data: {
              currentVersionId: versionId,
              runtimeSkills: [
                { name: 'sub-a', description: 'Sub A', path: 'skills/sub-a/SKILL.md' }
              ],
              markReady: true
            }
          })
        ).toBe(true);

        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            AgentSkillMongoDoc,
            Model<AgentSkillMongoDoc>
          >(agentSkillMongoCollection);
          const rawAfterReady = await model.collection.findOne({
            _id: new Types.ObjectId(skillId)
          });
          expect(Object.hasOwn(rawAfterReady ?? {}, 'creationError')).toBe(false);
          expect(Object.hasOwn(rawAfterReady?.currentRuntimeSkills?.[0] ?? {}, '_id')).toBe(false);
        } else {
          const obExecutor = getOceanBaseExecutor<AgentSkillDatabase>({
            datasource: 'main'
          });
          const rawAfterReady = await obExecutor
            .selectFrom(AgentSkillTableName)
            .select(['creation_error', 'creation_status'])
            .where('_id', '=', skillId)
            .executeTakeFirst();
          expect(rawAfterReady?.creation_error).toBeNull();
          expect(rawAfterReady?.creation_status).toBe(AgentSkillCreationStatusEnum.ready);
        }

        // 已 ready 且绑定版本的记录，markCreationFailed 必须原子拒绝
        expect(
          await repo.markCreationFailed({ id: skillId, teamId: teamId1, error: 'late error' })
        ).toBe(false);
        expect((await repo.findActiveById({ id: skillId }))?.creationStatus).toBe(
          AgentSkillCreationStatusEnum.ready
        );

        // 未绑定版本的 creating 记录可原子转为 failed
        const failingSkill = await repo.create({
          data: {
            source: AgentSkillSourceEnum.personal,
            name: 'Failing Skill',
            teamId: teamId1,
            tmbId: tmbId1,
            creationStatus: AgentSkillCreationStatusEnum.creating
          }
        });
        expect(
          await repo.markCreationFailed({
            id: failingSkill._id,
            teamId: teamId1,
            error: 'upload failed'
          })
        ).toBe(true);
        const failedLoaded = await repo.findActiveById({ id: failingSkill._id });
        expect(failedLoaded?.creationStatus).toBe(AgentSkillCreationStatusEnum.failed);
        expect(failedLoaded?.creationError).toBe('upload failed');

        // 7. listActive：regex 转义、ids ∩ allowedIds 交集、parentScope、排序与投影控制
        const searchRes = await repo.listActive({
          teamId: teamId1,
          source: AgentSkillSourceEnum.personal,
          searchKey: '[searchable]',
          category: AgentSkillCategoryEnum.coding,
          includeRuntimeSkills: true
        });
        expect(searchRes.total).toBe(1);
        expect(searchRes.list[0]?._id).toBe(skillId);
        expect(searchRes.list[0]?.currentRuntimeSkills).toEqual([
          { name: 'sub-a', description: 'Sub A', path: 'skills/sub-a/SKILL.md' }
        ]);

        const listWithoutRuntime = await repo.listActive({
          teamId: teamId1,
          ids: [skillId, folderId],
          allowedIds: [skillId],
          includeRuntimeSkills: false
        });
        expect(listWithoutRuntime.list.map((item) => item._id)).toEqual([skillId]);
        expect(listWithoutRuntime.list[0]?.currentRuntimeSkills).toBeUndefined();

        const rootAndFolderList = await repo.listActive({
          teamId: teamId1,
          parentScope: { mode: 'in', parentIds: [folderId], includeRoot: true },
          sort: AppListSortEnum.createTimeAsc,
          paged: true,
          offset: 0,
          limit: 600
        });
        expect(rootAndFolderList.total).toBe(3);
        expect(rootAndFolderList.list.map((item) => item._id)).toEqual([
          folderId,
          skillId,
          failingSkill._id
        ]);
        const offsetWithoutLimit = await repo.listActive({
          teamId: teamId1,
          parentScope: { mode: 'in', parentIds: [folderId], includeRoot: true },
          sort: AppListSortEnum.createTimeAsc,
          paged: true,
          offset: 1,
          includeTotal: false
        });
        expect(offsetWithoutLimit.list.map((item) => item._id)).toEqual([
          skillId,
          failingSkill._id
        ]);

        const createTimeDescList = await repo.listActive({
          teamId: teamId1,
          parentScope: { mode: 'in', parentIds: [folderId], includeRoot: true },
          sort: AppListSortEnum.createTimeDesc
        });
        expect(createTimeDescList.list.map((item) => item._id)).toEqual([
          failingSkill._id,
          skillId,
          folderId
        ]);

        expect(
          await repo.existsActivePersonalSkillInFolders({
            teamId: teamId1,
            skillIds: [skillId],
            parentIds: [folderId]
          })
        ).toBe(true);
        expect(
          await repo.existsActivePersonalSkillInFolders({
            teamId: teamId1,
            skillIds: [failingSkill._id],
            parentIds: [folderId]
          })
        ).toBe(false);

        // 8. 树遍历、移动、继承权限、祖先刷新、所有权转移与软硬删除
        const subFolder = await repo.create({
          data: {
            parentId: folderId,
            source: AgentSkillSourceEnum.personal,
            type: AgentSkillTypeEnum.folder,
            name: 'Sub Folder',
            teamId: teamId1,
            tmbId: tmbId1
          }
        });
        const nestedSkill = await repo.create({
          data: {
            parentId: subFolder._id,
            source: AgentSkillSourceEnum.personal,
            name: 'Nested Skill',
            teamId: teamId1,
            tmbId: tmbId1
          }
        });

        const subFolderB = await repo.create({
          data: {
            parentId: folderId,
            source: AgentSkillSourceEnum.personal,
            type: AgentSkillTypeEnum.folder,
            name: 'Sub Folder B',
            teamId: teamId1,
            tmbId: tmbId1
          }
        });
        const deepSubFolder = await repo.create({
          data: {
            parentId: subFolder._id,
            source: AgentSkillSourceEnum.personal,
            type: AgentSkillTypeEnum.folder,
            name: 'Deep Sub Folder',
            teamId: teamId1,
            tmbId: tmbId1
          }
        });
        const deepLeaf = await repo.create({
          data: {
            parentId: deepSubFolder._id,
            source: AgentSkillSourceEnum.personal,
            name: 'Deep Leaf',
            teamId: teamId1,
            tmbId: tmbId1
          }
        });
        const subFolderBLeaf = await repo.create({
          data: {
            parentId: subFolderB._id,
            source: AgentSkillSourceEnum.personal,
            name: 'Sub Folder B Leaf',
            teamId: teamId1,
            tmbId: tmbId1
          }
        });

        // 保持与原递归 findSkillAndAllChildren 一致的 DFS 顺序（先当前层直接子节点，再按序深度展开各子节点）
        const expectedSubtreeOrder = [
          folderId,
          skillId,
          subFolder._id,
          subFolderB._id,
          nestedSkill._id,
          deepSubFolder._id,
          deepLeaf._id,
          subFolderBLeaf._id
        ];
        const subtree = await repo.findSubtree({ teamId: teamId1, skillId: folderId });
        expect(subtree.map((item) => item._id)).toEqual(expectedSubtreeOrder);
        expect(
          await repo.findSubtree({ teamId: teamId1, skillId: folderId, fields: ['_id'] })
        ).toEqual(expectedSubtreeOrder.map((_id) => ({ _id })));
        const parentProjectedSubtree = await repo.findSubtree({
          teamId: teamId1,
          skillId: folderId,
          fields: ['_id', 'parentId']
        });
        expect(parentProjectedSubtree).toEqual([
          { _id: folderId, parentId: null },
          { _id: skillId, parentId: folderId },
          { _id: subFolder._id, parentId: folderId },
          { _id: subFolderB._id, parentId: folderId },
          { _id: nestedSkill._id, parentId: subFolder._id },
          { _id: deepSubFolder._id, parentId: subFolder._id },
          { _id: deepLeaf._id, parentId: deepSubFolder._id },
          { _id: subFolderBLeaf._id, parentId: subFolderB._id }
        ]);
        expect(Object.keys(parentProjectedSubtree[1]!)).toEqual(['_id', 'parentId']);

        const touchedAt = new Date('2026-07-01T00:00:00.000Z');
        const touched = await repo.touchUpdateTimeById({
          id: subFolder._id,
          teamId: teamId1,
          updateTime: touchedAt
        });
        expect(touched).toEqual({
          _id: subFolder._id,
          teamId: undefined,
          tmbId: undefined,
          parentId: folderId
        });
        expect((await repo.findActiveById({ id: subFolder._id }))?.updateTime).toEqual(touchedAt);

        expect(
          await repo.moveById({
            id: nestedSkill._id,
            teamId: teamId1,
            parentId: null,
            inheritPermission: false
          })
        ).toBe(true);
        expect(
          await repo.setInheritPermission({
            id: nestedSkill._id,
            teamId: teamId1,
            inheritPermission: true
          })
        ).toBe(true);
        // 团队条件与无 teamId 条件分别对应原 `updateOne({ _id, teamId })` 与 `updateOne({ _id })`
        expect(
          await repo.setInheritPermission({
            id: systemSkill._id,
            teamId: teamId1,
            inheritPermission: false
          })
        ).toBe(false);
        expect(
          await repo.setInheritPermission({
            id: systemSkill._id,
            inheritPermission: false
          })
        ).toBe(true);
        expect((await repo.findNodeById({ id: systemSkill._id }))?.inheritPermission).toBe(false);
        expect(
          await repo.setInheritPermission({
            id: systemSkill._id,
            inheritPermission: true
          })
        ).toBe(true);
        expect((await repo.findNodeById({ id: systemSkill._id }))?.inheritPermission).toBe(true);
        expect(
          await repo.updateOwnerAndInheritPermission({
            id: nestedSkill._id,
            teamId: teamId1,
            fromTmbId: createEntityId(),
            tmbId: tmbId2,
            inheritPermission: false
          })
        ).toBe(false);
        expect(
          await repo.updateOwnerAndInheritPermission({
            id: nestedSkill._id,
            teamId: teamId1,
            fromTmbId: tmbId1,
            tmbId: tmbId2,
            inheritPermission: false
          })
        ).toBe(true);
        // 历史缺失 tmbId 的技能可通过 fromTmbId: null 原子首次指定负责人，已有负责人后过期空值必须被拒
        const unownedSkill = await repo.create({
          data: {
            source: AgentSkillSourceEnum.personal,
            type: AgentSkillTypeEnum.skill,
            name: 'Unowned Legacy Skill',
            teamId: teamId1
          }
        });
        expect(
          await repo.updateOwnerAndInheritPermission({
            id: unownedSkill._id,
            teamId: teamId1,
            fromTmbId: null,
            tmbId: tmbId1,
            inheritPermission: false
          })
        ).toBe(true);
        expect(
          await repo.updateOwnerAndInheritPermission({
            id: unownedSkill._id,
            teamId: teamId1,
            fromTmbId: null,
            tmbId: tmbId2,
            inheritPermission: false
          })
        ).toBe(false);
        expect((await repo.findNodeById({ id: unownedSkill._id }))?.tmbId).toBe(tmbId1);
        expect(
          await repo.reassignOwnerByIds({
            teamId: teamId1,
            ids: [folderId, skillId],
            fromTmbId: tmbId1,
            toTmbId: tmbId2
          })
        ).toBe(2);

        const deletedAt = new Date('2026-07-02T00:00:00.000Z');
        expect(
          await repo.markDeletedByIds({
            ids: [folderId, skillId],
            teamId: teamId1,
            deleteTime: deletedAt
          })
        ).toBe(2);
        expect(
          await repo.findDeletedIdsByIds({
            ids: [folderId, skillId, subFolder._id],
            teamId: teamId1
          })
        ).toEqual(expect.arrayContaining([folderId, skillId]));
        expect(
          await repo.setInheritPermission({
            id: skillId,
            teamId: teamId1,
            inheritPermission: false
          })
        ).toBe(true);
        expect(
          (await Array.fromAsync(repo.iterateDeletionRoots())).map((row) => row._id)
        ).toContain(folderId);
        expect(await repo.findActiveById({ id: skillId })).toBeNull();
        expect(await repo.deleteByIds({ ids: [folderId, skillId], teamId: teamId1 })).toBe(2);
        expect(await repo.findTreeLinkById({ id: skillId, includeDeleted: true })).toBeNull();
      });

      it('handles >500 id chunks across read, existence, owner transfer, soft delete, and hard delete', async () => {
        const teamId = createEntityId();
        const fromTmbId = createEntityId();
        const toTmbId = createEntityId();
        const parentId = createEntityId();
        const count = 505;
        const now = new Date('2026-06-10T00:00:00.000Z');

        if (ctx.dialect === 'mongo') {
          const docs = Array.from({ length: count }, (_, idx) => ({
            _id: new Types.ObjectId(),
            parentId: new Types.ObjectId(parentId),
            type: AgentSkillTypeEnum.skill,
            inheritPermission: true,
            source: AgentSkillSourceEnum.personal,
            name: `chunk-skill-${idx}`,
            description: '',
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(fromTmbId),
            category: [],
            createTime: now,
            updateTime: now,
            deleteTime: null,
            currentRuntimeSkills: [],
            creationStatus: AgentSkillCreationStatusEnum.ready
          }));

          const model = getDbRuntime().bindMongoModel<
            AgentSkillMongoDoc,
            Model<AgentSkillMongoDoc>
          >(agentSkillMongoCollection);
          await model.collection.insertMany(docs);
          const ids = docs.map((doc) => doc._id.toHexString());

          expect(await repo.findSummariesByIds({ ids, teamId })).toHaveLength(count);
          expect(await repo.findNameStatusesByIds({ ids, includeDeleted: true })).toHaveLength(
            count
          );
          expect(await repo.findActiveIdsByIds({ ids, teamId, allowSystem: true })).toHaveLength(
            count
          );
          expect(
            await repo.findChildrenLinksByParentIds({
              teamId,
              parentIds: [parentId, ...ids.slice(0, 504)]
            })
          ).toHaveLength(count);
          expect(
            await repo.existsActivePersonalSkillInFolders({
              teamId,
              skillIds: ids,
              parentIds: [parentId]
            })
          ).toBe(true);
          expect(
            await repo.reassignOwnerByIds({
              teamId,
              ids,
              fromTmbId,
              toTmbId
            })
          ).toBe(count);
          expect(await repo.markDeletedByIds({ ids, teamId })).toBe(count);
          expect(await repo.findDeletedIdsByIds({ ids, teamId })).toHaveLength(count);
          expect(await repo.deleteByIds({ ids, teamId })).toBe(count);
          expect(await model.countDocuments({})).toBe(0);
          return;
        }

        const ids = Array.from({ length: count }, () => createEntityId());
        const obExecutor = getOceanBaseExecutor<AgentSkillDatabase>({
          datasource: 'main'
        });
        for (let offset = 0; offset < ids.length; offset += 250) {
          const slice = ids.slice(offset, offset + 250);
          await obExecutor
            .insertInto(AgentSkillTableName)
            .values(
              slice.map((skillId, idx) => ({
                _id: skillId,
                parent_id: parentId,
                type: AgentSkillTypeEnum.skill,
                inherit_permission: 1,
                source: AgentSkillSourceEnum.personal,
                name: `chunk-skill-${offset + idx}`,
                description: '',
                avatar: null,
                team_id: teamId,
                tmb_id: fromTmbId,
                create_time: now,
                update_time: now,
                delete_time: null,
                current_version_id: null,
                current_runtime_skills_json: '[]',
                creation_status: AgentSkillCreationStatusEnum.ready,
                creation_error: null
              }))
            )
            .execute();
          await obExecutor
            .insertInto(AgentSkillCategoryTableName)
            .values(
              slice.map((skillId) => ({
                skill_id: skillId,
                category: AgentSkillCategoryEnum.tool,
                position: 0
              }))
            )
            .execute();
        }

        expect(await repo.findSummariesByIds({ ids, teamId })).toHaveLength(count);
        expect(await repo.findNameStatusesByIds({ ids, includeDeleted: true })).toHaveLength(count);
        expect(await repo.findActiveIdsByIds({ ids, teamId, allowSystem: true })).toHaveLength(
          count
        );
        expect(
          await repo.findChildrenLinksByParentIds({
            teamId,
            parentIds: [parentId, ...ids.slice(0, 504)]
          })
        ).toHaveLength(count);
        expect(
          await repo.existsActivePersonalSkillInFolders({
            teamId,
            skillIds: ids,
            parentIds: [parentId]
          })
        ).toBe(true);
        expect(
          await repo.reassignOwnerByIds({
            teamId,
            ids,
            fromTmbId,
            toTmbId
          })
        ).toBe(count);
        expect(await repo.markDeletedByIds({ ids, teamId })).toBe(count);
        expect(await repo.findDeletedIdsByIds({ ids, teamId })).toHaveLength(count);
        expect(await repo.deleteByIds({ ids, teamId })).toBe(count);

        const remainingSkills = await obExecutor
          .selectFrom(AgentSkillTableName)
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .executeTakeFirstOrThrow();
        const remainingCategories = await obExecutor
          .selectFrom(AgentSkillCategoryTableName)
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .executeTakeFirstOrThrow();
        expect(Number(remainingSkills.count)).toBe(0);
        expect(Number(remainingCategories.count)).toBe(0);
      });

      it('paginates wide single-parent and multi-parent child/subtree reads without truncating tail categories', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const now = new Date('2026-06-12T00:00:00.000Z');
        const duplicateCategories = [
          AgentSkillCategoryEnum.tool,
          AgentSkillCategoryEnum.coding,
          AgentSkillCategoryEnum.tool
        ];
        const sortedIds = (length: number): string[] =>
          Array.from({ length }, () => createEntityId()).sort();

        // 1. 单父宽目录：501 个活跃子项 + 1 个已软删子项，第 500 条活跃子项携带多条重复分类。
        const wideRootId = createEntityId();
        const singleIds = sortedIds(502);
        const singleActiveIds = singleIds.slice(0, 501);
        const singleTailId = singleActiveIds[499];
        const singleDeletedId = singleIds[501];

        // 2. 多父合并宽层：2 个目录各含 300 个子项（合计 600 个），交错 ID 使两目录均跨越首页与续页，第 500 条带多条重复分类。
        const multiRootId = createEntityId();
        const multiFolderIds = sortedIds(2);
        const [folderAId, folderBId] = multiFolderIds;
        const multiLeafIds = sortedIds(600);
        const folderAChildIds = multiLeafIds.filter((_, idx) => idx % 2 === 0);
        const folderBChildIds = multiLeafIds.filter((_, idx) => idx % 2 === 1);
        const multiTailId = multiLeafIds[499];

        const seedRows = [
          {
            _id: wideRootId,
            parentId: null as string | null,
            type: AgentSkillTypeEnum.folder,
            name: 'wide-root',
            categories: [] as AgentSkillCategoryEnum[],
            deleteTime: null as Date | null
          },
          ...singleActiveIds.map((id, idx) => ({
            _id: id,
            parentId: wideRootId,
            type: AgentSkillTypeEnum.skill,
            name: `single-${idx}`,
            categories:
              id === singleTailId
                ? duplicateCategories
                : idx === 500
                  ? [AgentSkillCategoryEnum.coding]
                  : [AgentSkillCategoryEnum.tool],
            deleteTime: null as Date | null
          })),
          {
            _id: singleDeletedId,
            parentId: wideRootId,
            type: AgentSkillTypeEnum.skill,
            name: 'single-deleted',
            categories: [AgentSkillCategoryEnum.coding],
            deleteTime: now
          },
          {
            _id: multiRootId,
            parentId: null as string | null,
            type: AgentSkillTypeEnum.folder,
            name: 'multi-root',
            categories: [] as AgentSkillCategoryEnum[],
            deleteTime: null as Date | null
          },
          ...multiFolderIds.map((id, idx) => ({
            _id: id,
            parentId: multiRootId,
            type: AgentSkillTypeEnum.folder,
            name: `multi-folder-${idx}`,
            categories: [] as AgentSkillCategoryEnum[],
            deleteTime: null as Date | null
          })),
          ...multiLeafIds.map((id, idx) => ({
            _id: id,
            parentId: idx % 2 === 0 ? folderAId : folderBId,
            type: AgentSkillTypeEnum.skill,
            name: `multi-leaf-${idx}`,
            categories: id === multiTailId ? duplicateCategories : [AgentSkillCategoryEnum.tool],
            deleteTime: null as Date | null
          }))
        ];

        const expectedMultiOrder = [
          multiRootId,
          folderAId,
          folderBId,
          ...folderAChildIds,
          ...folderBChildIds
        ];

        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            AgentSkillMongoDoc,
            Model<AgentSkillMongoDoc>
          >(agentSkillMongoCollection);
          await model.collection.insertMany(
            seedRows.map((item) => ({
              _id: new Types.ObjectId(item._id),
              parentId: item.parentId ? new Types.ObjectId(item.parentId) : null,
              type: item.type,
              inheritPermission: true,
              source: AgentSkillSourceEnum.personal,
              name: item.name,
              description: '',
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              category: item.categories,
              createTime: now,
              updateTime: now,
              deleteTime: item.deleteTime,
              currentRuntimeSkills: [],
              creationStatus: AgentSkillCreationStatusEnum.ready
            }))
          );

          // Mongo 侧使用游标分批读取且不加 .sort({ _id: 1 })，避免冻结索引引入阻塞内存 SORT。
          const sortSpy = vi.spyOn(Query.prototype, 'sort');
          const cursorSpy = vi.spyOn(Query.prototype, 'cursor');
          try {
            const singleLinks = await repo.findChildrenLinksByParentIds({
              teamId,
              parentIds: [wideRootId]
            });
            expect(singleLinks.map((item) => item._id).sort()).toEqual(singleActiveIds);
            expect(sortSpy).not.toHaveBeenCalled();

            const singleLinksWithDeleted = await repo.findChildrenLinksByParentIds({
              teamId,
              parentIds: [wideRootId],
              includeDeleted: true
            });
            expect(singleLinksWithDeleted.map((item) => item._id).sort()).toEqual(singleIds);
            expect(sortSpy).not.toHaveBeenCalled();

            cursorSpy.mockClear();
            const singleNarrowSubtree = await repo.findSubtree({
              teamId,
              skillId: wideRootId,
              fields: ['parentId']
            });
            expect(singleNarrowSubtree.map((item) => item._id)).toEqual([
              wideRootId,
              ...singleActiveIds
            ]);
            expect(sortSpy).not.toHaveBeenCalled();
            expect(cursorSpy).toHaveBeenCalled();
            expect(
              cursorSpy.mock.calls.every(
                ([opts]) => opts?.batchSize === DEFAULT_AGENT_SKILL_CHILD_SCAN_BATCH_SIZE
              )
            ).toBe(true);

            cursorSpy.mockClear();
            const singleCatSubtree = await repo.findSubtree({
              teamId,
              skillId: wideRootId,
              fields: ['name', 'category']
            });
            expect(singleCatSubtree.map((item) => item._id)).toEqual([
              wideRootId,
              ...singleActiveIds
            ]);
            expect(singleCatSubtree.find((item) => item._id === singleTailId)?.category).toEqual(
              duplicateCategories
            );
            expect(
              singleCatSubtree.find((item) => item._id === singleActiveIds[500])?.category
            ).toEqual([AgentSkillCategoryEnum.coding]);
            expect(sortSpy).not.toHaveBeenCalled();
            expect(cursorSpy).toHaveBeenCalled();

            const multiLinks = await repo.findChildrenLinksByParentIds({
              teamId,
              parentIds: multiFolderIds
            });
            expect(multiLinks.map((item) => item._id).sort()).toEqual(multiLeafIds);
            expect(sortSpy).not.toHaveBeenCalled();

            cursorSpy.mockClear();
            const multiSubtree = await repo.findSubtree({
              teamId,
              skillId: multiRootId,
              fields: ['name', 'category']
            });
            expect(multiSubtree.map((item) => item._id)).toEqual(expectedMultiOrder);
            expect(multiSubtree.find((item) => item._id === multiTailId)?.category).toEqual(
              duplicateCategories
            );
            expect(sortSpy).not.toHaveBeenCalled();
            expect(cursorSpy).toHaveBeenCalled();
          } finally {
            sortSpy.mockRestore();
            cursorSpy.mockRestore();
          }
          return;
        }

        const obExecutor = getOceanBaseExecutor<AgentSkillDatabase>({
          datasource: 'main'
        });
        for (let offset = 0; offset < seedRows.length; offset += 250) {
          const slice = seedRows.slice(offset, offset + 250);
          await obExecutor
            .insertInto(AgentSkillTableName)
            .values(
              slice.map((item) => ({
                _id: item._id,
                parent_id: item.parentId,
                type: item.type,
                inherit_permission: 1,
                source: AgentSkillSourceEnum.personal,
                name: item.name,
                description: '',
                avatar: null,
                team_id: teamId,
                tmb_id: tmbId,
                create_time: now,
                update_time: now,
                delete_time: item.deleteTime,
                current_version_id: null,
                current_runtime_skills_json: '[]',
                creation_status: AgentSkillCreationStatusEnum.ready,
                creation_error: null
              }))
            )
            .execute();
          const categoryValues = slice.flatMap((item) =>
            item.categories.map((category, position) => ({
              skill_id: item._id,
              category,
              position
            }))
          );
          if (categoryValues.length > 0) {
            await obExecutor
              .insertInto(AgentSkillCategoryTableName)
              .values(categoryValues)
              .execute();
          }
        }

        const captured: Array<{
          sql: string;
          parameters: readonly unknown[];
          distinctIds: number;
        }> = [];
        const rawExecuteQuery = obExecutor
          .getExecutor()
          .executeQuery.bind(obExecutor.getExecutor());
        const execSpy = vi
          .spyOn(obExecutor.getExecutor(), 'executeQuery')
          .mockImplementation(async (compiledQuery) => {
            const res = await rawExecuteQuery(compiledQuery);
            const ids = new Set(
              res.rows
                .map((row) =>
                  row !== null && typeof row === 'object' && '_id' in row
                    ? String(row._id)
                    : undefined
                )
                .filter((id): id is string => id !== undefined)
            );
            captured.push({
              sql: compiledQuery.sql,
              parameters: compiledQuery.parameters,
              distinctIds: ids.size
            });
            return res;
          });
        try {
          const singleLinks = await repo.findChildrenLinksByParentIds({
            teamId,
            parentIds: [wideRootId]
          });
          expect(singleLinks.map((item) => item._id)).toEqual(singleActiveIds);
          expect(captured).toHaveLength(2);
          expect(
            captured.every((q) => q.distinctIds <= DEFAULT_AGENT_SKILL_CHILD_SCAN_BATCH_SIZE)
          ).toBe(true);
          expect(
            captured.every((q) => q.parameters.at(-1) === DEFAULT_AGENT_SKILL_CHILD_SCAN_BATCH_SIZE)
          ).toBe(true);
          expect(captured[1].sql).toMatch(/`_id` > \?/);

          captured.length = 0;
          const singleLinksWithDeleted = await repo.findChildrenLinksByParentIds({
            teamId,
            parentIds: [wideRootId],
            includeDeleted: true
          });
          expect(singleLinksWithDeleted.map((item) => item._id)).toEqual(singleIds);
          expect(captured).toHaveLength(2);
          expect(
            captured.every((q) => q.distinctIds <= DEFAULT_AGENT_SKILL_CHILD_SCAN_BATCH_SIZE)
          ).toBe(true);

          captured.length = 0;
          const singleCatSubtree = await repo.findSubtree({
            teamId,
            skillId: wideRootId,
            fields: ['name', 'category']
          });
          expect(singleCatSubtree.map((item) => item._id)).toEqual([
            wideRootId,
            ...singleActiveIds
          ]);
          expect(singleCatSubtree.find((item) => item._id === singleTailId)?.category).toEqual(
            duplicateCategories
          );
          expect(
            singleCatSubtree.find((item) => item._id === singleActiveIds[500])?.category
          ).toEqual([AgentSkillCategoryEnum.coding]);
          const singleChildSqls = captured.filter(
            (q) => q.sql.includes('`parent_id` =') || q.sql.includes('`parent_id` in')
          );
          // depth1 两页（500 + 1）+ depth2 两个父分片（500 + 1）
          expect(singleChildSqls).toHaveLength(4);
          expect(
            singleChildSqls.every((q) => q.distinctIds <= DEFAULT_AGENT_SKILL_CHILD_SCAN_BATCH_SIZE)
          ).toBe(true);
          expect(
            singleChildSqls.every((q) =>
              /from\s*\(\s*select\b[\s\S]*\blimit\s+\?\s*\)\s*as\s*`s`\s*left\s+join\s*`agent_skill_categories`/i.test(
                q.sql
              )
            )
          ).toBe(true);
          expect(singleChildSqls[1].sql).toMatch(/`_id` > \?/);

          captured.length = 0;
          const multiLinks = await repo.findChildrenLinksByParentIds({
            teamId,
            parentIds: multiFolderIds
          });
          // 多父查询按 fg_as_team_parent_del (parent_id, _id) 顺序分页返回完整集合
          expect(multiLinks.map((item) => item._id).sort()).toEqual(multiLeafIds);
          expect(captured).toHaveLength(2);
          expect(
            captured.every((q) => q.distinctIds <= DEFAULT_AGENT_SKILL_CHILD_SCAN_BATCH_SIZE)
          ).toBe(true);

          captured.length = 0;
          const multiSubtree = await repo.findSubtree({
            teamId,
            skillId: multiRootId,
            fields: ['name', 'category']
          });
          expect(multiSubtree.map((item) => item._id)).toEqual(expectedMultiOrder);
          expect(multiSubtree.find((item) => item._id === multiTailId)?.category).toEqual(
            duplicateCategories
          );
          const multiChildSqls = captured.filter((q) => q.sql.includes('`parent_id` in'));
          expect(
            multiChildSqls.every((q) => q.distinctIds <= DEFAULT_AGENT_SKILL_CHILD_SCAN_BATCH_SIZE)
          ).toBe(true);
        } finally {
          execSpy.mockRestore();
        }
      });

      it('normalizes legacy nullish fields symmetrically with query predicates and isolates corrupted rows', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const legacyMinimalId = createEntityId();
        const legacyNullsId = createEntityId();
        const corruptedNameId = createEntityId();
        const corruptedRuntimeId = createEntityId();

        if (ctx.dialect !== 'mongo') {
          await ctx.insertRawRow({
            table: AgentSkillTableName,
            row: {
              _id: legacyMinimalId,
              parent_id: null,
              type: null,
              inherit_permission: null,
              source: AgentSkillSourceEnum.personal,
              name: 'Legacy Minimal',
              description: null,
              avatar: null,
              team_id: teamId,
              tmb_id: tmbId,
              create_time: null,
              update_time: null,
              delete_time: null,
              current_version_id: null,
              current_runtime_skills_json: null,
              creation_status: null,
              creation_error: null
            }
          });
          await ctx.insertRawRow({
            table: AgentSkillTableName,
            row: {
              _id: legacyNullsId,
              parent_id: null,
              type: null,
              inherit_permission: null,
              source: AgentSkillSourceEnum.personal,
              name: 'Legacy Nulls',
              description: null,
              avatar: null,
              team_id: teamId,
              tmb_id: tmbId,
              create_time: null,
              update_time: null,
              delete_time: null,
              current_version_id: null,
              current_runtime_skills_json: JSON.stringify([
                { name: 'sub', description: null, path: 'SKILL.md' }
              ]),
              creation_status: null,
              creation_error: null
            }
          });
          await ctx.insertRawRow({
            table: AgentSkillTableName,
            row: {
              _id: corruptedNameId,
              parent_id: null,
              type: AgentSkillTypeEnum.skill,
              inherit_permission: 1,
              source: AgentSkillSourceEnum.personal,
              name: null,
              description: '',
              avatar: null,
              team_id: teamId,
              tmb_id: tmbId,
              create_time: null,
              update_time: null,
              delete_time: null,
              current_version_id: null,
              current_runtime_skills_json: '[]',
              creation_status: AgentSkillCreationStatusEnum.ready,
              creation_error: null
            }
          });
          await ctx.insertRawRow({
            table: AgentSkillTableName,
            row: {
              _id: corruptedRuntimeId,
              parent_id: null,
              type: AgentSkillTypeEnum.skill,
              inherit_permission: 1,
              source: AgentSkillSourceEnum.personal,
              name: 'Corrupted Runtime Array',
              description: '',
              avatar: '/img/keep.png',
              team_id: teamId,
              tmb_id: tmbId,
              create_time: null,
              update_time: null,
              delete_time: null,
              current_version_id: null,
              current_runtime_skills_json: JSON.stringify([{ name: 999, path: null }]),
              creation_status: AgentSkillCreationStatusEnum.ready,
              creation_error: null
            }
          });

          const minimal = await repo.findActiveById({ id: legacyMinimalId });
          expect(minimal).toEqual({
            _id: legacyMinimalId,
            parentId: null,
            type: AgentSkillTypeEnum.skill,
            inheritPermission: true,
            source: AgentSkillSourceEnum.personal,
            name: 'Legacy Minimal',
            description: '',
            avatar: undefined,
            teamId,
            tmbId,
            category: [],
            createTime: new Date(0),
            updateTime: new Date(0),
            deleteTime: null,
            currentVersionId: undefined,
            currentRuntimeSkills: undefined,
            creationStatus: AgentSkillCreationStatusEnum.ready,
            creationError: undefined
          });

          const withNulls = await repo.findActiveById({
            id: legacyNullsId,
            includeRuntimeSkills: true
          });
          expect(withNulls?.type).toBe(AgentSkillTypeEnum.skill);
          expect(withNulls?.creationStatus).toBe(AgentSkillCreationStatusEnum.ready);
          expect(withNulls?.currentRuntimeSkills).toEqual([
            { name: 'sub', description: '', path: 'SKILL.md' }
          ]);

          // 精确谓词等价：listActive({ type: 'skill', creationStatus: 'ready' }) 不命中 NULL
          const exactMatchRes = await repo.listActive({
            teamId,
            type: AgentSkillTypeEnum.skill,
            creationStatus: AgentSkillCreationStatusEnum.ready,
            paged: true,
            offset: 0,
            limit: 20
          });
          expect(exactMatchRes.list.map((i) => i._id)).toEqual([corruptedRuntimeId]);

          const allTeamRes = await repo.listActive({
            teamId,
            paged: true,
            offset: 0,
            limit: 20
          });
          expect(allTeamRes.list.map((item) => item._id)).toEqual(
            expect.arrayContaining([legacyMinimalId, legacyNullsId, corruptedRuntimeId])
          );
          expect(allTeamRes.list.map((item) => item._id)).not.toContain(corruptedNameId);

          await expect(repo.findActiveById({ id: corruptedNameId })).rejects.toBeInstanceOf(
            DbRecordCorruptedError
          );
          expect(
            (await repo.findActiveById({ id: corruptedRuntimeId }))?.currentRuntimeSkills
          ).toBeUndefined();
          await expect(
            repo.findActiveById({ id: corruptedRuntimeId, includeRuntimeSkills: true })
          ).rejects.toBeInstanceOf(DbRecordCorruptedError);

          expect(
            await repo.findActiveIdsByIds({
              ids: [corruptedNameId, corruptedRuntimeId, legacyMinimalId],
              teamId,
              allowSystem: true
            })
          ).toEqual(expect.arrayContaining([corruptedNameId, corruptedRuntimeId, legacyMinimalId]));
          expect(await repo.findActiveTeamScopeById({ id: corruptedNameId })).toEqual({
            _id: corruptedNameId,
            teamId,
            tmbId: undefined,
            parentId: null
          });

          // findSubtree 窄投影隔离脏字段；全投影 Fail-Fast；未知 type / 非法 inheritPermission / 环保护
          const dirtyRootId = createEntityId();
          const dirtyChildId = createEntityId();
          const dirtyLeafId = createEntityId();
          await ctx.insertRawRow({
            table: AgentSkillTableName,
            row: {
              _id: dirtyRootId,
              parent_id: null,
              type: AgentSkillTypeEnum.folder,
              inherit_permission: 1,
              source: AgentSkillSourceEnum.personal,
              name: 'OB Dirty Root',
              team_id: teamId,
              tmb_id: tmbId,
              delete_time: null
            }
          });
          await ctx.insertRawRow({
            table: AgentSkillTableName,
            row: {
              _id: dirtyChildId,
              parent_id: dirtyRootId,
              type: 'corrupted_type',
              inherit_permission: 2,
              source: AgentSkillSourceEnum.personal,
              name: null,
              avatar: '/img/ok.png',
              team_id: teamId,
              tmb_id: 'legacy-bad-tmb-id',
              current_runtime_skills_json: JSON.stringify([{ name: 123, path: null }]),
              delete_time: null
            }
          });
          await ctx.insertRawRow({
            table: AgentSkillCategoryTableName,
            row: { skill_id: dirtyChildId, category: 'corrupted_category', position: 0 }
          });
          await ctx.insertRawRow({
            table: AgentSkillTableName,
            row: {
              _id: dirtyLeafId,
              parent_id: dirtyChildId,
              type: AgentSkillTypeEnum.skill,
              inherit_permission: 1,
              source: AgentSkillSourceEnum.personal,
              name: 'OB Grandchild',
              team_id: teamId,
              tmb_id: tmbId,
              delete_time: null
            }
          });

          expect(
            await repo.findSubtree({
              teamId,
              skillId: dirtyRootId,
              fields: ['_id', 'type', 'avatar']
            })
          ).toEqual([
            { _id: dirtyRootId, type: AgentSkillTypeEnum.folder, avatar: undefined },
            { _id: dirtyChildId, type: UNKNOWN_ENUM_VALUE, avatar: '/img/ok.png' },
            { _id: dirtyLeafId, type: AgentSkillTypeEnum.skill, avatar: undefined }
          ]);
          expect(
            await repo.findSubtree({ teamId, skillId: dirtyRootId, fields: ['_id', 'category'] })
          ).toEqual([
            { _id: dirtyRootId, category: [] },
            { _id: dirtyChildId, category: [UNKNOWN_ENUM_VALUE] },
            { _id: dirtyLeafId, category: [] }
          ]);
          await expect(repo.findSubtree({ teamId, skillId: dirtyRootId })).rejects.toBeInstanceOf(
            DbRecordCorruptedError
          );
          await expect(
            repo.findChildrenLinksByParentIds({ teamId, parentIds: [dirtyRootId] })
          ).rejects.toBeInstanceOf(DbRecordCorruptedError);

          // 环保护
          const cycleA = createEntityId();
          const cycleB = createEntityId();
          await ctx.insertRawRow({
            table: AgentSkillTableName,
            row: {
              _id: cycleA,
              parent_id: cycleB,
              type: AgentSkillTypeEnum.folder,
              source: AgentSkillSourceEnum.personal,
              name: 'Cycle A',
              team_id: teamId,
              tmb_id: tmbId,
              delete_time: null
            }
          });
          await ctx.insertRawRow({
            table: AgentSkillTableName,
            row: {
              _id: cycleB,
              parent_id: cycleA,
              type: AgentSkillTypeEnum.folder,
              source: AgentSkillSourceEnum.personal,
              name: 'Cycle B',
              team_id: teamId,
              tmb_id: tmbId,
              delete_time: null
            }
          });
          const cyclic = await repo.findSubtree({ teamId, skillId: cycleA });
          expect(cyclic.map((i) => i._id)).toEqual([cycleA, cycleB]);
          return;
        }

        // 历史极简文档：缺 type / creationStatus / inheritPermission / description / category / deleteTime / createTime / updateTime / __v
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(legacyMinimalId),
            source: AgentSkillSourceEnum.personal,
            name: 'Legacy Minimal',
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            __v: 0
          }
        });

        // 历史显式 null 字段文档
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(legacyNullsId),
            parentId: null,
            type: null,
            inheritPermission: null,
            source: AgentSkillSourceEnum.personal,
            name: 'Legacy Nulls',
            description: null,
            avatar: null,
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            category: null,
            createTime: null,
            updateTime: null,
            deleteTime: null,
            currentVersionId: null,
            currentRuntimeSkills: [{ name: 'sub', description: null, path: 'SKILL.md' }],
            creationStatus: null,
            creationError: null
          }
        });

        // 损坏 name（非字符串）
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(corruptedNameId),
            source: AgentSkillSourceEnum.personal,
            name: 12345,
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            deleteTime: null
          }
        });

        // 仅 currentRuntimeSkills 损坏，但基础字段和头像均正常
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(corruptedRuntimeId),
            source: AgentSkillSourceEnum.personal,
            name: 'Corrupted Runtime Array',
            avatar: '/img/keep.png',
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            deleteTime: null,
            currentRuntimeSkills: [{ name: 999, path: null }]
          }
        });

        const minimal = await repo.findActiveById({ id: legacyMinimalId });
        expect(minimal).toEqual({
          _id: legacyMinimalId,
          parentId: null,
          type: AgentSkillTypeEnum.skill,
          inheritPermission: true,
          source: AgentSkillSourceEnum.personal,
          name: 'Legacy Minimal',
          description: '',
          avatar: undefined,
          teamId,
          tmbId,
          category: [],
          createTime: new Date(0),
          updateTime: new Date(0),
          deleteTime: null,
          currentVersionId: undefined,
          currentRuntimeSkills: undefined,
          creationStatus: AgentSkillCreationStatusEnum.ready,
          creationError: undefined
        });

        const minimalWithRuntime = await repo.findActiveById({
          id: legacyMinimalId,
          includeRuntimeSkills: true
        });
        expect(minimalWithRuntime?.currentRuntimeSkills).toEqual([]);

        const withNulls = await repo.findActiveById({
          id: legacyNullsId,
          includeRuntimeSkills: true
        });
        expect(withNulls?.type).toBe(AgentSkillTypeEnum.skill);
        expect(withNulls?.creationStatus).toBe(AgentSkillCreationStatusEnum.ready);
        expect(withNulls?.currentRuntimeSkills).toEqual([
          { name: 'sub', description: '', path: 'SKILL.md' }
        ]);

        // 精确谓词等价：listActive 按 type / creationStatus 过滤保持与原 Mongoose 精确匹配一致，不扩展命中 null/缺省字段
        const exactMatchRes = await repo.listActive({
          teamId,
          type: AgentSkillTypeEnum.skill,
          creationStatus: AgentSkillCreationStatusEnum.ready,
          paged: true,
          offset: 0,
          limit: 20
        });
        expect(exactMatchRes.list).toEqual([]);
        expect(exactMatchRes.total).toBe(0);

        const allTeamRes = await repo.listActive({
          teamId,
          paged: true,
          offset: 0,
          limit: 20
        });
        expect(allTeamRes.list.map((item) => item._id)).toEqual(
          expect.arrayContaining([legacyMinimalId, legacyNullsId, corruptedRuntimeId])
        );
        expect(allTeamRes.list.map((item) => item._id)).not.toContain(corruptedNameId);

        // 单条默认元数据读隔离损坏的 currentRuntimeSkills；显式开启 includeRuntimeSkills 或核心字段损坏时 Fail-Fast
        await expect(repo.findActiveById({ id: corruptedNameId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
        const corruptedRuntimeMeta = await repo.findActiveById({ id: corruptedRuntimeId });
        expect(corruptedRuntimeMeta?._id).toBe(corruptedRuntimeId);
        expect(corruptedRuntimeMeta?.name).toBe('Corrupted Runtime Array');
        expect(corruptedRuntimeMeta?.currentRuntimeSkills).toBeUndefined();
        await expect(
          repo.findActiveById({ id: corruptedRuntimeId, includeRuntimeSkills: true })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        // 权威只读 ID 归属查询（应用权限快照核验）与窄读视图不受无关脏字段（如 name 异常）阻断
        expect(
          await repo.findActiveIdsByIds({
            ids: [corruptedNameId, corruptedRuntimeId, legacyMinimalId],
            teamId,
            allowSystem: true
          })
        ).toEqual(expect.arrayContaining([corruptedNameId, corruptedRuntimeId, legacyMinimalId]));
        expect(await repo.findActiveTeamScopeById({ id: corruptedNameId })).toEqual({
          _id: corruptedNameId,
          teamId,
          tmbId: undefined,
          parentId: null
        });
        expect(
          await repo.updateMetadataById({
            id: corruptedRuntimeId,
            teamId,
            data: { name: 'Recovered Name' }
          })
        ).toEqual({
          _id: corruptedRuntimeId,
          avatar: '/img/keep.png'
        });

        // 权威目录树查询（findSubtree）：
        // 1) 显式窄投影（fields: ['_id', 'type', 'avatar'] / ['_id', 'parentId']）隔离无关历史脏字段（name/currentRuntimeSkills/category/creationStatus），
        //    不丢失脏子节点及其后代；省略 fields 时按完整 AgentSkillReadSchema Fail-Fast 校验。
        const dirtyTreeRootId = createEntityId();
        const dirtyTreeFolderId = createEntityId();
        const dirtyTreeLeafId = createEntityId();
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(dirtyTreeRootId),
            parentId: null,
            type: AgentSkillTypeEnum.folder,
            source: AgentSkillSourceEnum.personal,
            name: 'Dirty Tree Root',
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            deleteTime: null
          }
        });
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(dirtyTreeFolderId),
            parentId: new Types.ObjectId(dirtyTreeRootId),
            type: AgentSkillTypeEnum.folder,
            source: AgentSkillSourceEnum.personal,
            name: 12345,
            avatar: '/img/folder-ok.png',
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            category: ['corrupted_category'],
            creationStatus: 'broken_status',
            currentRuntimeSkills: [{ name: 123, path: null }],
            deleteTime: null
          }
        });
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(dirtyTreeLeafId),
            parentId: new Types.ObjectId(dirtyTreeFolderId),
            type: AgentSkillTypeEnum.skill,
            source: AgentSkillSourceEnum.personal,
            name: 'Grandchild Skill',
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            deleteTime: null
          }
        });
        const deleteTargetSubtree = await repo.findSubtree({
          teamId,
          skillId: dirtyTreeRootId,
          fields: ['_id', 'type', 'avatar']
        });
        expect(deleteTargetSubtree).toEqual([
          { _id: dirtyTreeRootId, type: AgentSkillTypeEnum.folder, avatar: undefined },
          {
            _id: dirtyTreeFolderId,
            type: AgentSkillTypeEnum.folder,
            avatar: '/img/folder-ok.png'
          },
          { _id: dirtyTreeLeafId, type: AgentSkillTypeEnum.skill, avatar: undefined }
        ]);
        const parentOnlySubtree = await repo.findSubtree({
          teamId,
          skillId: dirtyTreeRootId,
          fields: ['_id', 'parentId']
        });
        expect(parentOnlySubtree).toEqual([
          { _id: dirtyTreeRootId, parentId: null },
          { _id: dirtyTreeFolderId, parentId: dirtyTreeRootId },
          { _id: dirtyTreeLeafId, parentId: dirtyTreeFolderId }
        ]);
        await expect(repo.findSubtree({ teamId, skillId: dirtyTreeRootId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );

        // 2) 极窄树边视图（findChildrenLinksByParentIds / findTreeLinkById）与 5 字段摘要视图隔离缺失 source / 非法 tmbId：
        const legacyTeamId = createEntityId();
        const legacyParentId = createEntityId();
        const missingSourceSkillId = createEntityId();
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(missingSourceSkillId),
            parentId: new Types.ObjectId(legacyParentId),
            type: AgentSkillTypeEnum.skill,
            teamId: new Types.ObjectId(legacyTeamId),
            tmbId: 'legacy-bad-tmb-id',
            deleteTime: null
          }
        });
        const summariesWithLegacyRow = await repo.findSummariesByIds({
          ids: [missingSourceSkillId],
          teamId: legacyTeamId,
          includeDeleted: true
        });
        expect(summariesWithLegacyRow).toEqual([
          {
            _id: missingSourceSkillId,
            name: '',
            avatar: undefined,
            type: AgentSkillTypeEnum.skill,
            deleteTime: null
          }
        ]);
        const linksWithLegacyRow = await repo.findChildrenLinksByParentIds({
          teamId: legacyTeamId,
          parentIds: [legacyParentId],
          includeDeleted: true
        });
        expect(linksWithLegacyRow.map((item) => item._id)).toContain(missingSourceSkillId);
        expect(
          (await repo.listTeamTransferItems({ teamId: legacyTeamId, includeDeleted: true })).map(
            (item) => item._id
          )
        ).toContain(missingSourceSkillId);
        expect(await repo.listTeamIds({ teamId: legacyTeamId, includeDeleted: true })).toContain(
          missingSourceSkillId
        );

        // 2b) 极窄 ID / 名称删除态 / 成员转移视图隔离历史数值 avatar（及无关展示字段）
        const dirtyAvatarTeamId = createEntityId();
        const dirtyAvatarFolderId = createEntityId();
        const dirtyAvatarSkillId = createEntityId();
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(dirtyAvatarFolderId),
            parentId: null,
            type: AgentSkillTypeEnum.folder,
            source: AgentSkillSourceEnum.personal,
            name: 'Dirty Avatar Folder',
            teamId: new Types.ObjectId(dirtyAvatarTeamId),
            tmbId: new Types.ObjectId(tmbId),
            deleteTime: null
          }
        });
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(dirtyAvatarSkillId),
            parentId: new Types.ObjectId(dirtyAvatarFolderId),
            type: AgentSkillTypeEnum.skill,
            source: AgentSkillSourceEnum.personal,
            name: 'Legacy Numeric Avatar Skill',
            avatar: 12345,
            teamId: new Types.ObjectId(dirtyAvatarTeamId),
            tmbId: new Types.ObjectId(tmbId),
            deleteTime: null
          }
        });
        expect(
          await repo.findSubtree({
            teamId: dirtyAvatarTeamId,
            skillId: dirtyAvatarFolderId,
            fields: ['_id']
          })
        ).toEqual([{ _id: dirtyAvatarFolderId }, { _id: dirtyAvatarSkillId }]);
        expect(
          await repo.findNameStatusesByIds({
            ids: [dirtyAvatarSkillId],
            includeDeleted: true
          })
        ).toEqual([
          {
            _id: dirtyAvatarSkillId,
            name: 'Legacy Numeric Avatar Skill',
            deleteTime: null
          }
        ]);
        expect(
          await repo.listTeamTransferItems({
            teamId: dirtyAvatarTeamId,
            tmbId,
            includeDeleted: true
          })
        ).toEqual(
          expect.arrayContaining([
            {
              _id: dirtyAvatarSkillId,
              name: 'Legacy Numeric Avatar Skill',
              type: AgentSkillTypeEnum.skill,
              deleteTime: null
            }
          ])
        );
        expect(await repo.listTeamIds({ teamId: dirtyAvatarTeamId, includeDeleted: true })).toEqual(
          expect.arrayContaining([dirtyAvatarFolderId, dirtyAvatarSkillId])
        );

        // 2c) 个人文件夹列表与路径窄视图隔离未消费脏字段（tmbId / inheritPermission / source / avatar），
        //     且展示回表（findSummariesByIds / findNameStatusesByIds / listTeamTransferItems）容错归一化非关键展示字段、绝不静默丢行
        const dirtyDisplayTeamId = createEntityId();
        const dirtyFolder1Id = createEntityId();
        const dirtyFolder2Id = createEntityId();
        const dirtyFolder3Id = createEntityId();
        const dirtyTargetSkillId = createEntityId();
        const dirtyNameSkillId = createEntityId();
        const dirtyTypeSkillId = createEntityId();
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(dirtyFolder1Id),
            parentId: null,
            type: AgentSkillTypeEnum.folder,
            source: AgentSkillSourceEnum.personal,
            name: 'Clean Folder',
            avatar: '/img/folder.png',
            teamId: new Types.ObjectId(dirtyDisplayTeamId),
            tmbId: new Types.ObjectId(tmbId),
            inheritPermission: true,
            deleteTime: null
          }
        });
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(dirtyFolder2Id),
            parentId: new Types.ObjectId(dirtyFolder1Id),
            type: AgentSkillTypeEnum.folder,
            source: AgentSkillSourceEnum.personal,
            name: 'Dirty Tmb Folder',
            avatar: 12345,
            teamId: new Types.ObjectId(dirtyDisplayTeamId),
            tmbId: 'legacy-bad-tmb-id',
            deleteTime: null
          }
        });
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(dirtyFolder3Id),
            parentId: new Types.ObjectId(dirtyFolder2Id),
            type: AgentSkillTypeEnum.folder,
            source: AgentSkillSourceEnum.personal,
            name: 'Dirty Inherit Folder',
            teamId: new Types.ObjectId(dirtyDisplayTeamId),
            tmbId: new Types.ObjectId(tmbId),
            inheritPermission: 'true',
            deleteTime: null
          }
        });
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(dirtyTargetSkillId),
            parentId: new Types.ObjectId(dirtyFolder2Id),
            type: AgentSkillTypeEnum.skill,
            name: 'Missing Source Target',
            avatar: 12345,
            teamId: new Types.ObjectId(dirtyDisplayTeamId),
            tmbId: 'legacy-bad-tmb-id',
            deleteTime: null
          }
        });
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(dirtyTypeSkillId),
            parentId: null,
            type: 'legacy_unknown',
            source: AgentSkillSourceEnum.personal,
            name: 'Legacy Unknown Type Skill',
            avatar: 12345,
            teamId: new Types.ObjectId(dirtyDisplayTeamId),
            tmbId: new Types.ObjectId(tmbId),
            deleteTime: null
          }
        });
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(dirtyNameSkillId),
            parentId: null,
            type: AgentSkillTypeEnum.skill,
            source: AgentSkillSourceEnum.personal,
            name: 12345,
            teamId: new Types.ObjectId(dirtyDisplayTeamId),
            tmbId: new Types.ObjectId(tmbId),
            deleteTime: null
          }
        });

        const personalFolders = await repo.listActivePersonalFolders({
          teamId: dirtyDisplayTeamId
        });
        expect(personalFolders).toHaveLength(3);
        expect(personalFolders.map((item) => item._id).sort()).toEqual(
          [dirtyFolder1Id, dirtyFolder2Id, dirtyFolder3Id].sort()
        );
        expect(personalFolders.find((item) => item._id === dirtyFolder2Id)).toEqual({
          _id: dirtyFolder2Id,
          parentId: dirtyFolder1Id,
          name: 'Dirty Tmb Folder',
          avatar: undefined
        });

        expect(
          await repo.findFolderPathNodeById({
            id: dirtyTargetSkillId,
            teamId: dirtyDisplayTeamId
          })
        ).toEqual({
          _id: dirtyTargetSkillId,
          parentId: dirtyFolder2Id,
          name: 'Missing Source Target'
        });
        expect(
          await repo.findFolderPathNodeById({
            id: dirtyFolder2Id,
            teamId: dirtyDisplayTeamId,
            type: AgentSkillTypeEnum.folder,
            source: AgentSkillSourceEnum.personal
          })
        ).toEqual({
          _id: dirtyFolder2Id,
          parentId: dirtyFolder1Id,
          name: 'Dirty Tmb Folder'
        });

        const tolerantSummaries = await repo.findSummariesByIds({
          ids: [dirtyTargetSkillId, dirtyTypeSkillId, dirtyNameSkillId],
          teamId: dirtyDisplayTeamId,
          includeDeleted: true
        });
        expect(tolerantSummaries).toHaveLength(3);
        expect(tolerantSummaries).toEqual(
          expect.arrayContaining([
            {
              _id: dirtyTargetSkillId,
              name: 'Missing Source Target',
              avatar: undefined,
              type: AgentSkillTypeEnum.skill,
              deleteTime: null
            },
            {
              _id: dirtyTypeSkillId,
              name: 'Legacy Unknown Type Skill',
              avatar: undefined,
              type: AgentSkillTypeEnum.skill,
              deleteTime: null
            },
            {
              _id: dirtyNameSkillId,
              name: '',
              avatar: undefined,
              type: AgentSkillTypeEnum.skill,
              deleteTime: null
            }
          ])
        );
        expect(
          await repo.findNameStatusesByIds({
            ids: [dirtyNameSkillId, dirtyTypeSkillId],
            includeDeleted: true
          })
        ).toEqual(
          expect.arrayContaining([
            { _id: dirtyNameSkillId, name: undefined, deleteTime: null },
            { _id: dirtyTypeSkillId, name: 'Legacy Unknown Type Skill', deleteTime: null }
          ])
        );

        // 3) 权威读（findSubtree / findChildrenLinksByParentIds / findSummariesByIds / findNameStatusesByIds / listTeamTransferItems）
        //    遇自身投影核心字段损坏时 Fail-Fast，避免静默丢行误标已删除；纯 ID 读不投影无关展示字段
        const corruptSubtreeRootId = createEntityId();
        const corruptSubtreeChildId = createEntityId();
        const corruptDeleteTimeSkillId = createEntityId();
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(corruptSubtreeRootId),
            parentId: null,
            type: AgentSkillTypeEnum.folder,
            source: AgentSkillSourceEnum.personal,
            name: 'Corrupt Core Root',
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            deleteTime: null
          }
        });
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(corruptSubtreeChildId),
            parentId: new Types.ObjectId(corruptSubtreeRootId),
            type: 'corrupted_type',
            source: AgentSkillSourceEnum.personal,
            name: 42,
            avatar: 99,
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            deleteTime: null
          }
        });
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(corruptDeleteTimeSkillId),
            parentId: null,
            type: AgentSkillTypeEnum.skill,
            source: AgentSkillSourceEnum.personal,
            name: 'Corrupt DeleteTime Skill',
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            deleteTime: 'not-a-date'
          }
        });
        expect(
          await repo.findSubtree({ teamId, skillId: corruptSubtreeRootId, fields: ['_id'] })
        ).toEqual([{ _id: corruptSubtreeRootId }, { _id: corruptSubtreeChildId }]);
        expect(await repo.listTeamIds({ teamId, includeDeleted: true })).toEqual(
          expect.arrayContaining([corruptSubtreeRootId, corruptSubtreeChildId])
        );
        await expect(
          repo.findSubtree({
            teamId,
            skillId: corruptSubtreeRootId,
            fields: ['_id', 'type', 'avatar']
          })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        await expect(
          repo.findSubtree({ teamId, skillId: corruptSubtreeRootId })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        // 跨版本未知 type 在树结构边视图中降级为 'unknown'（不再阻断目录遍历）；但非枚举核心结构字段（如 inheritPermission）损坏仍 Fail-Fast
        expect(
          await repo.findChildrenLinksByParentIds({ teamId, parentIds: [corruptSubtreeRootId] })
        ).toEqual([
          {
            _id: corruptSubtreeChildId,
            parentId: corruptSubtreeRootId,
            type: UNKNOWN_ENUM_VALUE,
            inheritPermission: true
          }
        ]);
        const corruptBoolParentId = createEntityId();
        const corruptBoolChildId = createEntityId();
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(corruptBoolChildId),
            parentId: new Types.ObjectId(corruptBoolParentId),
            type: AgentSkillTypeEnum.skill,
            source: AgentSkillSourceEnum.personal,
            inheritPermission: 'not-a-boolean',
            name: 'Corrupt Inherit Bool',
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            deleteTime: null
          }
        });
        await expect(
          repo.findChildrenLinksByParentIds({ teamId, parentIds: [corruptBoolParentId] })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        await expect(
          repo.findSummariesByIds({
            ids: [corruptDeleteTimeSkillId],
            teamId,
            includeDeleted: true
          })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        await expect(
          repo.findNameStatusesByIds({
            ids: [corruptDeleteTimeSkillId],
            includeDeleted: true
          })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        await expect(
          repo.listTeamTransferItems({ teamId, includeDeleted: true })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        // 环路保护：findSubtree 遇到异常自环或双节点环时不死循环
        const cycleA = createEntityId();
        const cycleB = createEntityId();
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(cycleA),
            parentId: new Types.ObjectId(cycleB),
            type: AgentSkillTypeEnum.folder,
            source: AgentSkillSourceEnum.personal,
            name: 'Cycle A',
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            deleteTime: null
          }
        });
        await ctx.insertRawRow({
          table: AgentSkillCollectionName,
          row: {
            _id: new Types.ObjectId(cycleB),
            parentId: new Types.ObjectId(cycleA),
            type: AgentSkillTypeEnum.folder,
            source: AgentSkillSourceEnum.personal,
            name: 'Cycle B',
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            deleteTime: null
          }
        });
        const cyclicSubtree = await repo.findSubtree({ teamId, skillId: cycleA });
        expect(cyclicSubtree.map((item) => item._id)).toEqual([cycleA, cycleB]);
        expect(await repo.findSubtree({ teamId, skillId: cycleA, fields: ['_id'] })).toEqual([
          { _id: cycleA },
          { _id: cycleB }
        ]);
      });

      it('commits with afterCommit, supports ordinary ClientSession, and rolls back active tx writes', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();

        // 1. 普通非事务 ClientSession 透传（MongoDB）或基础记录准备（OceanBase）
        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            AgentSkillMongoDoc,
            Model<AgentSkillMongoDoc>
          >(agentSkillMongoCollection);
          const plainSession = await model.db.startSession();
          try {
            const { session: nonTxSession } = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: plainSession
            });
            const created = await repo.create({
              data: {
                source: AgentSkillSourceEnum.personal,
                name: 'plain-session-skill',
                teamId,
                tmbId
              },
              tx: nonTxSession
            });
            expect(
              await repo.findActiveById({
                id: created._id,
                includeRuntimeSkills: true,
                tx: nonTxSession
              })
            ).toEqual(created);
          } finally {
            await plainSession.endSession();
          }
        } else {
          await repo.create({
            data: {
              source: AgentSkillSourceEnum.personal,
              name: 'baseline-skill',
              teamId,
              tmbId
            }
          });
        }

        // 2. 活跃事务提交与事务内 listActive(paged: true) 串行读（忽略 useReadReplica）
        const events: string[] = [];
        const committed = await runInTransaction(
          async (tx) => {
            const created = await repo.create({
              data: {
                source: AgentSkillSourceEnum.personal,
                name: 'tx-committed',
                teamId,
                tmbId
              },
              tx
            });
            const inTxPage = await repo.listActive({
              teamId,
              paged: true,
              offset: 0,
              limit: 10,
              tx,
              useReadReplica: true
            });
            expect(inTxPage.total).toBe(2);
            expect(inTxPage.list.some((item) => item._id === created._id)).toBe(true);
            tx.afterCommit(() => {
              events.push(`committed:${created._id}`);
            });
            return created;
          },
          { repos: [AgentSkillRepoToken] }
        );
        expect(events).toEqual([`committed:${committed._id}`]);

        // 3. 活跃事务回滚
        const abortedHook = vi.fn<() => void>();
        await expect(
          runInTransaction(
            async (tx) => {
              await repo.updateMetadataById({
                id: committed._id,
                teamId,
                data: { name: 'rolled-back-name' },
                tx
              });
              await repo.markDeletedByIds({ ids: [committed._id], teamId, tx });
              tx.afterCommit(abortedHook);
              throw new Error('simulated agentSkill tx rollback');
            },
            { repos: [AgentSkillRepoToken] }
          )
        ).rejects.toThrow('simulated agentSkill tx rollback');

        expect(abortedHook).not.toHaveBeenCalled();
        const afterRollback = await repo.findActiveById({
          id: committed._id,
          teamId,
          useReadReplica: true
        });
        expect(afterRollback?.name).toBe('tx-committed');
        expect(afterRollback?.deleteTime).toBeNull();
      });

      it('maintains dual-engine parity for ER categories, special-char searchKey, unbounded offset paging, and same-owner transfer', async () => {
        const teamId = createEntityId();
        const otherTeamId = createEntityId();
        const tmbId = createEntityId();

        // 1. 多分类有序落库、批次回填、局部更新保序/清空与去重
        const skillA = await repo.create({
          data: {
            source: AgentSkillSourceEnum.personal,
            name: '100% Exact Search (v1)',
            description: 'foo_bar bang! back\\slash [bracket] 智能体技能 Alpha',
            teamId,
            tmbId,
            category: [AgentSkillCategoryEnum.tool, AgentSkillCategoryEnum.coding],
            createTime: new Date('2026-06-01T00:00:00Z'),
            updateTime: new Date('2026-06-03T00:00:00Z')
          }
        });
        const skillB = await repo.create({
          data: {
            source: AgentSkillSourceEnum.personal,
            name: '1000 Wildcard Decoy',
            description: 'fooXbar should not match literal underscore',
            teamId,
            tmbId,
            category: [AgentSkillCategoryEnum.data],
            createTime: new Date('2026-06-02T00:00:00Z'),
            updateTime: new Date('2026-06-02T00:00:00Z')
          }
        });
        const skillC = await repo.create({
          data: {
            source: AgentSkillSourceEnum.personal,
            name: 'Third Page Item',
            description: 'plain text',
            teamId,
            tmbId,
            category: [AgentSkillCategoryEnum.search, AgentSkillCategoryEnum.tool],
            createTime: new Date('2026-06-03T00:00:00Z'),
            updateTime: new Date('2026-06-01T00:00:00Z')
          }
        });

        expect((await repo.findActiveById({ id: skillA._id }))?.category).toEqual([
          AgentSkillCategoryEnum.tool,
          AgentSkillCategoryEnum.coding
        ]);

        // 部分更新未传 category 时保留既有分类顺序
        await repo.updateMetadataById({
          id: skillA._id,
          teamId,
          data: {
            name: '100% Exact Search (v1) Updated',
            updateTime: new Date('2026-06-03T00:00:00Z')
          }
        });
        expect((await repo.findActiveById({ id: skillA._id }))?.category).toEqual([
          AgentSkillCategoryEnum.tool,
          AgentSkillCategoryEnum.coding
        ]);

        // 传入新 category 原子替换顺序
        await repo.updateMetadataById({
          id: skillA._id,
          teamId,
          data: {
            category: [AgentSkillCategoryEnum.search, AgentSkillCategoryEnum.data],
            updateTime: new Date('2026-06-03T00:00:00Z')
          }
        });
        expect((await repo.findActiveById({ id: skillA._id }))?.category).toEqual([
          AgentSkillCategoryEnum.search,
          AgentSkillCategoryEnum.data
        ]);

        // 传入空数组清空分类
        await repo.updateMetadataById({
          id: skillB._id,
          teamId,
          data: {
            category: [],
            updateTime: new Date('2026-06-02T00:00:00Z')
          }
        });
        expect((await repo.findActiveById({ id: skillB._id }))?.category).toEqual([]);

        // 重复分类与原始顺序在双引擎均严格保留（ER 子表主键为 (skill_id, position)）
        const dupCatSkill = await repo.create({
          data: {
            source: AgentSkillSourceEnum.personal,
            name: 'Dup Category Skill',
            teamId,
            tmbId,
            category: [
              AgentSkillCategoryEnum.tool,
              AgentSkillCategoryEnum.coding,
              AgentSkillCategoryEnum.tool
            ]
          }
        });
        expect(dupCatSkill.category).toEqual([
          AgentSkillCategoryEnum.tool,
          AgentSkillCategoryEnum.coding,
          AgentSkillCategoryEnum.tool
        ]);
        expect((await repo.findActiveById({ id: dupCatSkill._id }))?.category).toEqual([
          AgentSkillCategoryEnum.tool,
          AgentSkillCategoryEnum.coding,
          AgentSkillCategoryEnum.tool
        ]);
        await repo.updateMetadataById({
          id: dupCatSkill._id,
          teamId,
          data: {
            category: [AgentSkillCategoryEnum.data, AgentSkillCategoryEnum.data],
            updateTime: new Date('2026-06-01T12:00:00Z')
          }
        });
        expect((await repo.findActiveById({ id: dupCatSkill._id }))?.category).toEqual([
          AgentSkillCategoryEnum.data,
          AgentSkillCategoryEnum.data
        ]);
        if (ctx.dialect === 'oceanbase') {
          const catExecutor = getOceanBaseExecutor<AgentSkillDatabase>({
            datasource: 'main'
          });
          const bCatRows = await catExecutor
            .selectFrom(AgentSkillCategoryTableName)
            .select(['skill_id'])
            .where('skill_id', '=', skillB._id)
            .execute();
          expect(bCatRows).toHaveLength(0);
        }
        expect(await repo.deleteByIds({ ids: [dupCatSkill._id], teamId })).toBe(1);

        // 2. searchKey 特殊字符精确转义与大小写不敏感、中文检索（防 % _ 误匹配通配符）
        for (const searchKey of [
          '100%',
          'foo_bar',
          'bang!',
          'back\\slash',
          '(v1)',
          '[bracket]',
          'ALPHA',
          '智能体技能'
        ]) {
          const matched = await repo.listActive({ teamId, searchKey });
          expect(matched.list.map((i) => i._id)).toEqual([skillA._id]);
        }

        // 2b. Unicode 大小写不敏感检索双端对齐（兼容 4.3.3 utf8mb4_bin + REGEXP_LIKE 'c'；覆盖 U+0130/组合点、希腊字母、重音、全半角、假名、圆圈数字、正则元字符及 name/description）
        const unicodeTeamId = createEntityId();
        const createUnicodeSkill = (name: string, description: string, day: number) =>
          repo.create({
            data: {
              source: AgentSkillSourceEnum.personal,
              name,
              description,
              teamId: unicodeTeamId,
              tmbId,
              createTime: new Date(`2026-06-${String(day).padStart(2, '0')}T00:00:00Z`),
              updateTime: new Date(`2026-06-${String(day).padStart(2, '0')}T00:00:00Z`)
            }
          });
        const skillIstanbulName = await createUnicodeSkill('İstanbul', '', 10);
        const skillIstanbulDesc = await createUnicodeSkill('plain', 'İstanbul', 11);
        const skillCombiningName = await createUnicodeSkill('i\u0307stanbul', '', 12);
        const skillCombiningDesc = await createUnicodeSkill('plain', 'pre i\u0307stanbul post', 13);
        const skillAsciiIstanbul = await createUnicodeSkill('istanbul', 'istanbul', 14);
        const skillGreek = await createUnicodeSkill('ΟΣ', 'ΟΣ', 15);
        const skillCafeName = await createUnicodeSkill('café', '', 16);
        const skillCafeDesc = await createUnicodeSkill('plain', 'CAFÉ', 17);
        const skillCafePlain = await createUnicodeSkill('cafe', 'cafe', 18);
        const skillHalfAlpha = await createUnicodeSkill('研发A组', '研发A组', 19);
        const skillFullAlpha = await createUnicodeSkill('研发Ａ组', '研发Ａ组', 20);
        const skillHalfDigit = await createUnicodeSkill('部门1', '分组1', 21);
        const skillFullDigit = await createUnicodeSkill('部门１', '部门１', 22);
        const skillKata = await createUnicodeSkill('営業カナ', '営業カナ', 23);
        const skillHira = await createUnicodeSkill('営業かな', '営業かな', 24);
        const skillHalfKata = await createUnicodeSkill('営業ｶﾅ', '営業ｶﾅ', 25);
        const skillCircled = await createUnicodeSkill('分组①', '分组①', 26);
        const skillMetaName = await createUnicodeSkill('op \\[]().*+?^$| ok', '', 27);
        const skillMetaDesc = await createUnicodeSkill('plain', 'op \\[]().*+?^$| ok', 28);
        const skillSharpS = await createUnicodeSkill('Straße', 'ẞ', 29);
        const skillSpecialFold = await createUnicodeSkill('KµÅ', 'KΜÅ', 30);
        const skillRamHornLower = await createUnicodeSkill('ram_ɤ', '', 1);
        const skillRamHornUpper = await createUnicodeSkill('ram_Ɤ', '', 2);
        const skillCyrillicLower = await createUnicodeSkill('cyr_Ᲊ', '', 3);
        const skillCyrillicUpper = await createUnicodeSkill('cyr_ᲊ', '', 4);
        const skillLiteralBackslashZero = await createUnicodeSkill('a\\0b', '', 5);

        const assertSearchIds = async (searchKey: string, expectedIds: string[]) => {
          const res = await repo.listActive({
            teamId: unicodeTeamId,
            searchKey,
            sort: AppListSortEnum.updateTimeDesc
          });
          expect(res.total, `searchKey=${JSON.stringify(searchKey)} total`).toBe(
            expectedIds.length
          );
          expect(
            res.list.map((item) => item._id).sort(),
            `searchKey=${JSON.stringify(searchKey)} ids`
          ).toEqual([...expectedIds].sort());
        };

        await assertSearchIds('İstanbul', [skillIstanbulName._id, skillIstanbulDesc._id]);
        await assertSearchIds('stan', [
          skillIstanbulName._id,
          skillIstanbulDesc._id,
          skillCombiningName._id,
          skillCombiningDesc._id,
          skillAsciiIstanbul._id
        ]);
        await assertSearchIds('i\u0307stanbul', [skillCombiningName._id, skillCombiningDesc._id]);
        await assertSearchIds('\u0307stan', [skillCombiningName._id, skillCombiningDesc._id]);
        await assertSearchIds('istanbul', [skillAsciiIstanbul._id]);
        await assertSearchIds('ος', [skillGreek._id]);
        await assertSearchIds('ΟΣ', [skillGreek._id]);
        await assertSearchIds('café', [skillCafeName._id, skillCafeDesc._id]);
        await assertSearchIds('CAFÉ', [skillCafeName._id, skillCafeDesc._id]);
        await assertSearchIds('cafe', [skillCafePlain._id]);
        await assertSearchIds('研发A组', [skillHalfAlpha._id]);
        await assertSearchIds('研发a组', [skillHalfAlpha._id]);
        await assertSearchIds('研发Ａ组', [skillFullAlpha._id]);
        await assertSearchIds('研发ａ组', [skillFullAlpha._id]);
        await assertSearchIds('部门1', [skillHalfDigit._id]);
        await assertSearchIds('部门１', [skillFullDigit._id]);
        await assertSearchIds('営業カナ', [skillKata._id]);
        await assertSearchIds('営業かな', [skillHira._id]);
        await assertSearchIds('営業ｶﾅ', [skillHalfKata._id]);
        await assertSearchIds('分组1', [skillHalfDigit._id]);
        await assertSearchIds('分组①', [skillCircled._id]);
        for (const metaKey of ['\\', '[', ']', '(', ')', '.', '*', '+', '?', '^', '$', '|']) {
          const expectedIds =
            metaKey === '\\'
              ? [skillMetaName._id, skillMetaDesc._id, skillLiteralBackslashZero._id]
              : [skillMetaName._id, skillMetaDesc._id];
          await assertSearchIds(metaKey, expectedIds);
        }
        await assertSearchIds('\\[]().*+?^$|', [skillMetaName._id, skillMetaDesc._id]);
        await assertSearchIds('ß', [skillSharpS._id]);
        await assertSearchIds('ẞ', [skillSharpS._id]);
        await assertSearchIds('KμÅ', [skillSpecialFold._id]);
        await assertSearchIds('ɤ', [skillRamHornLower._id]);
        await assertSearchIds('Ɤ', [skillRamHornUpper._id]);
        await assertSearchIds('Ᲊ', [skillCyrillicLower._id]);
        await assertSearchIds('ᲊ', [skillCyrillicUpper._id]);
        await assertSearchIds('a\\0b', [skillLiteralBackslashZero._id]);
        await expect(
          repo.listActive({
            teamId: unicodeTeamId,
            searchKey: 'a\0b',
            sort: AppListSortEnum.updateTimeDesc
          })
        ).rejects.toThrow(/NUL|null byte/i);

        const istanbulNameOnly = await repo.listActive({
          teamId: unicodeTeamId,
          ids: [skillIstanbulName._id, skillGreek._id],
          searchKey: 'İstanbul'
        });
        expect(istanbulNameOnly.total).toBe(1);
        expect(istanbulNameOnly.list.map((item) => item._id)).toEqual([skillIstanbulName._id]);

        const istanbulDescOnly = await repo.listActive({
          teamId: unicodeTeamId,
          ids: [skillIstanbulDesc._id, skillGreek._id],
          searchKey: 'İstanbul'
        });
        expect(istanbulDescOnly.total).toBe(1);
        expect(istanbulDescOnly.list.map((item) => item._id)).toEqual([skillIstanbulDesc._id]);

        // 3. listActive({ paged: true, offset: 1 }) 省略 limit 跨引擎一致；超 MAX_SAFE_INTEGER offset 短路返回空列表并保留 total
        const offsetOnlyPage = await repo.listActive({
          teamId,
          paged: true,
          offset: 1,
          sort: AppListSortEnum.updateTimeDesc
        });
        expect(offsetOnlyPage.total).toBe(3);
        expect(offsetOnlyPage.list.map((i) => i._id)).toEqual([skillB._id, skillC._id]);

        const beyondSafeOffset = await repo.listActive({
          teamId,
          paged: true,
          offset: Number.MAX_SAFE_INTEGER + 1,
          sort: AppListSortEnum.updateTimeDesc
        });
        expect(beyondSafeOffset.total).toBe(3);
        expect(beyondSafeOffset.list).toEqual([]);

        const beyondSafeOffsetNoTotal = await repo.listActive({
          teamId,
          paged: true,
          offset: Number.MAX_SAFE_INTEGER + 1,
          includeTotal: false,
          sort: AppListSortEnum.updateTimeDesc
        });
        expect(beyondSafeOffsetNoTotal).toEqual({ list: [], total: 0 });

        // 4. reassignOwnerByIds 同负责人转移双引擎均返回 modifiedCount = 0
        expect(
          await repo.reassignOwnerByIds({
            teamId,
            ids: [skillA._id, skillB._id],
            fromTmbId: tmbId,
            toTmbId: tmbId
          })
        ).toBe(0);

        // 5. 软删保留 ER 分类供 includeDeleted: true 回查；跨团队 deleteByIds 拒绝误删；本团队硬删级联清零
        expect(await repo.markDeletedByIds({ ids: [skillA._id], teamId })).toBe(1);
        const softDeletedSubtree = await repo.findSubtree({
          teamId,
          skillId: skillA._id,
          includeDeleted: true
        });
        expect(softDeletedSubtree[0]?.category).toEqual([
          AgentSkillCategoryEnum.search,
          AgentSkillCategoryEnum.data
        ]);

        // 跨团队 deleteByIds 不删主表也不误删子表
        expect(await repo.deleteByIds({ ids: [skillA._id, skillC._id], teamId: otherTeamId })).toBe(
          0
        );
        expect(
          (await repo.findSubtree({ teamId, skillId: skillA._id, includeDeleted: true })).length
        ).toBe(1);

        // 本团队 deleteByIds 级联清零子表
        expect(await repo.deleteByIds({ ids: [skillA._id, skillC._id], teamId })).toBe(2);
        if (ctx.dialect === 'oceanbase') {
          const orphanExecutor = getOceanBaseExecutor<AgentSkillDatabase>({
            datasource: 'main'
          });
          const orphanCats = await orphanExecutor
            .selectFrom(AgentSkillCategoryTableName)
            .select(['skill_id'])
            .where('skill_id', 'in', [skillA._id, skillC._id])
            .execute();
          expect(orphanCats).toHaveLength(0);
        }
      });

      it('enforces dual-engine runtimeSkills write validation, Object.hasOwn optional keys, pagination/batch bounds, chunked allowedIds & subtree ordering', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();

        // 1. 子技能非空 name/path 写校验（双引擎统一 Zod 拒绝）
        const emptyNameErr = await repo
          .create({
            data: {
              source: AgentSkillSourceEnum.personal,
              name: 'Invalid Child Name',
              teamId,
              tmbId,
              currentRuntimeSkills: [{ name: '', description: '', path: 'p' }]
            }
          })
          .catch((error: unknown) => error);
        expect(emptyNameErr).toBeInstanceOf(z.ZodError);
        expect((emptyNameErr as z.ZodError).issues[0]).toMatchObject({
          code: 'too_small',
          path: ['currentRuntimeSkills', 0, 'name']
        });

        const emptyPathErr = await repo
          .create({
            data: {
              source: AgentSkillSourceEnum.personal,
              name: 'Invalid Child Path',
              teamId,
              tmbId,
              currentRuntimeSkills: [{ name: 'ok', description: '', path: '' }]
            }
          })
          .catch((error: unknown) => error);
        expect(emptyPathErr).toBeInstanceOf(z.ZodError);
        expect((emptyPathErr as z.ZodError).issues[0]).toMatchObject({
          code: 'too_small',
          path: ['currentRuntimeSkills', 0, 'path']
        });

        // 2. 缺省可选字段不产出 undefined 键，显式 null 的 parentId / deleteTime 保留键
        const minimal = await repo.create({
          data: {
            source: AgentSkillSourceEnum.personal,
            name: 'Minimal Keys',
            teamId,
            tmbId
          }
        });
        const reloaded = await repo.findActiveById({ id: minimal._id });
        expect(reloaded).not.toBeNull();
        expect(Object.hasOwn(reloaded!, 'avatar')).toBe(false);
        expect(Object.hasOwn(reloaded!, 'currentVersionId')).toBe(false);
        expect(Object.hasOwn(reloaded!, 'creationError')).toBe(false);
        expect(Object.hasOwn(reloaded!, 'parentId')).toBe(true);
        expect(reloaded?.parentId).toBeNull();
        expect(Object.hasOwn(reloaded!, 'deleteTime')).toBe(true);
        expect(reloaded?.deleteTime).toBeNull();

        const node = await repo.findNodeById({ id: minimal._id });
        expect(node).not.toBeNull();
        expect(Object.hasOwn(node!, 'avatar')).toBe(false);

        const summaries = await repo.findSummariesByIds({ ids: [minimal._id], teamId });
        expect(summaries).toHaveLength(1);
        expect(Object.hasOwn(summaries[0], 'avatar')).toBe(false);

        // 3. 分页 limit: 0.5 截断为 0 视作不限量，markDeletedByTeam batchSize > 1000 双引擎统一抛 RangeError
        const fractionalPage = await repo.listActive({
          teamId,
          paged: true,
          limit: 0.5
        });
        expect(fractionalPage.list.map((item) => item._id)).toEqual([minimal._id]);
        await expect(repo.markDeletedByTeam({ teamId, batchSize: 1001 })).rejects.toBeInstanceOf(
          RangeError
        );

        // 4. 1001 allowedIds 跨分片同时间戳归并排序与总数一致
        const sameTime = new Date('2026-06-15T00:00:00.000Z');
        const sortedSlotIds = Array.from({ length: 1001 }, () => createEntityId()).sort();
        const realIds = [sortedSlotIds[0], sortedSlotIds[500], sortedSlotIds[1000]];
        for (const id of realIds) {
          await repo.create({
            data: {
              id,
              source: AgentSkillSourceEnum.personal,
              name: `CrossChunk ${id.slice(-4)}`,
              teamId,
              tmbId,
              createTime: sameTime,
              updateTime: sameTime
            }
          });
        }
        const crossChunkPage = await repo.listActive({
          teamId,
          allowedIds: sortedSlotIds,
          paged: true,
          offset: 0,
          limit: 2,
          sort: AppListSortEnum.updateTimeDesc
        });
        expect(crossChunkPage.total).toBe(3);
        expect(crossChunkPage.list.map((item) => item._id)).toEqual([
          sortedSlotIds[1000],
          sortedSlotIds[500]
        ]);

        // 5. findSubtree 层序批量查询保留约定递归输出顺序（先直接子节点再递归展开）
        const rootId = createEntityId();
        const c1Id = createEntityId(Date.now() + 1000);
        const c2Id = createEntityId(Date.now() + 2000);
        const g1aId = createEntityId(Date.now() + 3000);
        const g1bId = createEntityId(Date.now() + 4000);
        const g2aId = createEntityId(Date.now() + 5000);
        const treeSpec: Array<{ id: string; parentId: string | null; name: string }> = [
          { id: rootId, parentId: null, name: 'root' },
          { id: c1Id, parentId: rootId, name: 'c1' },
          { id: c2Id, parentId: rootId, name: 'c2' },
          { id: g1aId, parentId: c1Id, name: 'g1a' },
          { id: g1bId, parentId: c1Id, name: 'g1b' },
          { id: g2aId, parentId: c2Id, name: 'g2a' }
        ];
        for (const item of treeSpec) {
          await repo.create({
            data: {
              id: item.id,
              parentId: item.parentId,
              source: AgentSkillSourceEnum.personal,
              type: AgentSkillTypeEnum.folder,
              name: item.name,
              teamId,
              tmbId
            }
          });
        }
        const subtree = await repo.findSubtree({
          teamId,
          skillId: rootId,
          fields: ['_id', 'name']
        });
        expect(subtree.map((node) => node.name)).toEqual(['root', 'c1', 'c2', 'g1a', 'g1b', 'g2a']);
        expect(Object.hasOwn(subtree[0], 'parentId')).toBe(false);

        // 6. 逆序插入同父兄弟节点：双端统一按 _id 升序输出（生成 3 个独立 ID 避免覆写同秒计数器低位碰撞）
        const [revParentId, revLowId, revHighId] = [
          createEntityId(),
          createEntityId(),
          createEntityId()
        ].sort();
        await repo.create({
          data: {
            id: revParentId,
            source: AgentSkillSourceEnum.personal,
            type: AgentSkillTypeEnum.folder,
            name: 'rev-parent',
            teamId,
            tmbId
          }
        });
        await repo.create({
          data: {
            id: revHighId,
            parentId: revParentId,
            source: AgentSkillSourceEnum.personal,
            name: 'high',
            teamId,
            tmbId
          }
        });
        await repo.create({
          data: {
            id: revLowId,
            parentId: revParentId,
            source: AgentSkillSourceEnum.personal,
            name: 'low',
            teamId,
            tmbId
          }
        });
        const revSubtree = await repo.findSubtree({
          teamId,
          skillId: revParentId,
          fields: ['_id']
        });
        expect(revSubtree.map((node) => node._id)).toEqual([revParentId, revLowId, revHighId]);

        // 7. 默认 maxDepth=null 兼容存量 >20 层树；显式传 defaultSubtreeMaxDepth (20) 超限抛错
        const baseTs = Date.now() + 20_000;
        const deepIds = Array.from({ length: defaultSubtreeMaxDepth + 2 }, (_, i) =>
          createEntityId(baseTs + i * 1000)
        );
        for (let i = 0; i < deepIds.length; i += 1) {
          await repo.create({
            data: {
              id: deepIds[i],
              parentId: i === 0 ? null : deepIds[i - 1],
              source: AgentSkillSourceEnum.personal,
              type: i === deepIds.length - 1 ? AgentSkillTypeEnum.skill : AgentSkillTypeEnum.folder,
              name: `depth-${i}`,
              teamId,
              tmbId
            }
          });
        }
        const defaultDeep = await repo.findSubtree({
          teamId,
          skillId: deepIds[0],
          fields: ['_id']
        });
        expect(defaultDeep.map((node) => node._id)).toEqual(deepIds);
        const depth20 = await repo.findSubtree({
          teamId,
          skillId: deepIds[1],
          fields: ['_id'],
          maxDepth: defaultSubtreeMaxDepth
        });
        expect(depth20.map((node) => node._id)).toEqual(deepIds.slice(1));
        await expect(
          repo.findSubtree({
            teamId,
            skillId: deepIds[0],
            fields: ['_id'],
            maxDepth: defaultSubtreeMaxDepth
          })
        ).rejects.toThrow(`exceeded maximum depth (${defaultSubtreeMaxDepth})`);

        // 8. iteratePendingCreationSkills 缺省 tmbId 时双端均不保留 tmbId: undefined 键
        const pendingNoTmb = await repo.create({
          data: {
            source: AgentSkillSourceEnum.personal,
            name: 'Pending Without TmbId',
            teamId,
            creationStatus: AgentSkillCreationStatusEnum.creating
          }
        });
        const pendingItems = await Array.fromAsync(repo.iteratePendingCreationSkills());
        const matchedPending = pendingItems.find((item) => item._id === pendingNoTmb._id);
        expect(matchedPending).toBeDefined();
        expect(matchedPending?.teamId).toBe(teamId);
        expect(Object.hasOwn(matchedPending!, 'tmbId')).toBe(false);
        expect(Object.hasOwn(matchedPending!, 'teamId')).toBe(true);

        // 9. 分片 listActive 与 findSubtree 双引擎保留重复分类顺序、父行分页边界及投影契约
        const dupCatTeamId = createEntityId();
        const dupRoot = await repo.create({
          data: {
            source: AgentSkillSourceEnum.personal,
            type: AgentSkillTypeEnum.folder,
            name: 'DupCat Old Root',
            teamId: dupCatTeamId,
            tmbId,
            category: [
              AgentSkillCategoryEnum.tool,
              AgentSkillCategoryEnum.coding,
              AgentSkillCategoryEnum.tool
            ],
            updateTime: new Date('2026-06-21T00:00:02.000Z')
          }
        });
        const dupChild = await repo.create({
          data: {
            parentId: dupRoot._id,
            source: AgentSkillSourceEnum.personal,
            name: 'DupCat Old Child',
            teamId: dupCatTeamId,
            tmbId,
            category: [AgentSkillCategoryEnum.tool],
            updateTime: new Date('2026-06-21T00:00:01.000Z')
          }
        });
        const shardedAllowedIds = [
          dupRoot._id,
          dupChild._id,
          ...Array.from({ length: 499 }, () => createEntityId())
        ];
        for (const includeRuntimeSkills of [false, true] as const) {
          const shardedDupPage = await repo.listActive({
            teamId: dupCatTeamId,
            allowedIds: shardedAllowedIds,
            searchKey: 'DupCat Old',
            category: AgentSkillCategoryEnum.tool,
            includeRuntimeSkills,
            paged: true,
            offset: 0,
            limit: 1,
            sort: AppListSortEnum.updateTimeDesc
          });
          expect(shardedDupPage.total).toBe(2);
          expect(shardedDupPage.list).toHaveLength(1);
          expect(shardedDupPage.list[0]._id).toBe(dupRoot._id);
          expect(shardedDupPage.list[0].category).toEqual([
            AgentSkillCategoryEnum.tool,
            AgentSkillCategoryEnum.coding,
            AgentSkillCategoryEnum.tool
          ]);
        }
        const projectedSubtree = await repo.findSubtree({
          teamId: dupCatTeamId,
          skillId: dupRoot._id,
          fields: ['name', 'category']
        });
        expect(projectedSubtree).toHaveLength(2);
        expect(projectedSubtree[0].category).toEqual([
          AgentSkillCategoryEnum.tool,
          AgentSkillCategoryEnum.coding,
          AgentSkillCategoryEnum.tool
        ]);
        expect(projectedSubtree[1].category).toEqual([AgentSkillCategoryEnum.tool]);
        expect(Object.hasOwn(projectedSubtree[0], 'parentId')).toBe(false);
        const fullSubtree = await repo.findSubtree({
          teamId: dupCatTeamId,
          skillId: dupRoot._id
        });
        expect(fullSubtree).toHaveLength(2);
        expect(fullSubtree[0].category).toEqual([
          AgentSkillCategoryEnum.tool,
          AgentSkillCategoryEnum.coding,
          AgentSkillCategoryEnum.tool
        ]);
        expect(fullSubtree[1].category).toEqual([AgentSkillCategoryEnum.tool]);
      });
    });
  }
});

describe('AgentSkillRepository MongoDB legacy upgrade, bidirectional compat & explain', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades all 5 legacy indexes in place with zero drift, supports bidirectional reads, and hits indexes cleanly', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      const LegacyRuntimeSchema = new Schema(
        {
          name: { type: String, required: true },
          description: { type: String, default: '' },
          path: { type: String, required: true }
        },
        { _id: false }
      );
      const LegacyAgentSkillsSchema = new Schema({
        parentId: { type: Schema.Types.ObjectId, default: null },
        type: {
          type: String,
          enum: Object.values(AgentSkillTypeEnum),
          default: AgentSkillTypeEnum.skill
        },
        inheritPermission: { type: Boolean, default: true },
        source: {
          type: String,
          enum: Object.values(AgentSkillSourceEnum),
          required: true
        },
        name: { type: String, required: true },
        description: { type: String, default: '' },
        avatar: { type: String },
        teamId: { type: Schema.Types.ObjectId },
        tmbId: { type: Schema.Types.ObjectId },
        category: {
          type: [String],
          enum: Object.values(AgentSkillCategoryEnum),
          default: []
        },
        createTime: { type: Date, default: () => new Date() },
        updateTime: { type: Date, default: () => new Date() },
        deleteTime: { type: Date, default: null },
        currentVersionId: { type: Schema.Types.ObjectId },
        currentRuntimeSkills: { type: [LegacyRuntimeSchema], default: [] },
        creationStatus: {
          type: String,
          enum: Object.values(AgentSkillCreationStatusEnum),
          default: AgentSkillCreationStatusEnum.ready
        },
        creationError: { type: String }
      });

      const legacyConnection = harness.client.connection.useDb(harness.client.connection.name, {
        noListener: true
      });
      const legacyModel = legacyConnection.model('agent_skills', LegacyAgentSkillsSchema);
      expect(legacyModel.collection.name).toBe('agent_skills');
      expect(legacyModel.collection.name).toBe(agentSkillMongoCollection.name);

      const teamId = createEntityId();
      const tmbId = createEntityId();
      const legacyId = createEntityId();
      const legacyVersionId = createEntityId();
      const createdAt = new Date('2025-10-01T08:00:00.000Z');
      await legacyModel.create({
        _id: new Types.ObjectId(legacyId),
        source: AgentSkillSourceEnum.personal,
        name: 'Legacy Skill',
        description: 'Stored by old schema',
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        category: [AgentSkillCategoryEnum.analysis],
        currentVersionId: new Types.ObjectId(legacyVersionId),
        currentRuntimeSkills: [{ name: 'legacy', description: 'd', path: 'SKILL.md' }],
        createTime: createdAt,
        updateTime: createdAt
      });

      // 1. 全部 5 条存量索引原位升级零错误、零漂移、零新建
      const { report: syncReport, liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: agentSkillMongoCollection,
        legacyIndexes: [
          { key: { teamId: 1, name: 'text', description: 'text' } },
          { key: { source: 1, teamId: 1, createTime: 1 } },
          { key: { source: 1, teamId: 1, updateTime: -1 } },
          { key: { category: 1 } },
          { key: { teamId: 1, parentId: 1, deleteTime: 1 } }
        ]
      });
      expect(syncReport.created).toEqual([]);
      expect(syncReport.skippedExisting.map((item) => item.matchedLiveName).sort()).toEqual([
        'category_1',
        'source_1_teamId_1_createTime_1',
        'source_1_teamId_1_updateTime_-1',
        'teamId_1_name_text_description_text',
        'teamId_1_parentId_1_deleteTime_1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [agentSkillMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);
      expect(liveIndexes.some((idx) => idx.name === 'teamId_1_name_text_description_text')).toBe(
        true
      );

      // 2. 双向兼容：旧写新读 + 新写旧读
      const repo = injectRepo(AgentSkillRepoToken);
      const readByNewDefault = await repo.findActiveById({ id: legacyId, teamId });
      expect(readByNewDefault?.currentRuntimeSkills).toBeUndefined();
      const readByNew = await repo.findActiveById({
        id: legacyId,
        teamId,
        includeRuntimeSkills: true
      });
      expect(readByNew).toEqual({
        _id: legacyId,
        parentId: null,
        type: AgentSkillTypeEnum.skill,
        inheritPermission: true,
        source: AgentSkillSourceEnum.personal,
        name: 'Legacy Skill',
        description: 'Stored by old schema',
        avatar: undefined,
        teamId,
        tmbId,
        category: [AgentSkillCategoryEnum.analysis],
        createTime: createdAt,
        updateTime: createdAt,
        deleteTime: null,
        currentVersionId: legacyVersionId,
        currentRuntimeSkills: [{ name: 'legacy', description: 'd', path: 'SKILL.md' }],
        creationStatus: AgentSkillCreationStatusEnum.ready,
        creationError: undefined
      });

      const createdByNew = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'New DAL Skill',
          description: 'Created by DAL',
          teamId,
          tmbId,
          category: [AgentSkillCategoryEnum.data]
        }
      });
      const readByLegacy = await legacyModel
        .findOne({ _id: new Types.ObjectId(createdByNew._id) })
        .lean();
      expect(readByLegacy).not.toBeNull();
      expect(String(readByLegacy?._id)).toBe(createdByNew._id);
      expect(readByLegacy?.name).toBe('New DAL Skill');
      expect(readByLegacy?.category).toEqual([AgentSkillCategoryEnum.data]);

      // 3. 写入样本数据后校验显式投影与 explain 索引命中
      const folderId = createEntityId();
      const samples = Array.from({ length: 24 }, (_, idx) => ({
        _id: new Types.ObjectId(),
        parentId: idx < 6 ? new Types.ObjectId(folderId) : null,
        type: AgentSkillTypeEnum.skill,
        inheritPermission: true,
        source: AgentSkillSourceEnum.personal,
        name: `sample-${idx}`,
        description: `desc-${idx}`,
        teamId: new Types.ObjectId(idx < 12 ? teamId : createEntityId()),
        tmbId: new Types.ObjectId(tmbId),
        category: [idx % 2 === 0 ? AgentSkillCategoryEnum.tool : AgentSkillCategoryEnum.other],
        createTime: new Date(Date.UTC(2026, 5, 1, 0, 0, idx)),
        updateTime: new Date(Date.UTC(2026, 5, 2, 0, 0, idx)),
        deleteTime: null,
        currentRuntimeSkills: [],
        creationStatus: AgentSkillCreationStatusEnum.ready
      }));
      await db.collection(AgentSkillCollectionName).insertMany(samples);

      const model = getDbRuntime().bindMongoModel<AgentSkillMongoDoc, Model<AgentSkillMongoDoc>>(
        agentSkillMongoCollection
      );

      const findSpy = vi.spyOn(model, 'find');
      try {
        await repo.listActive({
          teamId,
          source: AgentSkillSourceEnum.personal,
          paged: true,
          offset: 0,
          limit: 5
        });
        const listQuery = findSpy.mock.results[0];
        if (listQuery?.type === 'return') {
          expect(listQuery.value.projection()).not.toHaveProperty('currentRuntimeSkills');
        }
      } finally {
        findSpy.mockRestore();
      }

      const byIdPlan = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findActiveById({ id: createdByNew._id, teamId })
      });
      expect(byIdPlan.explain.hasCollscan).toBe(false);
      expect(byIdPlan.explain.usesIndex('_id_')).toBe(true);

      const activeIdsPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.findActiveIdsByIds({
            ids: [createdByNew._id, legacyId],
            teamId,
            allowSystem: true
          })
      });
      expect(activeIdsPlan.explain.hasCollscan).toBe(false);
      expect(activeIdsPlan.explain.usesIndex('_id_')).toBe(true);

      const childrenPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.findChildrenLinksByParentIds({ teamId, parentIds: [folderId] })
      });
      expect(childrenPlan.explain.hasCollscan).toBe(false);
      expect(childrenPlan.explain.hasSort).toBe(false);
      expect(childrenPlan.explain.usesIndex('teamId_1_parentId_1_deleteTime_1')).toBe(true);

      const subtreePlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.findSubtree({ teamId, skillId: createdByNew._id, fields: ['parentId', 'name'] })
      });
      expect(subtreePlan.explain.hasCollscan).toBe(false);
      expect(subtreePlan.explain.hasSort).toBe(false);
      expect(subtreePlan.explain.usesIndex('teamId_1_parentId_1_deleteTime_1')).toBe(true);

      const updateTimeListPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listActive({
            teamId,
            source: AgentSkillSourceEnum.personal,
            sort: AppListSortEnum.updateTimeDesc
          })
      });
      expect(updateTimeListPlan.explain.hasCollscan).toBe(false);
      expect(
        updateTimeListPlan.explain.usesIndex('source_1_teamId_1_updateTime_-1') ||
          updateTimeListPlan.explain.usesIndex('source_1_teamId_1_createTime_1')
      ).toBe(true);

      const categoryListPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listActive({
            category: AgentSkillCategoryEnum.tool
          })
      });
      expect(categoryListPlan.explain.hasCollscan).toBe(false);
      expect(categoryListPlan.explain.usesIndex('category_1')).toBe(true);

      // markDeletedByTeam（分批标记）、iterateDeletionRoots({ teamId })（跨批父子/已软删根/孤儿补偿）与 countByTeam：
      // 隔离异团队、损坏行 fail-fast 且全部命中索引
      const delTeam = createEntityId();
      const otherTeam = createEntityId();
      const deferredRootId = createEntityId();
      // 先插入子技能与叶子技能（_id 较小，落入第一批），再插入父目录与孤儿（落入第二批），验证跨批父子识别。
      const childSkill = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          type: AgentSkillTypeEnum.skill,
          parentId: deferredRootId,
          name: 'Team Delete Child Skill',
          teamId: delTeam,
          tmbId
        }
      });
      const extraLeaf = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          type: AgentSkillTypeEnum.skill,
          parentId: deferredRootId,
          name: 'Team Delete Extra Leaf',
          teamId: delTeam,
          tmbId
        }
      });
      const rootFolder = await repo.create({
        data: {
          id: deferredRootId,
          source: AgentSkillSourceEnum.personal,
          type: AgentSkillTypeEnum.folder,
          name: 'Team Delete Root Folder',
          teamId: delTeam,
          tmbId
        }
      });
      const softDeletedRoot = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          type: AgentSkillTypeEnum.skill,
          name: 'Already Soft Deleted Root',
          teamId: delTeam,
          tmbId
        }
      });
      await repo.markDeletedByIds({ ids: [softDeletedRoot._id], teamId: delTeam });
      const orphanChildId = createEntityId();
      const missingParentId = createEntityId();
      await db.collection(AgentSkillCollectionName).insertOne({
        _id: new Types.ObjectId(orphanChildId),
        parentId: new Types.ObjectId(missingParentId),
        source: AgentSkillSourceEnum.personal,
        name: 'Orphan Child',
        teamId: new Types.ObjectId(delTeam),
        tmbId: new Types.ObjectId(tmbId),
        deleteTime: null
      });
      await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'Foreign Team Skill',
          teamId: otherTeam,
          tmbId
        }
      });

      expect(await repo.markDeletedByTeam({ teamId: 'invalid-team' })).toBe(0);
      expect(await Array.fromAsync(repo.iterateDeletionRoots({ teamId: 'invalid-team' }))).toEqual(
        []
      );
      expect(await repo.countByTeam({ teamId: 'invalid-team' })).toBe(0);
      expect(await repo.countByTeam({ teamId: delTeam })).toBe(5);

      const updateManySpy = vi.spyOn(model, 'updateMany');
      let markedCount = 0;
      let markExplain!: Awaited<ReturnType<typeof captureAndExplainMongoQuery>>;
      try {
        markExplain = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: async () => {
            markedCount = await repo.markDeletedByTeam({ teamId: delTeam, batchSize: 2 });
          }
        });
        expect(updateManySpy).toHaveBeenCalledTimes(2);
      } finally {
        updateManySpy.mockRestore();
      }
      expect(markedCount).toBe(4);
      expect(markExplain.explain.hasCollscan).toBe(false);
      expect(markExplain.explain.usesIndex('teamId_1_parentId_1_deleteTime_1')).toBe(true);
      expect(await repo.markDeletedByTeam({ teamId: delTeam, batchSize: 2 })).toBe(0);
      expect(await repo.countByTeam({ teamId: otherTeam })).toBe(1);
      expect(await repo.findActiveIdsByIds({ ids: [childSkill._id, extraLeaf._id] })).toEqual([]);

      // 跨批父子只输出父根；已软删根与孤立子节点均补偿为独立根；异团队隔离。
      const aggregateSpy = vi.spyOn(model, 'aggregate');
      let roots: Array<{ _id: string; teamId: string }> = [];
      try {
        roots = await Array.fromAsync(repo.iterateDeletionRoots({ teamId: delTeam }));
        const aggregatePipeline = aggregateSpy.mock.calls[0]?.[0];
        const aggregatePlan = inspectMongoExplainResult(
          await model.aggregate(aggregatePipeline ?? []).explain('executionStats')
        );
        expect(aggregatePlan.hasCollscan).toBe(false);
        expect(aggregatePlan.usesIndex('teamId_1_parentId_1_deleteTime_1')).toBe(true);
      } finally {
        aggregateSpy.mockRestore();
      }
      expect(roots.map((item) => item._id).sort()).toEqual(
        [rootFolder._id, softDeletedRoot._id, orphanChildId].sort()
      );
      expect(roots.every((item) => item.teamId === delTeam)).toBe(true);

      const countTeamSpy = vi.spyOn(model, 'countDocuments');
      try {
        await repo.countByTeam({ teamId: delTeam });
        const countFilter = countTeamSpy.mock.calls[0]?.[0];
        const countPlan = inspectMongoExplainResult(
          await model.find(countFilter ?? {}, { _id: 1 }).explain('executionStats')
        );
        expect(countPlan.hasCollscan).toBe(false);
        expect(countPlan.usesIndex('teamId_1_parentId_1_deleteTime_1')).toBe(true);
      } finally {
        countTeamSpy.mockRestore();
      }

      // iterateDeletionRoots({ teamId }) 对损坏 parentId 行必须 fail-fast 抛 DbRecordCorruptedError
      await db.collection(AgentSkillCollectionName).insertOne({
        _id: new Types.ObjectId(),
        parentId: 'corrupted-parent-id',
        source: AgentSkillSourceEnum.personal,
        name: 'Corrupt Parent Skill',
        teamId: new Types.ObjectId(delTeam),
        tmbId: new Types.ObjectId(tmbId),
        deleteTime: null
      });
      await repo.markDeletedByTeam({ teamId: delTeam, batchSize: 2 });
      await expect(
        Array.fromAsync(repo.iterateDeletionRoots({ teamId: delTeam }))
      ).rejects.toBeInstanceOf(DbRecordCorruptedError);
    } finally {
      await harness.close();
    }
  });

  it('verifies OceanBase live EXPLAIN index plans, iterateDeletionRoots corrupt parentId strict check, and future-version boundaries', async () => {
    const obUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim() ?? '';
    if (obUri.length === 0) {
      return;
    }

    const harness = await createOceanBaseTestHarness({
      uri: obUri,
      tables: [AgentSkillTableName, AgentSkillCategoryTableName],
      ddls: [AGENT_SKILL_OCEANBASE_DDL, AGENT_SKILL_CATEGORY_OCEANBASE_DDL]
    });

    try {
      const repo = injectRepo(AgentSkillRepoToken);
      const teamId = createEntityId();
      const tmbId = createEntityId();

      const folder = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          type: AgentSkillTypeEnum.folder,
          name: 'OB Explain Folder',
          teamId,
          tmbId
        }
      });
      const searchTargetSkill = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: '研发A组',
          description: '研发A组技能说明',
          parentId: folder._id,
          teamId,
          tmbId,
          category: [AgentSkillCategoryEnum.tool],
          creationStatus: AgentSkillCreationStatusEnum.ready
        }
      });
      const normalCreating = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'Normal Creating',
          parentId: folder._id,
          teamId,
          tmbId,
          category: [AgentSkillCategoryEnum.tool],
          creationStatus: AgentSkillCreationStatusEnum.creating
        }
      });
      const legacyNoTypeCreating = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'Legacy No Type',
          teamId,
          tmbId,
          creationStatus: AgentSkillCreationStatusEnum.creating
        }
      });
      const futureTypeCreating = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'Future Type',
          teamId,
          tmbId,
          creationStatus: AgentSkillCreationStatusEnum.creating
        }
      });
      const futureSourceCreating = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'Future Source',
          teamId,
          tmbId,
          creationStatus: AgentSkillCreationStatusEnum.creating
        }
      });
      const archivingWithVersion = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'Archiving With Version',
          teamId,
          tmbId,
          currentVersionId: createEntityId(),
          creationStatus: AgentSkillCreationStatusEnum.ready
        }
      });
      const failedRetryable = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'Failed Retryable',
          teamId,
          tmbId,
          creationStatus: AgentSkillCreationStatusEnum.failed,
          creationError: 'transient'
        }
      });

      const executor = getOceanBaseExecutor<AgentSkillDatabase>({
        datasource: 'main'
      });
      await executor
        .updateTable(AgentSkillTableName)
        .set({ type: null })
        .where('_id', '=', legacyNoTypeCreating._id)
        .execute();
      await executor
        .updateTable(AgentSkillTableName)
        .set({ type: 'bundle_v2' })
        .where('_id', '=', futureTypeCreating._id)
        .execute();
      await executor
        .updateTable(AgentSkillTableName)
        .set({ source: 'external_v2' })
        .where('_id', '=', futureSourceCreating._id)
        .execute();
      await executor
        .updateTable(AgentSkillTableName)
        .set({ creation_status: 'archiving' })
        .where('_id', '=', archivingWithVersion._id)
        .execute();

      // 校验主表与 ER 子表真实 SHOW INDEX 元数据与 EXPLAIN 执行计划（OceanBase `Query Plan` 或 MySQL `possible_keys`）
      const showSkillIndexes = await sql<{ Key_name?: string; Collation?: string | null }>`
        SHOW INDEX FROM agent_skills
      `.execute(executor);
      const skillIndexNames = new Set(showSkillIndexes.rows.map((row) => row.Key_name));
      expect(skillIndexNames).toEqual(
        new Set([
          'PRIMARY',
          'fg_as_team_del_id',
          'fg_as_team_parent_del',
          'fg_as_src_team_ctime',
          'fg_as_src_team_utime',
          'fg_as_del_src_id',
          'fg_as_pending_create'
        ])
      );

      const showCatIndexes = await sql<{ Key_name?: string }>`
        SHOW INDEX FROM agent_skill_categories
      `.execute(executor);
      const catIndexNames = new Set(showCatIndexes.rows.map((row) => row.Key_name));
      expect(catIndexNames).toEqual(new Set(['PRIMARY', 'fg_asc_cat_skill']));

      // 注入跨团队主表与分类子表背景样本、跨页目标状态及真实待删批次，随后 ANALYZE TABLE 并对全部读写删 SQL 执行 EXPLAIN。
      const noiseTeamId = createEntityId();
      const now = new Date();
      // 使用 1000 条噪声行维持 <10% 的待创建与软删选择率，确保 CBO 基于真实分布评估索引计划。
      const noiseSkillIds = Array.from({ length: 1_000 }, () => createEntityId());
      const noiseCategories = [
        AgentSkillCategoryEnum.tool,
        AgentSkillCategoryEnum.search,
        AgentSkillCategoryEnum.coding,
        AgentSkillCategoryEnum.data,
        AgentSkillCategoryEnum.analysis,
        AgentSkillCategoryEnum.communication,
        AgentSkillCategoryEnum.other
      ];
      for (let offset = 0; offset < noiseSkillIds.length; offset += 500) {
        await executor
          .insertInto(AgentSkillTableName)
          .values(
            noiseSkillIds.slice(offset, offset + 500).map((skillId, i) => ({
              _id: skillId,
              parent_id: createEntityId(),
              type: AgentSkillTypeEnum.skill,
              inherit_permission: 1,
              source: AgentSkillSourceEnum.personal,
              name: `noise-${offset + i}`,
              description: '',
              avatar: null,
              team_id: noiseTeamId,
              tmb_id: tmbId,
              create_time: now,
              update_time: now,
              delete_time: null,
              current_version_id: null,
              current_runtime_skills_json: '[]',
              creation_status: AgentSkillCreationStatusEnum.ready,
              creation_error: null
            }))
          )
          .execute();
      }
      // 为噪声技能注入足够多分类行（120×15=1800），使 SeekDB 优化器稳定走 NESTED-LOOP + 主键 RANGE SCAN 而非小表 HASH 全扫。
      const noiseCategoryRows = noiseSkillIds.slice(0, 120).flatMap((skillId) =>
        Array.from({ length: 15 }, (_, position) => ({
          skill_id: skillId,
          category: noiseCategories[position % noiseCategories.length],
          position
        }))
      );
      for (let offset = 0; offset < noiseCategoryRows.length; offset += 500) {
        await executor
          .insertInto(AgentSkillCategoryTableName)
          .values(noiseCategoryRows.slice(offset, offset + 500))
          .execute();
      }

      // 补足 103 条待创建样本（叠加 normalCreating + legacyNoTypeCreating 共 105 条 > STREAM_BATCH_SIZE=100），覆盖第二页 _id > lastId。
      const pendingPageTeam = createEntityId();
      const extraPendingIds = Array.from({ length: 103 }, () => createEntityId());
      await executor
        .insertInto(AgentSkillTableName)
        .values(
          extraPendingIds.map((skillId, i) => ({
            _id: skillId,
            parent_id: null,
            type: AgentSkillTypeEnum.skill,
            inherit_permission: 1,
            source: AgentSkillSourceEnum.personal,
            name: `pending-page-${i}`,
            description: '',
            avatar: null,
            team_id: pendingPageTeam,
            tmb_id: tmbId,
            create_time: now,
            update_time: now,
            delete_time: null,
            current_version_id: null,
            current_runtime_skills_json: '[]',
            creation_status: AgentSkillCreationStatusEnum.creating,
            creation_error: null
          }))
        )
        .execute();

      // 写入 105 条独立软删根样本（> STREAM_BATCH_SIZE=100），覆盖 iterateDeletionRoots 第二页 _id > lastId。
      const delPlanTeam = createEntityId();
      const delPlanRoot = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'Deleted Root For Plan',
          teamId: delPlanTeam,
          tmbId
        }
      });
      await repo.markDeletedByIds({ ids: [delPlanRoot._id], teamId: delPlanTeam });
      const extraDelRootIds = Array.from({ length: 104 }, () => createEntityId());
      await executor
        .insertInto(AgentSkillTableName)
        .values(
          extraDelRootIds.map((skillId, i) => ({
            _id: skillId,
            parent_id: null,
            type: AgentSkillTypeEnum.skill,
            inherit_permission: 1,
            source: AgentSkillSourceEnum.personal,
            name: `deleted-root-page-${i}`,
            description: '',
            avatar: null,
            team_id: delPlanTeam,
            tmb_id: tmbId,
            create_time: now,
            update_time: now,
            delete_time: now,
            current_version_id: null,
            current_runtime_skills_json: '[]',
            creation_status: AgentSkillCreationStatusEnum.ready,
            creation_error: null
          }))
        )
        .execute();

      // 写入 5 条活跃行供 markDeletedByTeam(batchSize=2) 触发 3 页游标软删。
      const teamSoftDeletePlanTeam = createEntityId();
      await executor
        .insertInto(AgentSkillTableName)
        .values(
          Array.from({ length: 5 }, (_, i) => ({
            _id: createEntityId(),
            parent_id: null,
            type: AgentSkillTypeEnum.skill,
            inherit_permission: 1,
            source: AgentSkillSourceEnum.personal,
            name: `team-soft-del-${i}`,
            description: '',
            avatar: null,
            team_id: teamSoftDeletePlanTeam,
            tmb_id: tmbId,
            create_time: now,
            update_time: now,
            delete_time: null,
            current_version_id: null,
            current_runtime_skills_json: '[]',
            creation_status: AgentSkillCreationStatusEnum.ready,
            creation_error: null
          }))
        )
        .execute();

      // 写入 505 条真实带分类的待物理删除技能（delete_time 置 null 避免拉高全局软删占比干扰 fg_as_del_src_id 选择率；覆盖 500 + 5 两批锁定与主子表真实 DELETE）。
      const deletePlanTeam = createEntityId();
      const lockIds = Array.from({ length: 505 }, () => createEntityId()).sort();
      for (let offset = 0; offset < lockIds.length; offset += 500) {
        await executor
          .insertInto(AgentSkillTableName)
          .values(
            lockIds.slice(offset, offset + 500).map((skillId, i) => ({
              _id: skillId,
              parent_id: null,
              type: AgentSkillTypeEnum.skill,
              inherit_permission: 1,
              source: AgentSkillSourceEnum.personal,
              name: `delete-plan-${offset + i}`,
              description: '',
              avatar: null,
              team_id: deletePlanTeam,
              tmb_id: tmbId,
              create_time: now,
              update_time: now,
              delete_time: null,
              current_version_id: null,
              current_runtime_skills_json: '[]',
              creation_status: AgentSkillCreationStatusEnum.ready,
              creation_error: null
            }))
          )
          .execute();
      }
      const deletePlanCategoryTargets = [...lockIds.slice(0, 5), ...lockIds.slice(500, 505)];
      await executor
        .insertInto(AgentSkillCategoryTableName)
        .values(
          deletePlanCategoryTargets.map((skillId) => ({
            skill_id: skillId,
            category: AgentSkillCategoryEnum.tool,
            position: 0
          }))
        )
        .execute();

      // 注入系统技能样本以覆盖 Store / All / allowSystem 的 SeekDB EXPLAIN 路径
      const systemSkillIds = Array.from({ length: 5 }, () => createEntityId());
      await executor
        .insertInto(AgentSkillTableName)
        .values(
          systemSkillIds.map((skillId, i) => ({
            _id: skillId,
            parent_id: null,
            type: AgentSkillTypeEnum.skill,
            inherit_permission: 1,
            source: AgentSkillSourceEnum.system,
            name: `system-plan-${i}`,
            description: '',
            avatar: null,
            team_id: null,
            tmb_id: null,
            create_time: now,
            update_time: now,
            delete_time: null,
            current_version_id: null,
            current_runtime_skills_json: '[]',
            creation_status: AgentSkillCreationStatusEnum.ready,
            creation_error: null
          }))
        )
        .execute();

      await sql`ANALYZE TABLE agent_skills`.execute(executor);
      await sql`ANALYZE TABLE agent_skill_categories`.execute(executor);

      // 统一复用共享 captureNonTx / captureRolledBackTx / explainQueries 捕获并解释全部非 INSERT SQL。
      const { captureNonTx, captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture({
        executor,
        repoToken: AgentSkillRepoToken
      });

      const assertExplainEntries = ({
        captured,
        rules,
        label
      }: {
        captured: Parameters<typeof assertOceanBaseExplainEntries>[0]['captured'];
        rules: readonly OceanBaseExplainPlanRule[];
        label: string;
      }) => assertOceanBaseExplainEntries({ captured, explainQueries, rules, label });

      const listNoTotalCaptured = await captureNonTx(async () => {
        const res = await repo.listActive({
          teamId,
          source: AgentSkillSourceEnum.personal,
          paged: true,
          limit: 20,
          includeTotal: false
        });
        expect(res.list.length).toBeGreaterThan(0);
      });
      await assertExplainEntries({
        captured: listNoTotalCaptured,
        label: 'listActive(includeTotal=false)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [
              { table: AgentSkillTableName, index: 'fg_as_src_team_utime' },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /order by/i,
            label: 'listActive(includeTotal=false)'
          }
        ]
      });

      const listDefaultCaptured = await captureNonTx(async () => {
        const res = await repo.listActive({
          teamId,
          source: AgentSkillSourceEnum.personal,
          paged: true,
          limit: 20
        });
        expect(res.total).toBeGreaterThan(0);
        expect(res.list.length).toBeGreaterThan(0);
      });
      await assertExplainEntries({
        captured: listDefaultCaptured,
        label: 'listActive(default)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [
              {
                table: AgentSkillTableName,
                index: ['fg_as_src_team_utime', 'fg_as_src_team_ctime']
              }
            ],
            sqlIncludes: /count\(\*\)/i,
            sqlExcludes: /left\s+join/i,
            label: 'listActive(default,count)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              { table: AgentSkillTableName, index: 'fg_as_src_team_utime' },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /order by/i,
            label: 'listActive(default,list)'
          }
        ]
      });

      const listCreateTimeCaptured = await captureNonTx(async () => {
        const res = await repo.listActive({
          teamId,
          source: AgentSkillSourceEnum.personal,
          sort: AppListSortEnum.createTimeDesc,
          paged: true,
          limit: 20
        });
        expect(res.total).toBeGreaterThan(0);
        expect(res.list.length).toBeGreaterThan(0);
      });
      await assertExplainEntries({
        captured: listCreateTimeCaptured,
        label: 'listActive(createTime)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [
              {
                table: AgentSkillTableName,
                index: ['fg_as_src_team_ctime', 'fg_as_src_team_utime']
              }
            ],
            sqlIncludes: /count\(\*\)/i,
            sqlExcludes: /left\s+join/i,
            label: 'listActive(createTime,count)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              { table: AgentSkillTableName, index: 'fg_as_src_team_ctime' },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /order by/i,
            label: 'listActive(createTime,list)'
          }
        ]
      });

      const listSearchCaptured = await captureNonTx(async () => {
        const res = await repo.listActive({
          teamId,
          source: AgentSkillSourceEnum.personal,
          searchKey: '研发A组',
          paged: true,
          limit: 20
        });
        expect(res.total).toBeGreaterThan(0);
        expect(res.list.some((item) => item._id === searchTargetSkill._id)).toBe(true);
      });
      await assertExplainEntries({
        captured: listSearchCaptured,
        label: 'listActive(searchKey)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [
              {
                table: AgentSkillTableName,
                index: ['fg_as_src_team_utime', 'fg_as_src_team_ctime']
              }
            ],
            sqlIncludes: /count\(\*\).*REGEXP_LIKE/is,
            sqlExcludes: /left\s+join/i,
            label: 'listActive(searchKey,count)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              { table: AgentSkillTableName, index: 'fg_as_src_team_utime' },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /REGEXP_LIKE.*order by/is,
            label: 'listActive(searchKey,list)'
          }
        ]
      });

      const listCatCaptured = await captureNonTx(async () => {
        const res = await repo.listActive({
          teamId,
          source: AgentSkillSourceEnum.personal,
          category: AgentSkillCategoryEnum.tool,
          paged: true,
          limit: 20
        });
        expect(res.total).toBeGreaterThanOrEqual(2);
        expect(res.list.some((item) => item._id === normalCreating._id)).toBe(true);
        expect(res.list.some((item) => item._id === searchTargetSkill._id)).toBe(true);
      });
      await assertExplainEntries({
        captured: listCatCaptured,
        label: 'listActive(category EXISTS)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [
              { table: AgentSkillCategoryTableName, index: ['fg_asc_cat_skill', 'PRIMARY'] },
              {
                table: AgentSkillTableName,
                index: [
                  'PRIMARY',
                  'fg_as_team_del_id',
                  'fg_as_src_team_utime',
                  'fg_as_src_team_ctime'
                ]
              }
            ],
            sqlIncludes: /count\(\*\).*exists/is,
            sqlExcludes: /left\s+join/i,
            label: 'listActive(category EXISTS,count)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              { table: AgentSkillCategoryTableName, index: ['fg_asc_cat_skill', 'PRIMARY'] },
              {
                table: AgentSkillTableName,
                index: [
                  'PRIMARY',
                  'fg_as_team_del_id',
                  'fg_as_src_team_utime',
                  'fg_as_src_team_ctime'
                ]
              }
            ],
            sqlIncludes: /exists.*left\s+join/is,
            label: 'listActive(category EXISTS,list)'
          }
        ]
      });

      // Store / All / 目录浏览 / allowSystem 查询形态 EXPLAIN 覆盖
      const listStoreCaptured = await captureNonTx(async () => {
        const res = await repo.listActive({
          source: AgentSkillSourceEnum.system,
          paged: true,
          limit: 20
        });
        expect(res.total).toBeGreaterThanOrEqual(5);
        expect(res.list.length).toBeGreaterThanOrEqual(5);
      });
      await assertExplainEntries({
        captured: listStoreCaptured,
        label: 'listActive(store system)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [
              {
                table: AgentSkillTableName,
                index: ['fg_as_del_src_id', 'fg_as_src_team_utime', 'fg_as_src_team_ctime']
              }
            ],
            sqlIncludes: /count\(\*\)/i,
            sqlExcludes: /left\s+join/i,
            label: 'listActive(store,count)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              {
                table: AgentSkillTableName,
                index: ['fg_as_del_src_id', 'fg_as_src_team_utime', 'fg_as_src_team_ctime']
              },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /order by/i,
            label: 'listActive(store,list)'
          }
        ]
      });

      const listAllCaptured = await captureNonTx(async () => {
        const res = await repo.listActive({
          teamId,
          allowSystem: true,
          source: [AgentSkillSourceEnum.personal, AgentSkillSourceEnum.system],
          paged: true,
          limit: 20
        });
        expect(res.total).toBeGreaterThanOrEqual(6);
        expect(res.list.length).toBeGreaterThanOrEqual(6);
      });
      await assertExplainEntries({
        captured: listAllCaptured,
        label: 'listActive(all personal+system)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [
              {
                table: AgentSkillTableName,
                index: ['fg_as_src_team_utime', 'fg_as_src_team_ctime', 'fg_as_team_del_id']
              }
            ],
            sqlIncludes: /count\(\*\)/i,
            sqlExcludes: /left\s+join/i,
            label: 'listActive(all,count)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              {
                table: AgentSkillTableName,
                index: ['fg_as_src_team_utime', 'fg_as_src_team_ctime', 'fg_as_team_del_id']
              },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /order by/i,
            label: 'listActive(all,list)'
          }
        ]
      });

      const listAllowSystemNoSourceCaptured = await captureNonTx(async () => {
        const res = await repo.listActive({
          teamId,
          allowSystem: true,
          paged: true,
          limit: 20
        });
        expect(res.total).toBeGreaterThanOrEqual(6);
      });
      await assertExplainEntries({
        captured: listAllowSystemNoSourceCaptured,
        label: 'listActive(allowSystem without source)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [
              { table: AgentSkillTableName, index: 'fg_as_team_del_id' },
              {
                table: AgentSkillTableName,
                index: ['fg_as_del_src_id', 'fg_as_src_team_ctime', 'fg_as_src_team_utime']
              }
            ],
            sqlIncludes: /count\(\*\)/i,
            sqlExcludes: /left\s+join/i,
            label: 'listActive(allowSystem,count)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              { table: AgentSkillTableName, index: 'fg_as_team_del_id' },
              {
                table: AgentSkillTableName,
                index: ['fg_as_del_src_id', 'fg_as_src_team_utime', 'fg_as_src_team_ctime']
              },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /order by/i,
            label: 'listActive(allowSystem,list)'
          }
        ]
      });

      const listFolderExactCaptured = await captureNonTx(async () => {
        const res = await repo.listActive({
          teamId,
          source: AgentSkillSourceEnum.personal,
          parentScope: { mode: 'exact', parentId: folder._id },
          paged: true,
          limit: 20
        });
        expect(res.total).toBeGreaterThanOrEqual(2);
      });
      await assertExplainEntries({
        captured: listFolderExactCaptured,
        label: 'listActive(parentScope exact)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [
              {
                table: AgentSkillTableName,
                index: ['fg_as_team_parent_del', 'fg_as_src_team_utime', 'fg_as_src_team_ctime']
              }
            ],
            sqlIncludes: /count\(\*\)/i,
            sqlExcludes: /left\s+join/i,
            label: 'listActive(parentScope exact,count)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              {
                table: AgentSkillTableName,
                index: ['fg_as_team_parent_del', 'fg_as_src_team_utime', 'fg_as_src_team_ctime']
              },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /order by/i,
            label: 'listActive(parentScope exact,list)'
          }
        ]
      });

      const listFolderInRootCaptured = await captureNonTx(async () => {
        const res = await repo.listActive({
          teamId,
          source: AgentSkillSourceEnum.personal,
          parentScope: { mode: 'in', parentIds: [folder._id, delPlanRoot._id], includeRoot: true },
          paged: true,
          limit: 20
        });
        expect(res.total).toBeGreaterThanOrEqual(2);
      });
      await assertExplainEntries({
        captured: listFolderInRootCaptured,
        label: 'listActive(parentScope in+includeRoot)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [
              {
                table: AgentSkillTableName,
                index: ['fg_as_team_parent_del', 'fg_as_src_team_utime', 'fg_as_src_team_ctime']
              }
            ],
            sqlIncludes: /count\(\*\)/i,
            sqlExcludes: /left\s+join/i,
            label: 'listActive(parentScope in+includeRoot,count)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              {
                table: AgentSkillTableName,
                index: ['fg_as_team_parent_del', 'fg_as_src_team_utime', 'fg_as_src_team_ctime']
              },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /order by/i,
            label: 'listActive(parentScope in+includeRoot,list)'
          }
        ]
      });

      // 分片分页计数（505 > DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE=500），校验两批 COUNT 与列表联查计划均命中索引。
      const listChunkedCaptured = await captureNonTx(async () => {
        const res = await repo.listActive({
          teamId: deletePlanTeam,
          source: AgentSkillSourceEnum.personal,
          ids: lockIds,
          paged: true,
          limit: 20,
          includeTotal: true
        });
        expect(res.total).toBe(505);
        expect(res.list).toHaveLength(20);
      });
      await assertExplainEntries({
        captured: listChunkedCaptured,
        label: 'listActive(chunked includeTotal=true)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [
              {
                table: AgentSkillTableName,
                index: ['PRIMARY', 'fg_as_src_team_utime', 'fg_as_src_team_ctime']
              }
            ],
            sqlIncludes: /count\(\*\)/i,
            sqlExcludes: /left\s+join/i,
            label: 'listActive(chunked,chunk1,count)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              {
                table: AgentSkillTableName,
                index: ['PRIMARY', 'fg_as_src_team_utime', 'fg_as_src_team_ctime']
              },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /order by/i,
            label: 'listActive(chunked,chunk1,list)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              {
                table: AgentSkillTableName,
                index: ['PRIMARY', 'fg_as_src_team_utime', 'fg_as_src_team_ctime']
              }
            ],
            sqlIncludes: /count\(\*\)/i,
            sqlExcludes: /left\s+join/i,
            label: 'listActive(chunked,chunk2,count)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              {
                table: AgentSkillTableName,
                index: ['PRIMARY', 'fg_as_src_team_utime', 'fg_as_src_team_ctime']
              },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /order by/i,
            label: 'listActive(chunked,chunk2,list)'
          }
        ]
      });

      const treeCaptured = await captureNonTx(async () => {
        const res = await repo.findChildrenLinksByParentIds({ teamId, parentIds: [folder._id] });
        expect(res.length).toBeGreaterThanOrEqual(2);
      });
      await assertExplainEntries({
        captured: treeCaptured,
        label: 'findChildrenLinksByParentIds',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
            label: 'findChildrenLinksByParentIds'
          }
        ]
      });

      // 表驱动覆盖其余 15 个读取方法的真实命中 SQL 与 SeekDB 执行计划（含 findSubtree 带分类与窄投影双分支）。
      const readPlanCases: ReadonlyArray<{
        label: string;
        run: () => Promise<void>;
        rules: readonly OceanBaseExplainPlanRule[];
      }> = [
        {
          label: 'findActiveById',
          run: async () => {
            const res = await repo.findActiveById({ id: searchTargetSkill._id, teamId });
            expect(res?._id).toBe(searchTargetSkill._id);
            expect(res?.category).toEqual([AgentSkillCategoryEnum.tool]);
          },
          rules: [
            {
              sqlPrefix: 'select',
              scans: [
                { table: AgentSkillTableName, index: 'PRIMARY' },
                { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
              ],
              sqlIncludes: /left\s+join/i,
              label: 'findActiveById'
            }
          ]
        },
        {
          label: 'findActiveById(includeRuntimeSkills+allowSystem)',
          run: async () => {
            const res = await repo.findActiveById({
              id: searchTargetSkill._id,
              teamId,
              allowSystem: true,
              includeRuntimeSkills: true
            });
            expect(res?._id).toBe(searchTargetSkill._id);
          },
          rules: [
            {
              sqlPrefix: 'select',
              scans: [
                { table: AgentSkillTableName, index: 'PRIMARY' },
                { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
              ],
              sqlIncludes: /current_runtime_skills_json.*left\s+join/is,
              label: 'findActiveById(includeRuntimeSkills+allowSystem)'
            }
          ]
        },
        {
          label: 'findActiveTeamScopeById',
          run: async () => {
            const res = await repo.findActiveTeamScopeById({ id: searchTargetSkill._id });
            expect(res).toEqual({ _id: searchTargetSkill._id, teamId, parentId: null });
          },
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
              label: 'findActiveTeamScopeById'
            }
          ]
        },
        {
          label: 'findNodeById',
          run: async () => {
            const res = await repo.findNodeById({ id: searchTargetSkill._id });
            expect(res?._id).toBe(searchTargetSkill._id);
          },
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
              label: 'findNodeById'
            }
          ]
        },
        {
          label: 'findFolderPathNodeById',
          run: async () => {
            const res = await repo.findFolderPathNodeById({
              id: folder._id,
              teamId,
              type: AgentSkillTypeEnum.folder,
              source: AgentSkillSourceEnum.personal
            });
            expect(res?._id).toBe(folder._id);
          },
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
              label: 'findFolderPathNodeById'
            }
          ]
        },
        {
          label: 'findTreeLinkById',
          run: async () => {
            const res = await repo.findTreeLinkById({ id: folder._id, teamId });
            expect(res?._id).toBe(folder._id);
          },
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
              label: 'findTreeLinkById'
            }
          ]
        },
        {
          label: 'findSubtree(with category LEFT JOIN)',
          run: async () => {
            const res = await repo.findSubtree({ teamId, skillId: folder._id });
            expect(res.map((item) => item._id)).toEqual(
              expect.arrayContaining([folder._id, searchTargetSkill._id, normalCreating._id])
            );
            const hit = res.find((item) => item._id === searchTargetSkill._id);
            expect(hit?.category).toEqual([AgentSkillCategoryEnum.tool]);
          },
          rules: [
            {
              sqlPrefix: 'select',
              scans: [
                { table: AgentSkillTableName, index: 'PRIMARY' },
                { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
              ],
              sqlIncludes: /left\s+join/i,
              label: 'findSubtree(with category,root)'
            },
            {
              sqlPrefix: 'select',
              scans: [
                { table: AgentSkillTableName, index: 'fg_as_team_parent_del' },
                { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
              ],
              sqlIncludes: /left\s+join/i,
              label: 'findSubtree(with category,depth1)'
            },
            {
              sqlPrefix: 'select',
              scans: [
                { table: AgentSkillTableName, index: 'fg_as_team_parent_del' },
                { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
              ],
              sqlIncludes: /left\s+join/i,
              label: 'findSubtree(with category,depth2)'
            }
          ]
        },
        {
          label: 'findSubtree(narrow projection without category)',
          run: async () => {
            const res = await repo.findSubtree({
              teamId,
              skillId: folder._id,
              fields: ['parentId', 'type', 'inheritPermission']
            });
            expect(res.map((item) => item._id)).toEqual(
              expect.arrayContaining([folder._id, searchTargetSkill._id, normalCreating._id])
            );
          },
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
              sqlExcludes: /left\s+join/i,
              label: 'findSubtree(narrow,root)'
            },
            {
              sqlPrefix: 'select',
              scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
              sqlExcludes: /left\s+join/i,
              label: 'findSubtree(narrow,depth1)'
            },
            {
              sqlPrefix: 'select',
              scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
              sqlExcludes: /left\s+join/i,
              label: 'findSubtree(narrow,depth2)'
            }
          ]
        },
        {
          label: 'findSummariesByIds',
          run: async () => {
            const res = await repo.findSummariesByIds({
              ids: [folder._id, searchTargetSkill._id, delPlanRoot._id],
              includeDeleted: true
            });
            expect(res).toHaveLength(3);
          },
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
              label: 'findSummariesByIds'
            }
          ]
        },
        {
          label: 'findNameStatusesByIds',
          run: async () => {
            const res = await repo.findNameStatusesByIds({
              ids: [folder._id, searchTargetSkill._id, delPlanRoot._id],
              includeDeleted: true
            });
            expect(res).toHaveLength(3);
          },
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
              label: 'findNameStatusesByIds'
            }
          ]
        },
        {
          label: 'findActiveIdsByIds',
          run: async () => {
            const res = await repo.findActiveIdsByIds({
              ids: [folder._id, searchTargetSkill._id, delPlanRoot._id],
              teamId,
              allowSystem: true
            });
            expect(res.sort()).toEqual([folder._id, searchTargetSkill._id].sort());
          },
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
              label: 'findActiveIdsByIds'
            }
          ]
        },
        {
          label: 'findDeletedIdsByIds',
          run: async () => {
            const res = await repo.findDeletedIdsByIds({
              ids: [delPlanRoot._id, searchTargetSkill._id],
              teamId: delPlanTeam
            });
            expect(res).toEqual([delPlanRoot._id]);
          },
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
              label: 'findDeletedIdsByIds'
            }
          ]
        },
        {
          label: 'listActivePersonalFolders',
          run: async () => {
            const res = await repo.listActivePersonalFolders({ teamId });
            expect(res.map((item) => item._id)).toContain(folder._id);
          },
          rules: [
            {
              sqlPrefix: 'select',
              scans: [
                {
                  table: AgentSkillTableName,
                  index: ['fg_as_team_parent_del', 'fg_as_src_team_ctime', 'fg_as_src_team_utime']
                }
              ],
              label: 'listActivePersonalFolders'
            }
          ]
        },
        {
          label: 'listTeamTransferItems',
          run: async () => {
            const res = await repo.listTeamTransferItems({
              teamId,
              tmbId,
              includeDeleted: true
            });
            expect(res.length).toBeGreaterThanOrEqual(3);
          },
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: AgentSkillTableName, index: 'fg_as_team_del_id' }],
              label: 'listTeamTransferItems'
            }
          ]
        },
        {
          label: 'listTeamIds',
          run: async () => {
            const res = await repo.listTeamIds({ teamId: delPlanTeam, includeDeleted: true });
            expect(res).toHaveLength(105);
          },
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: AgentSkillTableName, index: 'fg_as_team_del_id' }],
              label: 'listTeamIds'
            }
          ]
        },
        {
          label: 'countByTeam',
          run: async () => {
            expect(await repo.countByTeam({ teamId: delPlanTeam })).toBe(105);
          },
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: AgentSkillTableName, index: 'fg_as_team_del_id' }],
              sqlIncludes: /count\(\*\)/i,
              label: 'countByTeam'
            }
          ]
        },
        {
          label: 'existsActivePersonalSkillInFolders',
          run: async () => {
            expect(
              await repo.existsActivePersonalSkillInFolders({
                teamId,
                skillIds: [searchTargetSkill._id],
                parentIds: [folder._id]
              })
            ).toBe(true);
          },
          rules: [
            {
              sqlPrefix: 'select',
              scans: [
                {
                  table: AgentSkillTableName,
                  index: ['PRIMARY', 'fg_as_team_parent_del']
                }
              ],
              label: 'existsActivePersonalSkillInFolders'
            }
          ]
        }
      ];

      for (const testCase of readPlanCases) {
        const captured = await captureNonTx(testCase.run);
        await assertExplainEntries({
          captured,
          label: testCase.label,
          rules: testCase.rules
        });
      }

      const pendingCaptured = await captureNonTx(async () => {
        const rows = await Array.fromAsync(repo.iteratePendingCreationSkills());
        expect(rows).toHaveLength(105);
      });
      await assertExplainEntries({
        captured: pendingCaptured,
        label: 'iteratePendingCreationSkills',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_pending_create' }],
            label: 'iteratePendingCreationSkills(page1)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_pending_create' }],
            sqlIncludes: /`_id`\s*>\s*\?/,
            label: 'iteratePendingCreationSkills(page2)'
          }
        ]
      });
      // 清理临时跨页待创建样本，保持后续未来版本边界用例仅断言 normalCreating 与 legacyNoTypeCreating。
      await executor.deleteFrom(AgentSkillTableName).where('_id', 'in', extraPendingIds).execute();

      const globalDelRootsCaptured = await captureNonTx(async () => {
        const rows = await Array.fromAsync(repo.iterateDeletionRoots());
        expect(rows).toHaveLength(105);
      });
      await assertExplainEntries({
        captured: globalDelRootsCaptured,
        label: 'iterateDeletionRoots',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [
              { table: 'r', index: 'fg_as_del_src_id' },
              { table: 'p', index: ['fg_as_del_src_id', 'fg_as_src_team_ctime', 'PRIMARY'] }
            ],
            sqlIncludes: /is_deleted/i,
            label: 'iterateDeletionRoots(page1)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              { table: 'r', index: 'fg_as_del_src_id' },
              { table: 'p', index: ['fg_as_del_src_id', 'fg_as_src_team_ctime', 'PRIMARY'] }
            ],
            sqlIncludes: /`r`\.`_id`\s*>\s*\?/,
            label: 'iterateDeletionRoots(page2)'
          }
        ]
      });

      // 验证「老记录软删 + 大量新记录存活」时，第 2 页游标跨越新活跃行仍命中 fg_as_del_src_id 而非退化扫 PRIMARY。
      const oldDelTeam = createEntityId();
      const oldDelIds = Array.from({ length: 105 }, (_, i) =>
        (i + 1).toString(16).padStart(24, '0')
      );
      const oldDelTime = new Date(Date.UTC(2020, 0, 1));
      try {
        await executor
          .insertInto(AgentSkillTableName)
          .values(
            oldDelIds.map((skillId, i) => ({
              _id: skillId,
              parent_id: null,
              type: AgentSkillTypeEnum.skill,
              inherit_permission: 1,
              source: AgentSkillSourceEnum.personal,
              name: `old-deleted-root-${i}`,
              description: '',
              avatar: null,
              team_id: oldDelTeam,
              tmb_id: tmbId,
              create_time: oldDelTime,
              update_time: oldDelTime,
              delete_time: oldDelTime,
              current_version_id: null,
              current_runtime_skills_json: '[]',
              creation_status: AgentSkillCreationStatusEnum.ready,
              creation_error: null
            }))
          )
          .execute();
        const generatedFlagRows = await executor
          .selectFrom(AgentSkillTableName)
          .select(['_id', 'is_deleted'])
          .where('_id', 'in', [oldDelIds[0], noiseSkillIds[0]])
          .execute();
        expect(generatedFlagRows).toEqual(
          expect.arrayContaining([
            { _id: oldDelIds[0], is_deleted: 1 },
            { _id: noiseSkillIds[0], is_deleted: 0 }
          ])
        );
        await sql`ANALYZE TABLE agent_skills`.execute(executor);

        const skewedGlobalDelRootsCaptured = await captureNonTx(async () => {
          const rows = await Array.fromAsync(repo.iterateDeletionRoots());
          expect(rows).toHaveLength(210);
        });
        await assertExplainEntries({
          captured: skewedGlobalDelRootsCaptured,
          label: 'iterateDeletionRoots(oldDeleted+newActive)',
          rules: [
            {
              sqlPrefix: 'select',
              scans: [
                { table: 'r', index: 'fg_as_del_src_id' },
                { table: 'p', index: ['fg_as_del_src_id', 'fg_as_src_team_ctime', 'PRIMARY'] }
              ],
              sqlIncludes: /is_deleted/i,
              label: 'iterateDeletionRoots(oldDeleted+newActive,page1)'
            },
            {
              sqlPrefix: 'select',
              scans: [
                { table: 'r', index: 'fg_as_del_src_id' },
                { table: 'p', index: ['fg_as_del_src_id', 'fg_as_src_team_ctime', 'PRIMARY'] }
              ],
              sqlIncludes: /`r`\.`_id`\s*>\s*\?/,
              label: 'iterateDeletionRoots(oldDeleted+newActive,page2)'
            },
            {
              sqlPrefix: 'select',
              scans: [
                { table: 'r', index: 'fg_as_del_src_id' },
                { table: 'p', index: ['fg_as_del_src_id', 'fg_as_src_team_ctime', 'PRIMARY'] }
              ],
              sqlIncludes: /`r`\.`_id`\s*>\s*\?/,
              label: 'iterateDeletionRoots(oldDeleted+newActive,page3)'
            }
          ]
        });
      } finally {
        await executor.deleteFrom(AgentSkillTableName).where('_id', 'in', oldDelIds).execute();
      }

      const teamDelRootsCaptured = await captureNonTx(async () => {
        const rows = await Array.fromAsync(repo.iterateDeletionRoots({ teamId: delPlanTeam }));
        expect(rows).toHaveLength(105);
      });
      await assertExplainEntries({
        captured: teamDelRootsCaptured,
        label: 'iterateDeletionRoots(teamId)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [
              { table: 'r', index: 'fg_as_team_del_id' },
              { table: 'p', index: ['fg_as_team_del_id', 'PRIMARY'] }
            ],
            sqlIncludes: /is_deleted/i,
            label: 'iterateDeletionRoots(teamId,page1)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              { table: 'r', index: 'fg_as_team_del_id' },
              { table: 'p', index: ['fg_as_team_del_id', 'PRIMARY'] }
            ],
            sqlIncludes: /`r`\.`_id`\s*>\s*\?/,
            label: 'iterateDeletionRoots(teamId,page2)'
          }
        ]
      });

      // 老 _id 团队 + 大量新多租户活跃噪声：验证 iterateDeletionRoots({ teamId }) 与 markDeletedByTeam 严格命中 fg_as_team_del_id，绝不退回 PRIMARY
      const oldTeamId = createEntityId();
      const oldTeamDelIds = Array.from({ length: 105 }, (_, i) =>
        (i + 0x1000).toString(16).padStart(24, '0')
      );
      const oldTeamActiveIds = Array.from({ length: 105 }, (_, i) =>
        (i + 0x2000).toString(16).padStart(24, '0')
      );
      const oldTeamTime = new Date(Date.UTC(2020, 0, 1));
      try {
        await executor
          .insertInto(AgentSkillTableName)
          .values([
            ...oldTeamDelIds.map((skillId, i) => ({
              _id: skillId,
              parent_id: null,
              type: AgentSkillTypeEnum.skill,
              inherit_permission: 1,
              source: AgentSkillSourceEnum.personal,
              name: `old-team-del-${i}`,
              description: '',
              avatar: null,
              team_id: oldTeamId,
              tmb_id: tmbId,
              create_time: oldTeamTime,
              update_time: oldTeamTime,
              delete_time: oldTeamTime,
              current_version_id: null,
              current_runtime_skills_json: '[]',
              creation_status: AgentSkillCreationStatusEnum.ready,
              creation_error: null
            })),
            ...oldTeamActiveIds.map((skillId, i) => ({
              _id: skillId,
              parent_id: null,
              type: AgentSkillTypeEnum.skill,
              inherit_permission: 1,
              source: AgentSkillSourceEnum.personal,
              name: `old-team-active-${i}`,
              description: '',
              avatar: null,
              team_id: oldTeamId,
              tmb_id: tmbId,
              create_time: oldTeamTime,
              update_time: oldTeamTime,
              delete_time: null,
              current_version_id: null,
              current_runtime_skills_json: '[]',
              creation_status: AgentSkillCreationStatusEnum.ready,
              creation_error: null
            }))
          ])
          .execute();
        await sql`ANALYZE TABLE agent_skills`.execute(executor);

        const oldTeamRootsCaptured = await captureNonTx(async () => {
          const rows = await Array.fromAsync(repo.iterateDeletionRoots({ teamId: oldTeamId }));
          expect(rows).toHaveLength(105);
        });
        await assertExplainEntries({
          captured: oldTeamRootsCaptured,
          label: 'iterateDeletionRoots(oldTeam+newNoise)',
          rules: [
            {
              sqlPrefix: 'select',
              scans: [
                { table: 'r', index: 'fg_as_team_del_id' },
                { table: 'p', index: ['fg_as_team_del_id', 'PRIMARY'] }
              ],
              sqlIncludes: /is_deleted/i,
              label: 'iterateDeletionRoots(oldTeam,page1)'
            },
            {
              sqlPrefix: 'select',
              scans: [
                { table: 'r', index: 'fg_as_team_del_id' },
                { table: 'p', index: ['fg_as_team_del_id', 'PRIMARY'] }
              ],
              sqlIncludes: /`r`\.`_id`\s*>\s*\?/,
              label: 'iterateDeletionRoots(oldTeam,page2)'
            }
          ]
        });

        const oldTeamMarkCaptured = await captureRolledBackTx(async (tx) => {
          expect(await repo.markDeletedByTeam({ teamId: oldTeamId, batchSize: 50, tx })).toBe(105);
        });
        await assertExplainEntries({
          captured: oldTeamMarkCaptured,
          label: 'markDeletedByTeam(oldTeam+newNoise)',
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: AgentSkillTableName, index: 'fg_as_team_del_id' }],
              label: 'markDeletedByTeam(oldTeam,select,page1)'
            },
            {
              sqlPrefix: 'update',
              scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
              label: 'markDeletedByTeam(oldTeam,update,page1)'
            },
            {
              sqlPrefix: 'select',
              scans: [{ table: AgentSkillTableName, index: 'fg_as_team_del_id' }],
              sqlIncludes: /`_id`\s*>\s*\?/,
              label: 'markDeletedByTeam(oldTeam,select,page2)'
            },
            {
              sqlPrefix: 'update',
              scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
              label: 'markDeletedByTeam(oldTeam,update,page2)'
            },
            {
              sqlPrefix: 'select',
              scans: [{ table: AgentSkillTableName, index: 'fg_as_team_del_id' }],
              sqlIncludes: /`_id`\s*>\s*\?/,
              label: 'markDeletedByTeam(oldTeam,select,page3)'
            },
            {
              sqlPrefix: 'update',
              scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
              label: 'markDeletedByTeam(oldTeam,update,page3)'
            }
          ]
        });
      } finally {
        await executor
          .deleteFrom(AgentSkillTableName)
          .where('_id', 'in', [...oldTeamDelIds, ...oldTeamActiveIds])
          .execute();
      }

      const updateMetadataCaptured = await captureRolledBackTx(async (tx) => {
        const updated = await repo.updateMetadataById({
          id: searchTargetSkill._id,
          teamId,
          data: {
            name: '研发A组-更新',
            description: '更新说明',
            category: [AgentSkillCategoryEnum.coding]
          },
          tx
        });
        expect(updated).not.toBeNull();
      });
      await assertExplainEntries({
        captured: updateMetadataCaptured,
        label: 'updateMetadataById',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            sqlIncludes: /for update/i,
            label: 'updateMetadataById(lock)'
          },
          {
            sqlPrefix: 'update',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            label: 'updateMetadataById(update)'
          },
          {
            sqlPrefix: 'delete',
            scans: [{ table: AgentSkillCategoryTableName, index: 'PRIMARY' }],
            label: 'updateMetadataById(deleteCategories)'
          }
        ]
      });

      const markDeletedByIdsCaptured = await captureRolledBackTx(async (tx) => {
        expect(await repo.markDeletedByIds({ ids: [searchTargetSkill._id], teamId, tx })).toBe(1);
      });
      await assertExplainEntries({
        captured: markDeletedByIdsCaptured,
        label: 'markDeletedByIds',
        rules: [
          {
            sqlPrefix: 'update',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            label: 'markDeletedByIds'
          }
        ]
      });

      const bindCurrentCaptured = await captureRolledBackTx(async (tx) => {
        expect(
          await repo.bindCurrentVersion({
            id: normalCreating._id,
            teamId,
            data: {
              currentVersionId: createEntityId(),
              runtimeSkills: [{ name: 'plan', description: 'desc', path: 'SKILL.md' }],
              markReady: true,
              onlyInitialCreation: true
            },
            tx
          })
        ).toBe(true);
      });
      await assertExplainEntries({
        captured: bindCurrentCaptured,
        label: 'bindCurrentVersion',
        rules: [
          {
            sqlPrefix: 'update',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            label: 'bindCurrentVersion'
          }
        ]
      });

      const markFailedCaptured = await captureRolledBackTx(async (tx) => {
        expect(
          await repo.markCreationFailed({
            id: normalCreating._id,
            teamId,
            error: 'plan-fail',
            tx
          })
        ).toBe(true);
      });
      await assertExplainEntries({
        captured: markFailedCaptured,
        label: 'markCreationFailed',
        rules: [
          {
            sqlPrefix: 'update',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            label: 'markCreationFailed'
          }
        ]
      });

      const moveCaptured = await captureRolledBackTx(async (tx) => {
        expect(
          await repo.moveById({
            id: normalCreating._id,
            teamId,
            parentId: null,
            inheritPermission: false,
            tx
          })
        ).toBe(true);
      });
      await assertExplainEntries({
        captured: moveCaptured,
        label: 'moveById',
        rules: [
          {
            sqlPrefix: 'update',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            label: 'moveById'
          }
        ]
      });

      const setInheritCaptured = await captureRolledBackTx(async (tx) => {
        expect(
          await repo.setInheritPermission({
            id: normalCreating._id,
            teamId,
            inheritPermission: false,
            tx
          })
        ).toBe(true);
      });
      await assertExplainEntries({
        captured: setInheritCaptured,
        label: 'setInheritPermission',
        rules: [
          {
            sqlPrefix: 'update',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            label: 'setInheritPermission'
          }
        ]
      });

      const touchCaptured = await captureRolledBackTx(async (tx) => {
        expect(
          await repo.touchUpdateTimeById({ id: normalCreating._id, teamId, tx })
        ).not.toBeNull();
      });
      await assertExplainEntries({
        captured: touchCaptured,
        label: 'touchUpdateTimeById',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            sqlIncludes: /for update/i,
            label: 'touchUpdateTimeById(lock)'
          },
          {
            sqlPrefix: 'update',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            label: 'touchUpdateTimeById(update)'
          }
        ]
      });

      const updateOwnerCaptured = await captureRolledBackTx(async (tx) => {
        expect(
          await repo.updateOwnerAndInheritPermission({
            id: normalCreating._id,
            teamId,
            fromTmbId: tmbId,
            tmbId: createEntityId(),
            inheritPermission: false,
            tx
          })
        ).toBe(true);
      });
      await assertExplainEntries({
        captured: updateOwnerCaptured,
        label: 'updateOwnerAndInheritPermission',
        rules: [
          {
            sqlPrefix: 'update',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            label: 'updateOwnerAndInheritPermission'
          }
        ]
      });

      const reassignCaptured = await captureRolledBackTx(async (tx) => {
        expect(
          await repo.reassignOwnerByIds({
            teamId,
            ids: [normalCreating._id],
            fromTmbId: tmbId,
            toTmbId: createEntityId(),
            tx
          })
        ).toBe(1);
      });
      await assertExplainEntries({
        captured: reassignCaptured,
        label: 'reassignOwnerByIds',
        rules: [
          {
            sqlPrefix: 'update',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            label: 'reassignOwnerByIds'
          }
        ]
      });

      const markDeletedByTeamCaptured = await captureRolledBackTx(async (tx) => {
        expect(
          await repo.markDeletedByTeam({ teamId: teamSoftDeletePlanTeam, batchSize: 2, tx })
        ).toBe(5);
      });
      await assertExplainEntries({
        captured: markDeletedByTeamCaptured,
        label: 'markDeletedByTeam',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_del_id' }],
            label: 'markDeletedByTeam(select,page1)'
          },
          {
            sqlPrefix: 'update',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            label: 'markDeletedByTeam(update,page1)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_del_id' }],
            sqlIncludes: /`_id`\s*>\s*\?/,
            label: 'markDeletedByTeam(select,page2)'
          },
          {
            sqlPrefix: 'update',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            label: 'markDeletedByTeam(update,page2)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_del_id' }],
            sqlIncludes: /`_id`\s*>\s*\?/,
            label: 'markDeletedByTeam(select,page3)'
          },
          {
            sqlPrefix: 'update',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            label: 'markDeletedByTeam(update,page3)'
          }
        ]
      });

      // deleteByIds 跨分片与分片内加锁必须按 `_id` 升序排序防死锁，并真实命中 500 + 5 主子表 DELETE 走 EXPLAIN。
      const reversedLockIds = [...lockIds].reverse();
      const deleteLockQueries = await captureRolledBackTx(async (tx) => {
        expect(await repo.deleteByIds({ ids: reversedLockIds, teamId: deletePlanTeam, tx })).toBe(
          505
        );
      });
      const selectForUpdateQueries = deleteLockQueries.filter((q) =>
        q.sql.toLowerCase().includes('for update')
      );
      expect(selectForUpdateQueries).toHaveLength(2);
      for (const lockQuery of selectForUpdateQueries) {
        expect(lockQuery.sql.toLowerCase()).toContain('order by `_id` asc');
      }
      expect(selectForUpdateQueries[0].parameters.slice(0, 500)).toEqual(lockIds.slice(0, 500));
      expect(selectForUpdateQueries[1].parameters.slice(0, 5)).toEqual(lockIds.slice(500, 505));
      await assertExplainEntries({
        captured: deleteLockQueries,
        label: 'deleteByIds(505 real rows)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            sqlIncludes: /for update/i,
            label: 'deleteByIds(chunk1,lock)'
          },
          {
            sqlPrefix: 'delete',
            scans: [{ table: AgentSkillCategoryTableName, index: 'PRIMARY' }],
            label: 'deleteByIds(chunk1,deleteCategories)'
          },
          {
            sqlPrefix: 'delete',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            label: 'deleteByIds(chunk1,deleteMain)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            sqlIncludes: /for update/i,
            label: 'deleteByIds(chunk2,lock)'
          },
          {
            sqlPrefix: 'delete',
            scans: [{ table: AgentSkillCategoryTableName, index: 'PRIMARY' }],
            label: 'deleteByIds(chunk2,deleteCategories)'
          },
          {
            sqlPrefix: 'delete',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            label: 'deleteByIds(chunk2,deleteMain)'
          }
        ]
      });

      // 验证 agent_skills.name 与 avatar 为 MEDIUMTEXT（写入 > 64KB UTF-8 不会触发 TEXT 截断）
      const largeName = '名'.repeat(27_000) + 'end';
      const largeAvatar = '头'.repeat(27_000) + 'end';
      const largeSkill = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: largeName,
          avatar: largeAvatar,
          teamId: delPlanTeam,
          tmbId
        }
      });
      const readLarge = await repo.findActiveById({ id: largeSkill._id, teamId: delPlanTeam });
      expect(readLarge?.name).toBe(largeName);
      expect(readLarge?.avatar).toBe(largeAvatar);

      // NO_BACKSLASH_ESCAPES + utf8mb4_general_ci 会话下搜索含单反斜杠、通配符与 Unicode 大小写字符仍精确对齐 MongoDB
      const backslashTeam = createEntityId();
      const backslashSkill = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'Path a\\b 100%_! literal',
          description: 'desc c\\d',
          teamId: backslashTeam,
          tmbId
        }
      });
      await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'Path aXXb 100XY! literal',
          description: 'other',
          teamId: backslashTeam,
          tmbId
        }
      });
      const obIstanbulName = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'İstanbul',
          description: '',
          teamId: backslashTeam,
          tmbId
        }
      });
      const obIstanbulDesc = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'plain',
          description: 'İstanbul',
          teamId: backslashTeam,
          tmbId
        }
      });
      const obCombining = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'i\u0307stanbul',
          description: 'pre i\u0307stanbul',
          teamId: backslashTeam,
          tmbId
        }
      });
      const obAsciiIstanbul = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'istanbul',
          description: '',
          teamId: backslashTeam,
          tmbId
        }
      });
      const obGreek = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'ΟΣ',
          description: 'ΟΣ',
          teamId: backslashTeam,
          tmbId
        }
      });
      const obCafe = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'café',
          description: 'CAFÉ',
          teamId: backslashTeam,
          tmbId
        }
      });
      const obCafePlain = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'cafe',
          description: '',
          teamId: backslashTeam,
          tmbId
        }
      });
      const obHalfAlpha = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: '研发A组',
          description: '',
          teamId: backslashTeam,
          tmbId
        }
      });
      const obFullAlpha = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: '研发Ａ组',
          description: '',
          teamId: backslashTeam,
          tmbId
        }
      });
      const obHalfDigit = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: '部门1',
          description: '分组1',
          teamId: backslashTeam,
          tmbId
        }
      });
      const obFullDigit = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: '部门１',
          description: '',
          teamId: backslashTeam,
          tmbId
        }
      });
      const obKata = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: '営業カナ',
          description: '',
          teamId: backslashTeam,
          tmbId
        }
      });
      const obHira = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: '営業かな',
          description: '',
          teamId: backslashTeam,
          tmbId
        }
      });
      const obHalfKata = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: '営業ｶﾅ',
          description: '',
          teamId: backslashTeam,
          tmbId
        }
      });
      const obCircled = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: '分组①',
          description: '',
          teamId: backslashTeam,
          tmbId
        }
      });
      const obMetaDesc = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'plain-meta',
          description: 'k\\[]().*+?^$|v',
          teamId: backslashTeam,
          tmbId
        }
      });
      await executor.transaction().execute(async (trx) => {
        const origModeRow = await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(
          trx
        );
        const origCollationRow = await sql<{
          collation: string;
        }>`SELECT @@SESSION.collation_connection AS collation`.execute(trx);
        const origMode = origModeRow.rows[0]?.mode ?? '';
        const origCollation = origCollationRow.rows[0]?.collation ?? '';
        await sql`SET SESSION sql_mode = ${origMode ? `${origMode},NO_BACKSLASH_ESCAPES` : 'NO_BACKSLASH_ESCAPES'}`.execute(
          trx
        );
        await sql`SET SESSION collation_connection = 'utf8mb4_general_ci'`.execute(trx);
        try {
          const { session: txSession } = createManagedDbSession({
            dialect: 'oceanbase',
            datasource: 'main',
            nativeTx: trx
          });
          const assertObSessionSearch = async (searchKey: string, expectedIds: string[]) => {
            const res = await repo.listActive({
              teamId: backslashTeam,
              searchKey,
              tx: txSession
            });
            expect(res.total, `session searchKey=${JSON.stringify(searchKey)} total`).toBe(
              expectedIds.length
            );
            expect(
              res.list.map((r) => r._id).sort(),
              `session searchKey=${JSON.stringify(searchKey)} ids`
            ).toEqual([...expectedIds].sort());
          };

          await assertObSessionSearch('A\\B', [backslashSkill._id]);
          await assertObSessionSearch('100%_!', [backslashSkill._id]);
          await assertObSessionSearch('c\\d', [backslashSkill._id]);
          await assertObSessionSearch('İstanbul', [obIstanbulName._id, obIstanbulDesc._id]);
          await assertObSessionSearch('i\u0307stanbul', [obCombining._id]);
          await assertObSessionSearch('\u0307stan', [obCombining._id]);
          await assertObSessionSearch('istanbul', [obAsciiIstanbul._id]);
          await assertObSessionSearch('ος', [obGreek._id]);
          await assertObSessionSearch('CAFÉ', [obCafe._id]);
          await assertObSessionSearch('cafe', [obCafePlain._id]);
          await assertObSessionSearch('研发a组', [obHalfAlpha._id]);
          await assertObSessionSearch('研发Ａ组', [obFullAlpha._id]);
          await assertObSessionSearch('部门1', [obHalfDigit._id]);
          await assertObSessionSearch('部门１', [obFullDigit._id]);
          await assertObSessionSearch('営業カナ', [obKata._id]);
          await assertObSessionSearch('営業かな', [obHira._id]);
          await assertObSessionSearch('営業ｶﾅ', [obHalfKata._id]);
          await assertObSessionSearch('分组1', [obHalfDigit._id]);
          await assertObSessionSearch('分组①', [obCircled._id]);
          await assertObSessionSearch('\\[]().*+?^$|', [obMetaDesc._id]);

          // NO_BACKSLASH_ESCAPES 会话下写入/更新字符串与 JSON 列必须无损往返
          const writtenInMode = await repo.create({
            data: {
              source: AgentSkillSourceEnum.personal,
              name: 'W\\name "q" \'s\' %_! 😀',
              description: 'W\\desc\n"line2"',
              avatar: 'avatar\\path/a.png',
              teamId: backslashTeam,
              tmbId,
              creationStatus: AgentSkillCreationStatusEnum.creating,
              creationError: 'err\\msg "1"',
              currentRuntimeSkills: [
                {
                  name: 'rt\\one',
                  description: 'rt\\desc "q"\n%_! 😀',
                  path: 'dir\\SKILL.md'
                }
              ]
            },
            tx: txSession
          });
          expect(
            await repo.findActiveById({
              id: writtenInMode._id,
              teamId: backslashTeam,
              includeRuntimeSkills: true,
              tx: txSession
            })
          ).toMatchObject({
            name: 'W\\name "q" \'s\' %_! 😀',
            description: 'W\\desc\n"line2"',
            avatar: 'avatar\\path/a.png',
            creationError: 'err\\msg "1"',
            currentRuntimeSkills: [
              {
                name: 'rt\\one',
                description: 'rt\\desc "q"\n%_! 😀',
                path: 'dir\\SKILL.md'
              }
            ]
          });
          expect(
            await repo.updateMetadataById({
              id: writtenInMode._id,
              teamId: backslashTeam,
              data: {
                name: 'U\\name "2"',
                description: 'U\\desc "2"',
                avatar: 'avatar\\u/b.png'
              },
              tx: txSession
            })
          ).not.toBeNull();
          expect(
            await repo.markCreationFailed({
              id: writtenInMode._id,
              teamId: backslashTeam,
              error: 'fail\\reason "2"',
              tx: txSession
            })
          ).toBe(true);
          expect(
            await repo.bindCurrentVersion({
              id: writtenInMode._id,
              teamId: backslashTeam,
              data: {
                currentVersionId: createEntityId(),
                runtimeSkills: [
                  {
                    name: 'rt\\two',
                    description: 'rt\\two "q"\nend',
                    path: 'dir2\\SKILL.md'
                  }
                ],
                markReady: false,
                onlyInitialCreation: false
              },
              tx: txSession
            })
          ).toBe(true);
          expect(
            await repo.findActiveById({
              id: writtenInMode._id,
              teamId: backslashTeam,
              includeRuntimeSkills: true,
              tx: txSession
            })
          ).toMatchObject({
            name: 'U\\name "2"',
            description: 'U\\desc "2"',
            avatar: 'avatar\\u/b.png',
            creationError: 'fail\\reason "2"',
            currentRuntimeSkills: [
              {
                name: 'rt\\two',
                description: 'rt\\two "q"\nend',
                path: 'dir2\\SKILL.md'
              }
            ]
          });
        } finally {
          await sql`SET SESSION sql_mode = ${origMode}`.execute(trx);
          if (origCollation) {
            await sql`SET SESSION collation_connection = ${origCollation}`.execute(trx);
          }
        }
      });

      const pending = await Array.fromAsync(repo.iteratePendingCreationSkills());
      expect(pending.map((r) => r._id).sort()).toEqual(
        [normalCreating._id, legacyNoTypeCreating._id].sort()
      );

      for (const blockedId of [
        futureTypeCreating._id,
        futureSourceCreating._id,
        archivingWithVersion._id
      ]) {
        expect(
          await repo.bindCurrentVersion({
            id: blockedId,
            teamId,
            data: {
              currentVersionId: createEntityId(),
              runtimeSkills: [],
              markReady: true,
              onlyInitialCreation: true
            }
          })
        ).toBe(false);
      }

      expect(
        await repo.bindCurrentVersion({
          id: failedRetryable._id,
          teamId,
          data: {
            currentVersionId: createEntityId(),
            runtimeSkills: [],
            markReady: true,
            onlyInitialCreation: true
          }
        })
      ).toBe(true);

      // iterateDeletionRoots({ teamId }) 对损坏 parent_id 必须 strict Fail-Fast
      const corruptParentTeam = createEntityId();
      await harness.insertRawRow({
        table: AgentSkillTableName,
        row: {
          _id: createEntityId(),
          parent_id: 'corrupted-parent-id',
          source: AgentSkillSourceEnum.personal,
          name: 'Corrupt Parent OB',
          team_id: corruptParentTeam,
          tmb_id: tmbId,
          delete_time: new Date()
        }
      });
      await expect(
        Array.fromAsync(repo.iterateDeletionRoots({ teamId: corruptParentTeam }))
      ).rejects.toBeInstanceOf(DbRecordCorruptedError);

      // 宽目录分页 SeekDB 实库 EXPLAIN：覆盖首页与续页（_id > ?）、单父/多父、带分类派生表 LEFT JOIN 与无分类窄投影。
      const wideTeam = createEntityId();
      const wideRootId = createEntityId();
      const wideSingleIds = Array.from({ length: 502 }, () => createEntityId()).sort();
      const wideSingleActiveIds = wideSingleIds.slice(0, 501);
      const wideSingleTailId = wideSingleActiveIds[499];
      const wideMultiRootId = createEntityId();
      const wideMultiFolders = Array.from({ length: 2 }, () => createEntityId()).sort();
      const wideMultiLeaves = Array.from({ length: 520 }, () => createEntityId()).sort();
      const wideMultiTailId = wideMultiLeaves[499];
      // 全软删双父样本（510 + 25）：确保第 1 页结束在软删行上，真实命中跨父软删 OR 游标续页分支。
      const wideDeletedRootId = createEntityId();
      const [wideDeletedParentA, wideDeletedParentB] = Array.from({ length: 2 }, () =>
        createEntityId()
      ).sort();
      const wideDeletedChildrenA = Array.from({ length: 510 }, () => createEntityId()).sort();
      const wideDeletedChildrenB = Array.from({ length: 25 }, () => createEntityId()).sort();
      const wideNow = new Date('2026-06-12T00:00:00.000Z');
      const wideDupCats = [
        AgentSkillCategoryEnum.tool,
        AgentSkillCategoryEnum.coding,
        AgentSkillCategoryEnum.tool
      ];
      const wideRows = [
        {
          _id: wideRootId,
          parentId: null as string | null,
          type: AgentSkillTypeEnum.folder,
          deleteTime: null as Date | null,
          cats: [] as AgentSkillCategoryEnum[]
        },
        ...wideSingleActiveIds.map((id) => ({
          _id: id,
          parentId: wideRootId,
          type: AgentSkillTypeEnum.skill,
          deleteTime: null as Date | null,
          cats: id === wideSingleTailId ? wideDupCats : [AgentSkillCategoryEnum.tool]
        })),
        {
          _id: wideSingleIds[501],
          parentId: wideRootId,
          type: AgentSkillTypeEnum.skill,
          deleteTime: wideNow,
          cats: [AgentSkillCategoryEnum.coding]
        },
        {
          _id: wideMultiRootId,
          parentId: null as string | null,
          type: AgentSkillTypeEnum.folder,
          deleteTime: null as Date | null,
          cats: [] as AgentSkillCategoryEnum[]
        },
        ...wideMultiFolders.map((id) => ({
          _id: id,
          parentId: wideMultiRootId,
          type: AgentSkillTypeEnum.folder,
          deleteTime: null as Date | null,
          cats: [] as AgentSkillCategoryEnum[]
        })),
        ...wideMultiLeaves.map((id, idx) => ({
          _id: id,
          parentId: wideMultiFolders[idx % 2],
          type: AgentSkillTypeEnum.skill,
          deleteTime: null as Date | null,
          cats: id === wideMultiTailId ? wideDupCats : [AgentSkillCategoryEnum.tool]
        })),
        {
          _id: wideDeletedRootId,
          parentId: null as string | null,
          type: AgentSkillTypeEnum.folder,
          deleteTime: wideNow as Date | null,
          cats: [] as AgentSkillCategoryEnum[]
        },
        ...[wideDeletedParentA, wideDeletedParentB].map((id) => ({
          _id: id,
          parentId: wideDeletedRootId,
          type: AgentSkillTypeEnum.folder,
          deleteTime: wideNow as Date | null,
          cats: [] as AgentSkillCategoryEnum[]
        })),
        ...wideDeletedChildrenA.map((id) => ({
          _id: id,
          parentId: wideDeletedParentA,
          type: AgentSkillTypeEnum.skill,
          deleteTime: wideNow as Date | null,
          cats: [] as AgentSkillCategoryEnum[]
        })),
        ...wideDeletedChildrenB.map((id) => ({
          _id: id,
          parentId: wideDeletedParentB,
          type: AgentSkillTypeEnum.skill,
          deleteTime: wideNow as Date | null,
          cats: [] as AgentSkillCategoryEnum[]
        }))
      ];
      for (let offset = 0; offset < wideRows.length; offset += 250) {
        const slice = wideRows.slice(offset, offset + 250);
        await executor
          .insertInto(AgentSkillTableName)
          .values(
            slice.map((item) => ({
              _id: item._id,
              parent_id: item.parentId,
              type: item.type,
              inherit_permission: 1,
              source: AgentSkillSourceEnum.personal,
              name: `wide-plan-${item._id.slice(-4)}`,
              description: '',
              avatar: null,
              team_id: wideTeam,
              tmb_id: tmbId,
              create_time: wideNow,
              update_time: wideNow,
              delete_time: item.deleteTime,
              current_version_id: null,
              current_runtime_skills_json: '[]',
              creation_status: AgentSkillCreationStatusEnum.ready,
              creation_error: null
            }))
          )
          .execute();
        const catRows = slice.flatMap((item) =>
          item.cats.map((category, position) => ({
            skill_id: item._id,
            category,
            position
          }))
        );
        if (catRows.length > 0) {
          await executor.insertInto(AgentSkillCategoryTableName).values(catRows).execute();
        }
      }
      await sql`ANALYZE TABLE agent_skills`.execute(executor);
      await sql`ANALYZE TABLE agent_skill_categories`.execute(executor);

      const wideLinksCaptured = await captureNonTx(async () => {
        const res = await repo.findChildrenLinksByParentIds({
          teamId: wideTeam,
          parentIds: [wideRootId]
        });
        expect(res).toHaveLength(501);
      });
      await assertExplainEntries({
        captured: wideLinksCaptured,
        label: 'findChildrenLinksByParentIds(wide single parent)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
            sqlIncludes: /order by `parent_id` asc, `_id` asc limit \?/i,
            sqlExcludes: /`_id` > \?/,
            label: 'findChildrenLinksByParentIds(wide single,page1)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
            sqlIncludes: /`_id` > \?.*order by `parent_id` asc, `_id` asc limit \?/is,
            label: 'findChildrenLinksByParentIds(wide single,page2)'
          }
        ]
      });

      const wideLinksIncDelCaptured = await captureNonTx(async () => {
        const res = await repo.findChildrenLinksByParentIds({
          teamId: wideTeam,
          parentIds: [wideRootId],
          includeDeleted: true
        });
        expect(res).toHaveLength(502);
      });
      await assertExplainEntries({
        captured: wideLinksIncDelCaptured,
        label: 'findChildrenLinksByParentIds(wide single includeDeleted)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
            sqlIncludes: /order by `parent_id` asc, `is_deleted` asc, `_id` asc limit \?/i,
            sqlExcludes: /`_id` > \?/,
            label: 'findChildrenLinksByParentIds(wide incDel,page1)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
            sqlIncludes:
              /`_id` > \?.*order by `parent_id` asc, `is_deleted` asc, `_id` asc limit \?/is,
            label: 'findChildrenLinksByParentIds(wide incDel,page2)'
          }
        ]
      });

      const wideMultiLinksCaptured = await captureNonTx(async () => {
        const res = await repo.findChildrenLinksByParentIds({
          teamId: wideTeam,
          parentIds: wideMultiFolders
        });
        expect(res).toHaveLength(520);
      });
      await assertExplainEntries({
        captured: wideMultiLinksCaptured,
        label: 'findChildrenLinksByParentIds(wide multi parent)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
            sqlIncludes: /order by `parent_id` asc, `_id` asc limit \?/i,
            sqlExcludes: /`_id` > \?/,
            label: 'findChildrenLinksByParentIds(wide multi,page1)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
            sqlIncludes: /`_id` > \?.*order by `parent_id` asc, `_id` asc limit \?/is,
            label: 'findChildrenLinksByParentIds(wide multi,page2)'
          }
        ]
      });

      const wideSubtreeNarrowCaptured = await captureNonTx(async () => {
        const res = await repo.findSubtree({
          teamId: wideTeam,
          skillId: wideRootId,
          fields: ['parentId', 'type', 'inheritPermission']
        });
        expect(res).toHaveLength(502);
      });
      await assertExplainEntries({
        captured: wideSubtreeNarrowCaptured,
        label: 'findSubtree(wide narrow)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            sqlExcludes: /left\s+join/i,
            label: 'findSubtree(wide narrow,root)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
            sqlIncludes: /order by `parent_id` asc, `_id` asc limit \?/i,
            sqlExcludes: /`_id` > \?|left\s+join/i,
            label: 'findSubtree(wide narrow,depth1 page1)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
            sqlIncludes: /`_id` > \?.*order by `parent_id` asc, `_id` asc limit \?/is,
            sqlExcludes: /left\s+join/i,
            label: 'findSubtree(wide narrow,depth1 page2)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
            sqlIncludes: /order by `parent_id` asc, `_id` asc limit \?/i,
            sqlExcludes: /left\s+join/i,
            label: 'findSubtree(wide narrow,depth2 chunk1)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
            sqlIncludes: /order by `parent_id` asc, `_id` asc limit \?/i,
            sqlExcludes: /left\s+join/i,
            label: 'findSubtree(wide narrow,depth2 chunk2)'
          }
        ]
      });

      const wideSubtreeCatCaptured = await captureNonTx(async () => {
        const res = await repo.findSubtree({
          teamId: wideTeam,
          skillId: wideRootId,
          fields: ['name', 'category']
        });
        expect(res).toHaveLength(502);
        expect(res.find((item) => item._id === wideSingleTailId)?.category).toEqual(wideDupCats);
      });
      await assertExplainEntries({
        captured: wideSubtreeCatCaptured,
        label: 'findSubtree(wide category)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [
              { table: AgentSkillTableName, index: 'PRIMARY' },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /left\s+join/i,
            label: 'findSubtree(wide category,root)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              { table: AgentSkillTableName, index: 'fg_as_team_parent_del' },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /from\s*\(\s*select[\s\S]*limit\s+\?\s*\)\s*as\s*`s`\s*left\s+join/i,
            sqlExcludes: /`_id` > \?/,
            label: 'findSubtree(wide category,depth1 page1)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              { table: AgentSkillTableName, index: 'fg_as_team_parent_del' },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /`_id` > \?[\s\S]*limit\s+\?\s*\)\s*as\s*`s`\s*left\s+join/i,
            label: 'findSubtree(wide category,depth1 page2)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              { table: AgentSkillTableName, index: 'fg_as_team_parent_del' },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /from\s*\(\s*select[\s\S]*limit\s+\?\s*\)\s*as\s*`s`\s*left\s+join/i,
            label: 'findSubtree(wide category,depth2 chunk1)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              { table: AgentSkillTableName, index: 'fg_as_team_parent_del' },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /from\s*\(\s*select[\s\S]*limit\s+\?\s*\)\s*as\s*`s`\s*left\s+join/i,
            label: 'findSubtree(wide category,depth2 chunk2)'
          }
        ]
      });

      const wideMultiSubtreeCatCaptured = await captureNonTx(async () => {
        const res = await repo.findSubtree({
          teamId: wideTeam,
          skillId: wideMultiRootId,
          fields: ['name', 'category']
        });
        expect(res).toHaveLength(523);
        expect(res.find((item) => item._id === wideMultiTailId)?.category).toEqual(wideDupCats);
      });
      await assertExplainEntries({
        captured: wideMultiSubtreeCatCaptured,
        label: 'findSubtree(wide multi category)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [
              { table: AgentSkillTableName, index: 'PRIMARY' },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /left\s+join/i,
            label: 'findSubtree(wide multi category,root)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              { table: AgentSkillTableName, index: 'fg_as_team_parent_del' },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /from\s*\(\s*select[\s\S]*limit\s+\?\s*\)\s*as\s*`s`\s*left\s+join/i,
            label: 'findSubtree(wide multi category,depth1)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              { table: AgentSkillTableName, index: 'fg_as_team_parent_del' },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /from\s*\(\s*select[\s\S]*limit\s+\?\s*\)\s*as\s*`s`\s*left\s+join/i,
            sqlExcludes: /`_id` > \?/,
            label: 'findSubtree(wide multi category,depth2 page1)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              { table: AgentSkillTableName, index: 'fg_as_team_parent_del' },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /`_id` > \?[\s\S]*limit\s+\?\s*\)\s*as\s*`s`\s*left\s+join/i,
            label: 'findSubtree(wide multi category,depth2 page2)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              { table: AgentSkillTableName, index: 'fg_as_team_parent_del' },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /from\s*\(\s*select[\s\S]*limit\s+\?\s*\)\s*as\s*`s`\s*left\s+join/i,
            label: 'findSubtree(wide multi category,depth3 chunk1)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              { table: AgentSkillTableName, index: 'fg_as_team_parent_del' },
              { table: AgentSkillCategoryTableName, index: 'PRIMARY' }
            ],
            sqlIncludes: /from\s*\(\s*select[\s\S]*limit\s+\?\s*\)\s*as\s*`s`\s*left\s+join/i,
            label: 'findSubtree(wide multi category,depth3 chunk2)'
          }
        ]
      });

      const expectedDeletedChildIds = [...wideDeletedChildrenA, ...wideDeletedChildrenB].sort();
      const wideDeletedLinksCaptured = await captureNonTx(async () => {
        const res = await repo.findChildrenLinksByParentIds({
          teamId: wideTeam,
          parentIds: [wideDeletedParentA, wideDeletedParentB],
          includeDeleted: true
        });
        expect(res).toHaveLength(535);
        expect(new Set(res.map((item) => item._id)).size).toBe(535);
        expect(res.map((item) => item._id).sort()).toEqual(expectedDeletedChildIds);
        expect(res.slice(500).map((item) => item._id)).toEqual([
          ...wideDeletedChildrenA.slice(500),
          ...wideDeletedChildrenB
        ]);
      });
      await assertExplainEntries({
        captured: wideDeletedLinksCaptured,
        label: 'findChildrenLinksByParentIds(wide full-deleted dual parent)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
            sqlIncludes: /order by `parent_id` asc, `is_deleted` asc, `_id` asc limit \?/i,
            sqlExcludes: /`_id` > \?/,
            label: 'findChildrenLinksByParentIds(wide full-deleted,page1)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
            sqlIncludes:
              /`is_deleted` = \?.*`_id` > \?.*\bor\b.*`parent_id` = \?.*order by `parent_id` asc, `is_deleted` asc, `_id` asc limit \?/is,
            label: 'findChildrenLinksByParentIds(wide full-deleted,page2)'
          }
        ]
      });

      const expectedDeletedTreeIds = [
        wideDeletedRootId,
        wideDeletedParentA,
        wideDeletedParentB,
        ...expectedDeletedChildIds
      ].sort();
      const wideDeletedSubtreeCaptured = await captureNonTx(async () => {
        const res = await repo.findSubtree({
          teamId: wideTeam,
          skillId: wideDeletedRootId,
          fields: ['_id', 'type', 'avatar'],
          includeDeleted: true,
          maxDepth: null
        });
        expect(res).toHaveLength(538);
        expect(new Set(res.map((item) => item._id)).size).toBe(538);
        expect(res.map((item) => item._id).sort()).toEqual(expectedDeletedTreeIds);
      });
      await assertExplainEntries({
        captured: wideDeletedSubtreeCaptured,
        label: 'findSubtree(wide full-deleted narrow)',
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'PRIMARY' }],
            sqlExcludes: /left\s+join/i,
            label: 'findSubtree(wide full-deleted,root)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
            sqlIncludes: /order by `parent_id` asc, `is_deleted` asc, `_id` asc limit \?/i,
            sqlExcludes: /`_id` > \?|left\s+join/i,
            label: 'findSubtree(wide full-deleted,depth1)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
            sqlIncludes: /order by `parent_id` asc, `is_deleted` asc, `_id` asc limit \?/i,
            sqlExcludes: /`_id` > \?|left\s+join/i,
            label: 'findSubtree(wide full-deleted,depth2 page1)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
            sqlIncludes:
              /`is_deleted` = \?.*`_id` > \?.*\bor\b.*`parent_id` = \?.*order by `parent_id` asc, `is_deleted` asc, `_id` asc limit \?/is,
            sqlExcludes: /left\s+join/i,
            label: 'findSubtree(wide full-deleted,depth2 page2)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
            sqlIncludes: /order by `parent_id` asc, `is_deleted` asc, `_id` asc limit \?/i,
            sqlExcludes: /`_id` > \?|left\s+join/i,
            label: 'findSubtree(wide full-deleted,depth3 chunk1)'
          },
          {
            sqlPrefix: 'select',
            scans: [{ table: AgentSkillTableName, index: 'fg_as_team_parent_del' }],
            sqlIncludes: /order by `parent_id` asc, `is_deleted` asc, `_id` asc limit \?/i,
            sqlExcludes: /`_id` > \?|left\s+join/i,
            label: 'findSubtree(wide full-deleted,depth3 chunk2)'
          }
        ]
      });
    } finally {
      await harness.close();
    }
  }, 90_000);

  it('enforces AgentSkillReadSchema nullish defaults vs unknown enum degradation and CreateAgentSkillWriteSchema strictness', () => {
    const id = createEntityId();
    const base = {
      _id: id,
      name: 'Skill Enum Guard',
      source: AgentSkillSourceEnum.personal
    };

    // 缺失与显式 null 保持历史默认值（skill / ready）
    expect(AgentSkillReadSchema.parse({ ...base, type: null, creationStatus: null })).toMatchObject(
      {
        type: AgentSkillTypeEnum.skill,
        creationStatus: AgentSkillCreationStatusEnum.ready,
        source: AgentSkillSourceEnum.personal,
        category: []
      }
    );

    // 显式未知跨版本枚举值必须降级为 'unknown'，严禁伪造为 skill / ready / personal
    expect(
      AgentSkillReadSchema.parse({
        ...base,
        source: 'enterprise_store',
        type: 'bundle_v2',
        category: [AgentSkillCategoryEnum.coding, 'future_category'],
        creationStatus: 'archiving'
      })
    ).toMatchObject({
      source: UNKNOWN_ENUM_VALUE,
      type: UNKNOWN_ENUM_VALUE,
      category: [AgentSkillCategoryEnum.coding, UNKNOWN_ENUM_VALUE],
      creationStatus: UNKNOWN_ENUM_VALUE
    });

    // 写契约严进，拒绝任意未知枚举值
    expect(
      CreateAgentSkillWriteSchema.safeParse({
        source: 'enterprise_store',
        name: 'Bad Source'
      }).success
    ).toBe(false);
    expect(
      CreateAgentSkillWriteSchema.safeParse({
        source: AgentSkillSourceEnum.personal,
        type: 'bundle_v2',
        name: 'Bad Type'
      }).success
    ).toBe(false);
    expect(
      CreateAgentSkillWriteSchema.safeParse({
        source: AgentSkillSourceEnum.personal,
        category: ['future_category'],
        name: 'Bad Category'
      }).success
    ).toBe(false);
    expect(
      CreateAgentSkillWriteSchema.safeParse({
        source: AgentSkillSourceEnum.personal,
        creationStatus: 'archiving',
        name: 'Bad Status'
      }).success
    ).toBe(false);
  });

  it('scopes iteratePendingCreationSkills, bindCurrentVersion, and markCreationFailed away from future-version enums while keeping legacy null type and failed retries', async () => {
    const harness = await createMongoTestHarness({ collections: [agentSkillMongoCollection] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }
      const collection = db.collection(AgentSkillCollectionName);
      const repo = injectRepo(AgentSkillRepoToken);
      const teamId = createEntityId();
      const tmbId = createEntityId();

      const normalCreating = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'Normal Creating',
          teamId,
          tmbId,
          creationStatus: AgentSkillCreationStatusEnum.creating
        }
      });
      const legacyNoTypeCreating = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'Legacy Missing Type Creating',
          teamId,
          tmbId,
          creationStatus: AgentSkillCreationStatusEnum.creating
        }
      });
      const futureTypeCreating = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'Future Type Creating',
          teamId,
          tmbId,
          creationStatus: AgentSkillCreationStatusEnum.creating
        }
      });
      const futureSourceCreating = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'Future Source Creating',
          teamId,
          tmbId,
          creationStatus: AgentSkillCreationStatusEnum.creating
        }
      });
      const archivingWithVersion = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'Archiving With Version',
          teamId,
          tmbId,
          currentVersionId: createEntityId(),
          creationStatus: AgentSkillCreationStatusEnum.ready
        }
      });
      const failedRetryable = await repo.create({
        data: {
          source: AgentSkillSourceEnum.personal,
          name: 'Failed Retryable',
          teamId,
          tmbId,
          creationStatus: AgentSkillCreationStatusEnum.failed,
          creationError: 'transient upload error'
        }
      });

      await Promise.all([
        collection.updateOne(
          { _id: new Types.ObjectId(legacyNoTypeCreating._id) },
          { $unset: { type: '' } }
        ),
        collection.updateOne(
          { _id: new Types.ObjectId(futureTypeCreating._id) },
          { $set: { type: 'bundle_v2' } }
        ),
        collection.updateOne(
          { _id: new Types.ObjectId(futureSourceCreating._id) },
          { $set: { source: 'external_v2' } }
        ),
        collection.updateOne(
          { _id: new Types.ObjectId(archivingWithVersion._id) },
          { $set: { creationStatus: 'archiving' } }
        )
      ]);

      // 1. 恢复扫描仅返回本版本可处理的 personal creating skill（含历史缺省 type），排除 bundle_v2 / external_v2
      const pending = await Array.fromAsync(repo.iteratePendingCreationSkills());
      expect(pending.map((row) => row._id).sort()).toEqual(
        [normalCreating._id, legacyNoTypeCreating._id].sort()
      );

      // 2. onlyInitialCreation 原子拒绝未来版本枚举与已绑定版本，允许 failed 重试与历史缺省 type
      for (const blockedId of [
        futureTypeCreating._id,
        futureSourceCreating._id,
        archivingWithVersion._id
      ]) {
        expect(
          await repo.bindCurrentVersion({
            id: blockedId,
            teamId,
            data: {
              currentVersionId: createEntityId(),
              runtimeSkills: [],
              markReady: true,
              onlyInitialCreation: true
            }
          })
        ).toBe(false);
      }

      // 3. markCreationFailed 原子拒绝 bundle_v2 / external_v2
      expect(
        await repo.markCreationFailed({
          id: futureTypeCreating._id,
          teamId,
          error: 'should not overwrite'
        })
      ).toBe(false);
      expect(
        await repo.markCreationFailed({
          id: futureSourceCreating._id,
          teamId,
          error: 'should not overwrite'
        })
      ).toBe(false);

      // 4. 合法重跑（failed 无版本）与历史缺省 type 均可原子完成绑定
      const retryVersionId = createEntityId();
      expect(
        await repo.bindCurrentVersion({
          id: failedRetryable._id,
          teamId,
          data: {
            currentVersionId: retryVersionId,
            runtimeSkills: [],
            markReady: true,
            onlyInitialCreation: true
          }
        })
      ).toBe(true);
      expect(
        await repo.bindCurrentVersion({
          id: legacyNoTypeCreating._id,
          teamId,
          data: {
            currentVersionId: createEntityId(),
            runtimeSkills: [],
            markReady: true,
            onlyInitialCreation: true
          }
        })
      ).toBe(true);

      // 5. 原始未来版本字段保持原样未被改写
      const rawFutureType = await collection.findOne({
        _id: new Types.ObjectId(futureTypeCreating._id)
      });
      const rawFutureSource = await collection.findOne({
        _id: new Types.ObjectId(futureSourceCreating._id)
      });
      const rawArchiving = await collection.findOne({
        _id: new Types.ObjectId(archivingWithVersion._id)
      });
      expect(rawFutureType?.creationStatus).toBe('creating');
      expect(rawFutureType?.currentVersionId).toBeUndefined();
      expect(rawFutureSource?.creationStatus).toBe('creating');
      expect(rawFutureSource?.currentVersionId).toBeUndefined();
      expect(rawArchiving?.creationStatus).toBe('archiving');
      expect(String(rawArchiving?.currentVersionId)).toBe(archivingWithVersion.currentVersionId);
    } finally {
      await harness.close();
    }
  });
});
