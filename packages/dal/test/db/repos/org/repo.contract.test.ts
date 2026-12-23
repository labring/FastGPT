import { CompiledQuery, sql, type Kysely } from 'kysely';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  isOceanBaseUniqueConflictOnKey
} from '@fastgpt/dal/db/oceanbase/base';
import { buildOceanBaseSessionInitSql } from '@fastgpt/dal/db/oceanbase/runtime';
import { OrgRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import {
  CreateOrgWriteSchema,
  UpdateOrgWriteSchema,
  type OrgRepository
} from '@fastgpt/dal/db/repos/org/repo.type';
import { coreMongoCollections, coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import {
  closeDbRuntime,
  configureDbRuntime,
  DbRuntime,
  getDbRuntime
} from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { OrgCollectionName, orgMongoCollection } from '../../../../db/repos/org/mongo/schema';
import { OceanBaseOrgRepository } from '../../../../db/repos/org/oceanbase/repo';
import {
  ORG_OCEANBASE_DDL,
  OrgTableName,
  type OrgDatabase
} from '../../../../db/repos/org/oceanbase/table';

const backends = createContractBackends({
  mongoCollections: [orgMongoCollection],
  oceanBaseTables: [OrgTableName],
  // 全量注册表幂等建表由 schema-drift-guard.test.ts 覆盖，单域契约仅建本表避免共享 SeekDB 启动超时。
  oceanBaseDdls: [ORG_OCEANBASE_DDL]
});

describe.each(backends)('OrgRepository contract ($name)', (backend) => {
  let ctx!: ContractBackendContext;
  let repo!: OrgRepository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(OrgRepoToken);
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('supports create, tenant-isolated reads, unique (teamId, pathId) conflict, and deletes', async () => {
    const teamA = createEntityId();
    const teamB = createEntityId();

    // 根组织允许空字符串 path，缺省 pathId 自动生成 nanoid
    const root = await repo.create({
      data: {
        teamId: teamA.toUpperCase(),
        name: 'ROOT',
        path: ''
      }
    });
    expect(root.teamId).toBe(teamA);
    expect(root.path).toBe('');
    expect(root.pathId.length).toBeGreaterThan(0);
    expect(root.avatar).toBeUndefined();
    expect(root.description).toBeUndefined();
    expect(root.updateTime).toBeInstanceOf(Date);

    const eng = await repo.create({
      data: {
        teamId: teamA,
        name: 'Engineering',
        path: `/${root.pathId}`,
        pathId: 'eng',
        avatar: '/imgs/eng.png',
        description: 'Core engineering'
      }
    });
    expect(eng).toMatchObject({
      teamId: teamA,
      name: 'Engineering',
      path: `/${root.pathId}`,
      pathId: 'eng',
      avatar: '/imgs/eng.png',
      description: 'Core engineering'
    });

    // 同团队重复 pathId 映射为 DbUniqueConflictError；跨团队同 pathId 允许创建
    let duplicateError: unknown;
    try {
      await repo.create({
        data: { teamId: teamA, name: 'Dup Eng', path: `/${root.pathId}`, pathId: 'eng' }
      });
    } catch (error) {
      duplicateError = error;
    }
    expect(duplicateError).toBeInstanceOf(DbUniqueConflictError);
    if (ctx.dialect === 'oceanbase') {
      expect(
        isOceanBaseUniqueConflictOnKey({
          error: duplicateError,
          table: OrgTableName,
          keyNames: ['fg_torg_team_path_id']
        })
      ).toBe(true);
    }
    const teamBEng = await repo.create({
      data: { teamId: teamB, name: 'Team B Eng', path: '', pathId: 'eng' }
    });
    expect(teamBEng.teamId).toBe(teamB);

    // findTreeDisplayById / findTreeNodeById / findDisplayById / findRootByTeam
    const expectedEngTreeDisplay = {
      _id: eng._id,
      path: `/${root.pathId}`,
      pathId: 'eng',
      name: 'Engineering',
      avatar: '/imgs/eng.png'
    };
    expect(await repo.findTreeDisplayById({ id: eng._id.toUpperCase(), teamId: teamA })).toEqual(
      expectedEngTreeDisplay
    );
    expect(await repo.findTreeDisplayById({ id: eng._id, teamId: teamB })).toBeNull();
    expect(await repo.findTreeDisplayById({ id: eng._id })).toEqual(expectedEngTreeDisplay);
    expect(await repo.findTreeDisplayById({ id: 'invalid', teamId: teamA })).toBeNull();
    expect(await repo.findTreeDisplayById({ id: eng._id, teamId: 'invalid' })).toBeNull();

    expect(await repo.findTreeNodeById({ id: eng._id, teamId: teamA })).toEqual({
      _id: eng._id,
      teamId: teamA,
      pathId: 'eng',
      path: `/${root.pathId}`,
      name: 'Engineering'
    });
    expect(await repo.findTreeNodeById({ id: eng._id, teamId: teamB })).toBeNull();
    expect(await repo.findTreeNodeById({ id: eng._id })).toMatchObject({ _id: eng._id });

    expect(await repo.findDisplayById({ id: eng._id })).toEqual({
      _id: eng._id,
      name: 'Engineering',
      avatar: '/imgs/eng.png'
    });
    expect(await repo.findDisplayById({ id: eng._id, teamId: teamB })).toBeNull();
    expect(await repo.findDisplayById({ id: 'invalid' })).toBeNull();

    expect(await repo.findRootByTeam({ teamId: teamA })).toEqual({
      _id: root._id,
      teamId: teamA,
      pathId: root.pathId,
      path: '',
      name: 'ROOT'
    });
    expect(await repo.findRootByTeam({ teamId: 'invalid' })).toBeNull();

    // findTeamOrgIds
    expect(
      await repo.findTeamOrgIds({
        teamId: teamA,
        orgIds: [root._id.toUpperCase(), eng._id, teamBEng._id, 'not-an-oid']
      })
    ).toEqual(new Set([root._id, eng._id]));

    // deleteById 租户隔离
    expect(await repo.deleteById({ id: eng._id, teamId: teamB })).toBe(false);
    expect(await repo.deleteById({ id: eng._id, teamId: teamA })).toBe(true);
    expect(await repo.deleteById({ id: eng._id, teamId: teamA })).toBe(false);
    expect(await repo.deleteById({ id: 'invalid', teamId: teamA })).toBe(false);

    // deleteByTeam 仅删本团队
    expect(await repo.deleteByTeam({ teamId: teamA })).toBe(1);
    expect(await repo.deleteByTeam({ teamId: 'invalid' })).toBe(0);
    expect(await repo.findTreeNodeById({ id: teamBEng._id, teamId: teamB })).toEqual({
      _id: teamBEng._id,
      teamId: teamB,
      pathId: 'eng',
      path: '',
      name: 'Team B Eng'
    });
  });

  it('handles materialized path queries, regex-escaped search, subtree prefix matching, and atomic path updates', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const [root, parent, childA, childB, siblingSpecial, siblingPrefixChild] =
      await repo.createMany({
        items: [
          { teamId, pathId: 'root', path: '', name: 'ROOT' },
          { teamId, pathId: 'dept.1', path: '/root', name: 'Dept [Alpha]' },
          { teamId, pathId: 'sub1', path: '/root/dept.1', name: 'Sub 1' },
          { teamId, pathId: 'leaf1', path: '/root/dept.1/sub1', name: 'Leaf 1' },
          { teamId, pathId: 'deptX1', path: '/root/deptX1', name: 'Dot Collision' },
          { teamId, pathId: 'sub_extra', path: '/root/dept.1_extra', name: 'Sibling Prefix Child' }
        ]
      });
    await repo.create({
      data: { teamId: otherTeamId, pathId: 'dept.1', path: '/root', name: 'Foreign Dept' }
    });

    // 物化路径前缀必须精确转义正则元字符并按 `/` 边界匹配（不得误匹配 `.` -> `X` 或 `/root/dept.1_extra`）
    const prefixPaths = await repo.listPathsByTeamAndPathPrefix({
      teamId,
      pathPrefix: '/root/dept.1'
    });
    expect(prefixPaths.map((item) => item._id).sort()).toEqual([childA._id, childB._id].sort());
    expect(prefixPaths.some((item) => item._id === siblingSpecial._id)).toBe(false);
    expect(prefixPaths.some((item) => item._id === siblingPrefixChild._id)).toBe(false);

    expect(await repo.existsByTeamAndPathPrefix({ teamId, pathPrefix: '/root/dept.1' })).toBe(true);
    expect(await repo.existsByTeamAndPathPrefix({ teamId, pathPrefix: '/root/dept' })).toBe(false);
    expect(
      await repo.existsByTeamAndPathPrefix({ teamId, pathPrefix: '/root/dept.1/sub1/leaf1' })
    ).toBe(false);
    expect(await repo.existsByTeamAndPathPrefix({ teamId: 'invalid', pathPrefix: '/root' })).toBe(
      false
    );

    // 精确 path 查询与计数
    expect(await repo.countByTeamAndPath({ teamId, path: '/root' })).toBe(1);
    expect(await repo.countByTeamAndPath({ teamId: 'invalid', path: '/root' })).toBe(0);
    expect((await repo.listByTeam({ teamId, path: '/root' })).map((o) => o._id)).toEqual([
      parent._id
    ]);

    // 转义正则名称检索与 limit 生效
    const searched = await repo.listByTeam({ teamId, searchKey: '[alpha]' });
    expect(searched.map((o) => o._id)).toEqual([parent._id]);
    const limited = await repo.listByTeam({ teamId, limit: 2 });
    expect(limited).toHaveLength(2);

    // 祖先 pathId 查询（单团队与多团队）
    expect(
      (await repo.listIdsByTeamAndPathIds({ teamId, pathIds: ['root', 'dept.1', 'root'] })).sort()
    ).toEqual([root._id, parent._id].sort());
    expect(await repo.listIdsByTeamAndPathIds({ teamId, pathIds: [] })).toEqual([]);

    const multiTeamNodes = await repo.listTreeNodesByTeamPathIds({
      queries: [
        { teamId, pathIds: ['root', 'dept.1'] },
        { teamId: teamId.toUpperCase(), pathIds: ['dept.1'] },
        { teamId: otherTeamId, pathIds: ['dept.1'] },
        { teamId: 'invalid-team', pathIds: ['root'] },
        { teamId, pathIds: [] }
      ]
    });
    expect(multiTeamNodes).toHaveLength(3);
    expect(new Set(multiTeamNodes.map((n) => `${n.teamId}:${n.pathId}`))).toEqual(
      new Set([`${teamId}:root`, `${teamId}:dept.1`, `${otherTeamId}:dept.1`])
    );

    // 事务内批量移动路径，验证提交与回滚
    await expect(
      runInTransaction(
        async (tx) => {
          await repo.updatePaths({
            teamId,
            updates: [
              { id: childA._id, path: '/root/moved' },
              { id: childB._id, path: '/root/moved/sub1' }
            ],
            tx
          });
          throw new Error('abort move');
        },
        { repos: [OrgRepoToken] }
      )
    ).rejects.toThrow('abort move');
    expect((await repo.findTreeNodeById({ id: childA._id, teamId }))?.path).toBe('/root/dept.1');

    const modified = await runInTransaction(
      (tx) =>
        repo.updatePaths({
          teamId,
          updates: [
            { id: childA._id, path: '/root/moved' },
            { id: childB._id, path: '/root/moved/sub1' }
          ],
          tx
        }),
      { repos: [OrgRepoToken] }
    );
    expect(modified).toBe(2);
    expect((await repo.findTreeNodeById({ id: childA._id, teamId }))?.path).toBe('/root/moved');
    expect((await repo.findTreeNodeById({ id: childB._id, teamId }))?.path).toBe(
      '/root/moved/sub1'
    );
    expect(
      await repo.updatePaths({ teamId: 'invalid', updates: [{ id: childA._id, path: '/' }] })
    ).toBe(0);
    expect(
      await repo.updatePaths({
        teamId: otherTeamId,
        updates: [{ id: childA._id, path: '/cross-team' }]
      })
    ).toBe(0);
    expect(await repo.updatePaths({ teamId, updates: [] })).toBe(0);

    // 同一批中重复更新同一节点 10 次：仅首次实际修改计为 1（对齐 Mongo modifiedCount）
    const repeatedTarget = await repo.create({
      data: { teamId, pathId: 'repeat-move', path: '/old', name: 'Repeat Move' }
    });
    const repeatedCount = await repo.updatePaths({
      teamId,
      updates: Array.from({ length: 10 }, () => ({ id: repeatedTarget._id, path: '/next' }))
    });
    expect(repeatedCount).toBe(1);

    // 固定时钟下：同值更新返回 0，真实路径变更返回 1，再同值更新仍返回 0
    const fixedClock = new Date('2026-06-01T12:00:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(fixedClock);
    try {
      const fixedNode = await repo.create({
        data: { teamId, pathId: 'fixed-clock-node', path: '/old', name: 'Fixed Clock Node' }
      });
      expect(
        await repo.updatePaths({
          teamId,
          updates: [{ id: fixedNode._id, path: '/old' }]
        })
      ).toBe(0);
      expect(
        await repo.updatePaths({
          teamId,
          updates: [{ id: fixedNode._id, path: '/next' }]
        })
      ).toBe(1);
      expect(
        await repo.updatePaths({
          teamId,
          updates: [{ id: fixedNode._id, path: '/next' }]
        })
      ).toBe(0);
    } finally {
      vi.useRealTimers();
    }

    // 超长 path (>700 字符)、长 pathId (>64)、长 name/avatar/description 及尾部空格精确区分（双库等价）
    const longTeamId = createEntityId();
    const longPathSegments = Array.from(
      { length: 45 },
      (_, idx) => `seg${String(idx).padStart(2, '0')}abcdefghij`
    );
    const longPath = `/${longPathSegments.join('/')}`;
    expect(longPath.length).toBeGreaterThan(700);
    const longPathId = `pid-${'x'.repeat(120)}`;
    const longName = `Org-${'n'.repeat(300)}`;
    const longAvatar = `https://example.com/${'a'.repeat(1200)}.png`;
    const longDesc = `Desc-${'d'.repeat(2000)}`;
    const longOrg = await repo.create({
      data: {
        teamId: longTeamId,
        pathId: longPathId,
        path: longPath,
        name: longName,
        avatar: longAvatar,
        description: longDesc
      }
    });
    expect(longOrg).toMatchObject({
      pathId: longPathId,
      path: longPath,
      name: longName,
      avatar: longAvatar,
      description: longDesc
    });
    expect(
      await repo.listIdsByTeamAndPathIds({ teamId: longTeamId, pathIds: [longPathId] })
    ).toEqual([longOrg._id]);
    expect(await repo.countByTeamAndPath({ teamId: longTeamId, path: longPath })).toBe(1);
    expect(
      (await repo.listByTeam({ teamId: longTeamId, path: longPath })).map((o) => o._id)
    ).toEqual([longOrg._id]);

    const spacePathOrg = await repo.create({
      data: { teamId: longTeamId, pathId: 'pid-space ', path: '/root ', name: 'Space Path' }
    });
    const exactPathOrg = await repo.create({
      data: { teamId: longTeamId, pathId: 'pid-space', path: '/root', name: 'Exact Path' }
    });
    expect(
      await repo.listIdsByTeamAndPathIds({ teamId: longTeamId, pathIds: ['pid-space '] })
    ).toEqual([spacePathOrg._id]);
    expect(await repo.countByTeamAndPath({ teamId: longTeamId, path: '/root ' })).toBe(1);
    expect(
      (await repo.listByTeam({ teamId: longTeamId, path: '/root' })).map((o) => o._id)
    ).toEqual([exactPathOrg._id]);

    // SeekDB EXPLAIN 验证长 path_id 与前缀 path(191) 索引命中，无全表扫描
    if (ctx.dialect === 'oceanbase') {
      const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
        datasource: 'main'
      }) as Kysely<OrgDatabase>;
      const noiseOrgs = Array.from({ length: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE }, (_, idx) => ({
        _id: createEntityId(),
        team_id: createEntityId(),
        path_id: `noise-pid-${idx}`,
        path: `/noise/${idx}`,
        name: `Noise Dept ${idx}`,
        avatar: null,
        description: null,
        update_time: new Date()
      }));
      await obDb.insertInto(OrgTableName).values(noiseOrgs).execute();
      await sql.raw(`ANALYZE TABLE \`${OrgTableName}\``).execute(obDb);

      const explainPlan = async (run: () => Promise<unknown>): Promise<string> => {
        const executor = obDb.getExecutor();
        const executeSpy = vi.spyOn(executor, 'executeQuery');
        const captured: CompiledQuery[] = [];
        try {
          await run();
          for (const call of executeSpy.mock.calls) {
            if (call[0] !== undefined) {
              captured.push(call[0]);
            }
          }
        } finally {
          executeSpy.mockRestore();
        }
        expect(captured.length).toBeGreaterThanOrEqual(1);
        const plans: string[] = [];
        for (const query of captured) {
          const explainRes = await obDb.executeQuery<Record<string, unknown>>(
            CompiledQuery.raw(`EXPLAIN ${query.sql}`, [...query.parameters])
          );
          plans.push(JSON.stringify(explainRes.rows));
        }
        return plans.join('\n');
      };

      const pathIdPlan = await explainPlan(() =>
        repo.listIdsByTeamAndPathIds({ teamId: longTeamId, pathIds: [longPathId] })
      );
      expect(pathIdPlan).toContain('team_orgs(fg_torg_team_path_id)');
      expect(pathIdPlan).not.toContain('TABLE FULL SCAN');

      const pathEqPlan = await explainPlan(() =>
        repo.countByTeamAndPath({ teamId: longTeamId, path: longPath })
      );
      expect(pathEqPlan).toContain('team_orgs(fg_torg_team_path)');
      expect(pathEqPlan).not.toContain('TABLE FULL SCAN');

      const pathPrefixPlan = await explainPlan(() =>
        repo.listPathsByTeamAndPathPrefix({ teamId: longTeamId, pathPrefix: longPath })
      );
      expect(pathPrefixPlan).toContain('team_orgs(fg_torg_team_path)');
      expect(pathPrefixPlan).not.toContain('TABLE FULL SCAN');
    }

    // 转义 LIKE 元字符 `!` / `_` / `%` / `\` 与前导/中间/根路径前缀边界
    const likeTeamId = createEntityId();
    const [
      likeRoot,
      likeBranch,
      likeWildcardSibling,
      likeBangSibling,
      likeChild,
      likeTrailingChild
    ] = await repo.createMany({
      items: [
        { teamId: likeTeamId, pathId: 'root', path: '', name: 'Root' },
        { teamId: likeTeamId, pathId: 'a!b_c%d\\e', path: '/root', name: 'Special!_%\\Branch' },
        {
          teamId: likeTeamId,
          pathId: 'a!bXc123de',
          path: '/root/a!bXc%d\\e',
          name: 'Special!X123\\Trap'
        },
        {
          teamId: likeTeamId,
          pathId: 'ab_c%d\\e',
          path: '/root/ab_c%d\\e',
          name: 'Special_%\\NoBangTrap'
        },
        { teamId: likeTeamId, pathId: 'child', path: '/root/a!b_c%d\\e', name: 'SpecialChild' },
        {
          teamId: likeTeamId,
          pathId: 'grand',
          path: '/root/a!b_c%d\\e/child',
          name: 'SpecialGrand'
        }
      ]
    });

    const specialPrefixPaths = await repo.listPathsByTeamAndPathPrefix({
      teamId: likeTeamId,
      pathPrefix: '/root/a!b_c%d\\e'
    });
    expect(specialPrefixPaths.map((item) => item._id).sort()).toEqual(
      [likeChild._id, likeTrailingChild._id].sort()
    );
    expect(specialPrefixPaths.some((item) => item._id === likeWildcardSibling._id)).toBe(false);
    expect(specialPrefixPaths.some((item) => item._id === likeBangSibling._id)).toBe(false);
    expect(
      await repo.existsByTeamAndPathPrefix({
        teamId: likeTeamId,
        pathPrefix: '/root/a!b_c%d\\e'
      })
    ).toBe(true);
    expect(
      await repo.existsByTeamAndPathPrefix({
        teamId: likeTeamId,
        pathPrefix: '/root/a!b_c%d\\e/nonexistent'
      })
    ).toBe(false);

    const slashEndedPaths = await repo.listPathsByTeamAndPathPrefix({
      teamId: likeTeamId,
      pathPrefix: '/root/a!b_c%d\\e/'
    });
    expect(slashEndedPaths.map((item) => item._id)).toEqual([likeTrailingChild._id]);

    const rootAllSubtree = await repo.listPathsByTeamAndPathPrefix({
      teamId: likeTeamId,
      pathPrefix: ''
    });
    expect(rootAllSubtree.map((item) => item._id).sort()).toEqual(
      [
        likeRoot._id,
        likeBranch._id,
        likeWildcardSibling._id,
        likeBangSibling._id,
        likeChild._id,
        likeTrailingChild._id
      ].sort()
    );
    expect(
      await repo.listPathsByTeamAndPathPrefix({
        teamId: likeTeamId,
        pathPrefix: '/'
      })
    ).toHaveLength(5);
    expect(await repo.listByTeam({ teamId: likeTeamId, searchKey: 'Special' })).toHaveLength(5);
    expect(
      (await repo.listByTeam({ teamId: likeTeamId, searchKey: 'special!_%\\branch' })).map(
        (item) => item._id
      )
    ).toEqual([likeBranch._id]);
    // utf8mb4_bin 下路径区分大小写，而名称检索不区分大小写
    expect(
      await repo.listPathsByTeamAndPathPrefix({
        teamId: likeTeamId,
        pathPrefix: '/ROOT/a!b_c%d\\e'
      })
    ).toEqual([]);

    // SeekDB EXPLAIN 验证带 ESCAPE '!' 的前缀 LIKE 仍命中 fg_torg_team_path 且在 NO_BACKSLASH_ESCAPES 会话下语义一致
    if (ctx.dialect === 'oceanbase') {
      const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
        datasource: 'main'
      }) as Kysely<OrgDatabase>;
      const executor = obDb.getExecutor();
      const executeSpy = vi.spyOn(executor, 'executeQuery');
      const captured: CompiledQuery[] = [];
      try {
        await repo.listPathsByTeamAndPathPrefix({
          teamId: likeTeamId,
          pathPrefix: '/root/a!b_c%d\\e'
        });
        await repo.listPathsByTeamAndPathPrefix({
          teamId: likeTeamId,
          pathPrefix: '/root/a!b_c%d\\e/'
        });
        await repo.countByTeamAndPath({
          teamId: likeTeamId,
          path: '/root/a!b_c%d\\e'
        });
        captured.push(
          ...executeSpy.mock.calls.map((call) => call[0]).filter((q) => q !== undefined)
        );
      } finally {
        executeSpy.mockRestore();
      }
      expect(captured).toHaveLength(3);
      for (const [idx, query] of captured.entries()) {
        if (idx < 2) {
          expect(query.sql).toContain("ESCAPE '!'");
        }
        expect(query.sql).toContain('CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin');
        const explainRes = await obDb.executeQuery<Record<string, unknown>>(
          CompiledQuery.raw(`EXPLAIN ${query.sql}`, [...query.parameters])
        );
        const plan = JSON.stringify(explainRes.rows);
        expect(plan).toContain('team_orgs(fg_torg_team_path)');
        expect(plan).not.toContain('TABLE FULL SCAN');
      }

      // Case A1 跨模式回归：默认模式先写入含 `!`/`%`/`_`/`\` 的路径与名称，
      // 再于同一已借出连接开启 NO_BACKSLASH_ESCAPES（不重新初始化），断言全部查询语义与 Mongo 1:1 一致且前缀索引不退化。
      const noBackslashTeamId = createEntityId();
      const [
        nbRoot,
        nbBranch,
        nbWildcardTrap,
        nbBangTrap,
        nbChild,
        nbTrailingChild,
        nbBsBranch,
        nbBsChild
      ] = await repo.createMany({
        items: [
          { teamId: noBackslashTeamId, pathId: 'root', path: '', name: 'Root' },
          {
            teamId: noBackslashTeamId,
            pathId: 'a!b_c%d\\e',
            path: '/root',
            name: 'Nb!_%\\Branch'
          },
          {
            teamId: noBackslashTeamId,
            pathId: 'a!bXc123d\\e',
            path: '/root/a!bXc%d\\e',
            name: 'Nb!X123\\Trap'
          },
          {
            teamId: noBackslashTeamId,
            pathId: 'ab_c%d\\e',
            path: '/root/ab_c%d\\e',
            name: 'Nb_%\\NoBangTrap'
          },
          {
            teamId: noBackslashTeamId,
            pathId: 'child',
            path: '/root/a!b_c%d\\e',
            name: 'NbChild'
          },
          {
            teamId: noBackslashTeamId,
            pathId: 'grand',
            path: '/root/a!b_c%d\\e/child',
            name: 'NbGrand'
          },
          {
            teamId: noBackslashTeamId,
            pathId: 'x\\y',
            path: '/root',
            name: 'Bs!_%\\Name'
          },
          {
            teamId: noBackslashTeamId,
            pathId: 'leaf',
            path: '/root/x\\y',
            name: 'BsLeaf'
          }
        ]
      });
      expect(nbRoot).toBeDefined();
      expect(nbWildcardTrap).toBeDefined();
      expect(nbBangTrap).toBeDefined();

      await obDb.connection().execute(async (conn) => {
        const modeRow = await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(
          conn
        );
        const originalMode = modeRow.rows[0]?.mode ?? '';
        const noBackslashMode = originalMode
          ? `${originalMode},NO_BACKSLASH_ESCAPES`
          : 'NO_BACKSLASH_ESCAPES';
        const isolatedRuntime = new DbRuntime({
          dialect: 'oceanbase',
          mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
          oceanBaseExecutorResolver: () => conn
        });
        const isolatedRepo = new OceanBaseOrgRepository(isolatedRuntime);
        try {
          await sql`SET SESSION sql_mode = ${noBackslashMode}`.execute(conn);
          expect(
            (
              await isolatedRepo.listPathsByTeamAndPathPrefix({
                teamId: noBackslashTeamId,
                pathPrefix: '/root/a!b_c%d\\e'
              })
            )
              .map((item) => item._id)
              .sort()
          ).toEqual([nbChild._id, nbTrailingChild._id].sort());
          expect(
            (
              await isolatedRepo.listPathsByTeamAndPathPrefix({
                teamId: noBackslashTeamId,
                pathPrefix: '/root/a!b_c%d\\e/'
              })
            ).map((item) => item._id)
          ).toEqual([nbTrailingChild._id]);
          expect(
            (
              await isolatedRepo.listPathsByTeamAndPathPrefix({
                teamId: noBackslashTeamId,
                pathPrefix: '/root/x\\y'
              })
            ).map((item) => item._id)
          ).toEqual([nbBsChild._id]);
          expect(
            await isolatedRepo.existsByTeamAndPathPrefix({
              teamId: noBackslashTeamId,
              pathPrefix: '/root/x\\y'
            })
          ).toBe(true);
          expect(
            await isolatedRepo.existsByTeamAndPathPrefix({
              teamId: noBackslashTeamId,
              pathPrefix: '/root/a!b_c%d\\e'
            })
          ).toBe(true);
          expect(
            await isolatedRepo.existsByTeamAndPathPrefix({
              teamId: noBackslashTeamId,
              pathPrefix: '/root/a!b_c%d\\e/missing'
            })
          ).toBe(false);
          expect(
            await isolatedRepo.countByTeamAndPath({
              teamId: noBackslashTeamId,
              path: '/root/x\\y'
            })
          ).toBe(1);
          expect(
            await isolatedRepo.listIdsByTeamAndPathIds({
              teamId: noBackslashTeamId,
              pathIds: ['x\\y', 'a!b_c%d\\e']
            })
          ).toEqual([nbBranch._id, nbBsBranch._id].sort());
          expect(
            (
              await isolatedRepo.listByTeam({
                teamId: noBackslashTeamId,
                searchKey: 'nb!_%\\branch'
              })
            ).map((item) => item._id)
          ).toEqual([nbBranch._id]);
          expect(
            (
              await isolatedRepo.listByTeam({
                teamId: noBackslashTeamId,
                searchKey: 'bs!_%\\name'
              })
            ).map((item) => item._id)
          ).toEqual([nbBsBranch._id]);

          // 同一初始含 NO_BACKSLASH_ESCAPES 的连接执行 DAL 会话初始化 SQL 后：
          // 其余 sql_mode 原样保留，且 pathId/path 反斜杠经 mysql2 文本协议无损往返并完成子树移动。
          await sql`SET SESSION sql_mode = ${noBackslashMode}`.execute(conn);
          await sql
            .raw(buildOceanBaseSessionInitSql({ queryTimeoutMs: 30_000, trxTimeoutMs: 60_000 }))
            .execute(conn);
          const afterInitModeRow = await sql<{
            mode: string;
          }>`SELECT @@SESSION.sql_mode AS mode`.execute(conn);
          const toModes = (raw: string) =>
            raw
              .split(',')
              .map((token) => token.trim().toUpperCase())
              .filter((token) => token.length > 0 && token !== 'NO_BACKSLASH_ESCAPES');
          const afterInitModes = (afterInitModeRow.rows[0]?.mode ?? '')
            .split(',')
            .map((token) => token.trim().toUpperCase())
            .filter((token) => token.length > 0);
          expect(afterInitModes).not.toContain('NO_BACKSLASH_ESCAPES');
          expect(afterInitModes).toEqual(toModes(originalMode));

          const roundTripTeamId = createEntityId();
          const rtParent = await isolatedRepo.create({
            data: {
              teamId: roundTripTeamId,
              pathId: 'x\\y',
              path: '/root',
              name: 'RtParent'
            }
          });
          const readbackParent = await isolatedRepo.findTreeDisplayById({
            id: rtParent._id,
            teamId: roundTripTeamId
          });
          expect(readbackParent?.pathId).toBe('x\\y');
          const hexRow = await sql<{ h: string }>`
            SELECT HEX(\`path_id\`) AS h FROM \`team_orgs\` WHERE \`_id\` = ${rtParent._id}
          `.execute(conn);
          expect(hexRow.rows[0]?.h.toLowerCase()).toBe('785c79');

          const rtChild = await isolatedRepo.create({
            data: {
              teamId: roundTripTeamId,
              pathId: 'child',
              path: `/root/${readbackParent!.pathId}`,
              name: 'RtChild'
            }
          });
          const oldPrefix = `/root/${readbackParent!.pathId}`;
          const matchedChildren = await isolatedRepo.listPathsByTeamAndPathPrefix({
            teamId: roundTripTeamId,
            pathPrefix: oldPrefix
          });
          expect(matchedChildren.map((item) => item._id)).toEqual([rtChild._id]);

          const connTx = createManagedDbSession({
            dialect: 'oceanbase',
            datasource: 'main',
            nativeTx: conn
          });
          let movedCount = 0;
          try {
            movedCount = await isolatedRepo.updatePaths({
              teamId: roundTripTeamId,
              updates: [
                { id: rtParent._id, path: '/dest' },
                ...matchedChildren.map((child) => ({
                  id: child._id,
                  path: `/dest/${readbackParent!.pathId}`
                }))
              ],
              tx: connTx.session
            });
          } finally {
            connTx.dispose();
          }
          expect(movedCount).toBe(2);
          expect(
            await isolatedRepo.findTreeDisplayById({
              id: rtParent._id,
              teamId: roundTripTeamId
            })
          ).toMatchObject({ path: '/dest', pathId: 'x\\y' });
          expect(
            await isolatedRepo.findTreeDisplayById({
              id: rtChild._id,
              teamId: roundTripTeamId
            })
          ).toMatchObject({ path: '/dest/x\\y', pathId: 'child' });
        } finally {
          await sql`SET SESSION sql_mode = ${originalMode}`.execute(conn);
          await isolatedRuntime.close();
        }
      });
    }
  });

  it('round-trips ~80 KiB UTF-8 values for pathId, name, and avatar across both engines', async () => {
    const teamId = createEntityId();
    const longPathId = `p-${'a'.repeat(80 * 1024)}`;
    const longName = `名-${'组'.repeat(28_000)}`;
    const longAvatar = `https://example.com/${'x'.repeat(80 * 1024)}`;
    expect(Buffer.byteLength(longPathId, 'utf8')).toBeGreaterThan(80 * 1024);
    expect(Buffer.byteLength(longName, 'utf8')).toBeGreaterThan(80 * 1024);
    expect(Buffer.byteLength(longAvatar, 'utf8')).toBeGreaterThan(80 * 1024);

    const created = await repo.create({
      data: {
        teamId,
        pathId: longPathId,
        path: '/root',
        name: longName,
        avatar: longAvatar
      }
    });
    const readback = await repo.findTreeDisplayById({ id: created._id, teamId });
    expect(readback).toEqual({
      _id: created._id,
      path: '/root',
      pathId: longPathId,
      name: longName,
      avatar: longAvatar
    });
    expect(await repo.listIdsByTeamAndPathIds({ teamId, pathIds: [longPathId] })).toEqual([
      created._id
    ]);
    await expect(
      repo.create({
        data: { teamId, pathId: longPathId, path: '/root', name: 'DupLongPathId' }
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);
  });

  it('matches 84,001-byte path prefixes identically across both engines with segment boundary fidelity', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const longPrefix = `/${'p'.repeat(84_000)}`;
    expect(Buffer.byteLength(longPrefix, 'utf8')).toBe(84_001);

    const [
      selfNode,
      childNode,
      grandChildNode,
      siblingExtra,
      siblingZero,
      siblingDot,
      siblingSpace
    ] = await repo.createMany({
      items: [
        { teamId, pathId: 'self', path: longPrefix, name: 'LongSelf' },
        { teamId, pathId: 'child', path: `${longPrefix}/child`, name: 'LongChild' },
        { teamId, pathId: 'grand', path: `${longPrefix}/child/leaf`, name: 'LongGrand' },
        { teamId, pathId: 'extra', path: `${longPrefix}_extra`, name: 'LongSiblingExtra' },
        { teamId, pathId: 'zero', path: `${longPrefix}0`, name: 'LongSiblingZero' },
        { teamId, pathId: 'dot', path: `${longPrefix}.`, name: 'LongSiblingDot' },
        { teamId, pathId: 'space', path: `${longPrefix} `, name: 'LongSiblingSpace' }
      ]
    });
    await repo.create({
      data: { teamId: otherTeamId, pathId: 'foreign', path: longPrefix, name: 'ForeignLongSelf' }
    });

    const matchedSelfAndChildren = await repo.listPathsByTeamAndPathPrefix({
      teamId,
      pathPrefix: longPrefix
    });
    expect(matchedSelfAndChildren.map((item) => item._id).sort()).toEqual(
      [selfNode._id, childNode._id, grandChildNode._id].sort()
    );
    expect(matchedSelfAndChildren.some((item) => item._id === siblingExtra._id)).toBe(false);
    expect(matchedSelfAndChildren.some((item) => item._id === siblingZero._id)).toBe(false);
    expect(matchedSelfAndChildren.some((item) => item._id === siblingDot._id)).toBe(false);
    expect(matchedSelfAndChildren.some((item) => item._id === siblingSpace._id)).toBe(false);
    expect(await repo.existsByTeamAndPathPrefix({ teamId, pathPrefix: longPrefix })).toBe(true);

    const matchedChildrenOnly = await repo.listPathsByTeamAndPathPrefix({
      teamId,
      pathPrefix: `${longPrefix}/`
    });
    expect(matchedChildrenOnly.map((item) => item._id).sort()).toEqual(
      [childNode._id, grandChildNode._id].sort()
    );
    expect(await repo.existsByTeamAndPathPrefix({ teamId, pathPrefix: `${longPrefix}/` })).toBe(
      true
    );

    expect(
      await repo.listPathsByTeamAndPathPrefix({ teamId, pathPrefix: `${longPrefix}/missing` })
    ).toEqual([]);
    expect(
      await repo.existsByTeamAndPathPrefix({ teamId, pathPrefix: `${longPrefix}/missing` })
    ).toBe(false);
    expect(
      await repo.listPathsByTeamAndPathPrefix({ teamId, pathPrefix: `${longPrefix}0/child` })
    ).toEqual([]);
    expect(
      await repo.existsByTeamAndPathPrefix({ teamId, pathPrefix: `${longPrefix}0/child` })
    ).toBe(false);
  });

  it('batches multi-team listTreeNodesByTeamPathIds under cumulative pathId budget', async () => {
    const teamIds = [createEntityId(), createEntityId(), createEntityId()] as const;
    const perTeamPathIds = 250;
    const items = teamIds.flatMap((teamId, teamIdx) =>
      Array.from({ length: perTeamPathIds }, (_, pathIdx) => ({
        teamId,
        pathId: `t${teamIdx}-p${String(pathIdx).padStart(3, '0')}`,
        path: '/root',
        name: `Org ${teamIdx}-${pathIdx}`
      }))
    );
    const created = await repo.createMany({ items });
    const queries = teamIds.map((teamId, teamIdx) => ({
      teamId,
      pathIds: Array.from(
        { length: perTeamPathIds },
        (_, pathIdx) => `t${teamIdx}-p${String(pathIdx).padStart(3, '0')}`
      )
    }));

    let captured: CompiledQuery[] = [];
    if (ctx.dialect === 'oceanbase') {
      const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
        datasource: 'main'
      }) as Kysely<OrgDatabase>;
      const executor = obDb.getExecutor();
      const executeSpy = vi.spyOn(executor, 'executeQuery');
      let nodes;
      try {
        nodes = await repo.listTreeNodesByTeamPathIds({ queries });
        captured = executeSpy.mock.calls.map((call) => call[0]).filter((q) => q !== undefined);
      } finally {
        executeSpy.mockRestore();
      }
      expect(nodes).toHaveLength(created.length);
      expect(new Set(nodes.map((node) => node._id))).toEqual(
        new Set(created.map((item) => item._id))
      );
      // 3 团队 × 250 pathIds = 750 > MAX_OR_PATH_IDS_PER_QUERY(500)，至少拆为 2 批且每批绑定参数 <= 500*2 + 100 = 1,100
      expect(captured.length).toBeGreaterThanOrEqual(2);
      for (const query of captured) {
        expect(query.parameters.length).toBeLessThanOrEqual(1_100);
      }
    } else {
      const nodes = await repo.listTreeNodesByTeamPathIds({ queries });
      expect(nodes).toHaveLength(created.length);
      expect(new Set(nodes.map((node) => node._id))).toEqual(
        new Set(created.map((item) => item._id))
      );
    }
  }, 60_000);

  it('supports partial non-root updates, narrow corruption isolation, and strict/tolerant audit display reads', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const root = await repo.create({
      data: { teamId, pathId: 'root', path: '', name: 'ROOT' }
    });
    const dept = await repo.create({
      data: {
        teamId,
        pathId: 'dept-1',
        path: '/root',
        name: 'Old Name',
        avatar: '/old.png',
        description: 'Old Desc'
      }
    });

    // 根组织与跨团队组织禁止经 updateNonRootById 修改
    expect(
      await repo.updateNonRootById({ id: root._id, teamId, data: { name: 'Hacked Root' } })
    ).toBeNull();
    expect(
      await repo.updateNonRootById({
        id: dept._id,
        teamId: otherTeamId,
        data: { name: 'Cross Team' }
      })
    ).toBeNull();
    expect((await repo.findRootByTeam({ teamId }))?.name).toBe('ROOT');

    // 局部更新仅覆盖显式传入字段，返回更新前窄快照，并保留显式清空 description: '' 与空更新保护
    const before1 = await repo.updateNonRootById({
      id: dept._id,
      teamId,
      data: { name: 'New Name' }
    });
    expect(before1).toEqual({
      _id: dept._id,
      name: 'Old Name',
      avatar: '/old.png',
      description: 'Old Desc'
    });
    const after1 = (await repo.listByTeam({ teamId, path: '/root' })).find(
      (item) => item._id === dept._id
    );
    expect(after1).toMatchObject({
      name: 'New Name',
      avatar: '/old.png',
      description: 'Old Desc'
    });

    const beforeEmpty = await repo.updateNonRootById({
      id: dept._id,
      teamId,
      data: {}
    });
    expect(beforeEmpty).toEqual({
      _id: dept._id,
      name: 'New Name',
      avatar: '/old.png',
      description: 'Old Desc'
    });

    const before2 = await repo.updateNonRootById({
      id: dept._id,
      teamId,
      data: { description: '' }
    });
    expect(before2?.description).toBe('Old Desc');
    expect(
      (await repo.listByTeam({ teamId, path: '/root' })).find((item) => item._id === dept._id)
        ?.description
    ).toBe('');

    // 注入历史脏根组织与脏子组织，验证窄视图与审计补查容错
    if (ctx.dialect === 'mongo') {
      const corruptedRootTeamId = createEntityId();
      const corruptedRootOrgId = createEntityId();
      await ctx.insertRawRow({
        table: OrgCollectionName,
        row: {
          _id: new Types.ObjectId(corruptedRootOrgId),
          teamId: new Types.ObjectId(corruptedRootTeamId),
          pathId: 'corrupted-root',
          path: '',
          name: 'ROOT',
          avatar: { bad: true },
          description: 42,
          updateTime: 'not-a-date'
        }
      });
      expect(await repo.findRootByTeam({ teamId: corruptedRootTeamId })).toEqual({
        _id: corruptedRootOrgId,
        teamId: corruptedRootTeamId,
        pathId: 'corrupted-root',
        path: '',
        name: 'ROOT'
      });

      const corruptedDateOrgId = createEntityId();
      const corruptedAvatarOrgId = createEntityId();
      const corruptedDisplayOrgId = createEntityId();
      const legacyNullPathOrgId = createEntityId();
      await ctx.insertRawRow({
        table: OrgCollectionName,
        row: {
          _id: new Types.ObjectId(corruptedDateOrgId),
          teamId: new Types.ObjectId(teamId),
          pathId: 'corrupted-date',
          path: '/root',
          name: 'Corrupted Date Dept',
          avatar: null,
          description: null,
          updateTime: 'not-a-date'
        }
      });
      await ctx.insertRawRow({
        table: OrgCollectionName,
        row: {
          _id: new Types.ObjectId(corruptedAvatarOrgId),
          teamId: new Types.ObjectId(teamId),
          pathId: 'corrupted-avatar',
          path: '/root',
          name: 'Corrupted Avatar Dept',
          avatar: { bad: true },
          updateTime: 'not-a-date'
        }
      });
      await ctx.insertRawRow({
        table: OrgCollectionName,
        row: {
          _id: new Types.ObjectId(corruptedDisplayOrgId),
          teamId: new Types.ObjectId(teamId),
          pathId: 'corrupted-display',
          path: '/root/corrupted-date',
          name: 12345,
          avatar: { bad: true },
          updateTime: 'not-a-date'
        }
      });
      await ctx.insertRawRow({
        table: OrgCollectionName,
        row: {
          _id: new Types.ObjectId(legacyNullPathOrgId),
          teamId: 'not-an-object-id',
          pathId: 'legacy-null-path',
          path: null,
          name: 'Legacy Null Path Dept',
          updateTime: 'not-a-date'
        }
      });

      expect(await repo.findTreeDisplayById({ id: corruptedDateOrgId, teamId })).toEqual({
        _id: corruptedDateOrgId,
        path: '/root',
        pathId: 'corrupted-date',
        name: 'Corrupted Date Dept',
        avatar: undefined
      });
      expect(await repo.findTreeNodeById({ id: corruptedDateOrgId, teamId })).toEqual({
        _id: corruptedDateOrgId,
        teamId,
        pathId: 'corrupted-date',
        path: '/root',
        name: 'Corrupted Date Dept'
      });
      expect(await repo.listNamesByIds({ teamId, ids: [corruptedAvatarOrgId] })).toEqual([
        { _id: corruptedAvatarOrgId, name: 'Corrupted Avatar Dept' }
      ]);
      expect(await repo.listNamePathIdsByIds({ ids: [legacyNullPathOrgId] })).toEqual([
        {
          _id: legacyNullPathOrgId,
          name: 'Legacy Null Path Dept',
          pathId: 'legacy-null-path'
        }
      ]);
      expect(await repo.listTreeNodesByIds({ ids: [legacyNullPathOrgId] })).toEqual([]);
      expect(await repo.listNamePathIdsByIds({ ids: ['invalid'] })).toEqual([]);
      expect(await repo.listNamesByTeam({ teamId })).toEqual(
        expect.arrayContaining([
          { _id: dept._id, name: 'New Name' },
          { _id: corruptedAvatarOrgId, name: 'Corrupted Avatar Dept' }
        ])
      );
      expect(await repo.listDisplaysByIds({ teamId, ids: [corruptedDateOrgId] })).toEqual([
        { _id: corruptedDateOrgId, name: 'Corrupted Date Dept', avatar: undefined }
      ]);
      expect(await repo.listTreeDisplaysByTeam({ teamId, useReadReplica: false })).toEqual(
        expect.arrayContaining([
          {
            _id: corruptedDateOrgId,
            path: '/root',
            pathId: 'corrupted-date',
            name: 'Corrupted Date Dept',
            avatar: undefined
          }
        ])
      );
      expect(await repo.listPathsByIds({ ids: [corruptedDisplayOrgId] })).toEqual([
        { _id: corruptedDisplayOrgId, path: '/root/corrupted-date' }
      ]);
      expect(await repo.listPathIdsByTeam({ teamId })).toEqual(
        expect.arrayContaining([{ _id: corruptedDisplayOrgId, pathId: 'corrupted-display' }])
      );
      expect(
        await repo.existsByTeamAndPathPrefix({ teamId, pathPrefix: '/root/corrupted-date' })
      ).toBe(true);

      const auditRows = await repo.listAuditDisplaysByIds({
        teamId,
        ids: [dept._id, corruptedDisplayOrgId],
        useReadReplica: true
      });
      expect(auditRows).toEqual(
        expect.arrayContaining([
          { _id: dept._id, name: 'New Name', avatar: '/old.png' },
          { _id: corruptedDisplayOrgId, name: undefined, avatar: undefined }
        ])
      );
    } else {
      const nullFieldsOrgId = createEntityId();
      const badTeamIdOrgId = createEntityId();
      await ctx.insertRawRow({
        table: OrgTableName,
        row: {
          _id: nullFieldsOrgId,
          team_id: teamId,
          path_id: 'null-fields',
          path: '/root',
          name: 'Null Fields Dept',
          avatar: null,
          description: null,
          update_time: new Date('2026-01-01T00:00:00.000Z')
        }
      });
      await ctx.insertRawRow({
        table: OrgTableName,
        row: {
          _id: badTeamIdOrgId,
          team_id: 'not-an-object-id',
          path_id: 'bad-team-id',
          path: '/broken',
          name: 'Bad TeamId Dept',
          avatar: null,
          description: null,
          update_time: new Date('2026-01-01T00:00:00.000Z')
        }
      });

      expect(await repo.findTreeDisplayById({ id: nullFieldsOrgId, teamId })).toEqual({
        _id: nullFieldsOrgId,
        path: '/root',
        pathId: 'null-fields',
        name: 'Null Fields Dept',
        avatar: undefined
      });
      expect(await repo.listNamePathIdsByIds({ ids: [badTeamIdOrgId] })).toEqual([
        {
          _id: badTeamIdOrgId,
          name: 'Bad TeamId Dept',
          pathId: 'bad-team-id'
        }
      ]);
      expect(await repo.listTreeNodesByIds({ ids: [badTeamIdOrgId] })).toEqual([]);
      expect(
        await repo.listAuditDisplaysByIds({
          teamId,
          ids: [dept._id, nullFieldsOrgId],
          useReadReplica: true
        })
      ).toEqual(
        expect.arrayContaining([
          { _id: dept._id, name: 'New Name', avatar: '/old.png' },
          { _id: nullFieldsOrgId, name: 'Null Fields Dept', avatar: undefined }
        ])
      );
    }

    // 审计补查非法 teamId 必须在写库前按 ZodError 失败（双后端统一负例断言）
    const invalidAuditErr = await repo
      .listAuditDisplaysByIds({ teamId: 'invalid-team', ids: [dept._id] })
      .catch((error: unknown) => error);
    expect(invalidAuditErr).toBeInstanceOf(ZodError);
    expect((invalidAuditErr as ZodError).issues[0]?.code).toBe('invalid_format');

    // listTreeNodesByIds 校验单/多团队交集语义（不相交返回空）
    expect(
      await repo.listTreeNodesByIds({
        ids: [dept._id],
        teamId,
        teamIds: [otherTeamId]
      })
    ).toEqual([]);
    expect(
      await repo.listTreeNodesByIds({
        ids: [dept._id],
        teamId,
        teamIds: [teamId, otherTeamId]
      })
    ).toHaveLength(1);

    // WriteSchema 与 create / createMany 严格非空校验：拒绝空 name 与显式空 pathId，允许 root path: '' 与缺省 pathId
    expect(CreateOrgWriteSchema.safeParse({ teamId: 'bad', name: 'x', path: '' }).success).toBe(
      false
    );
    expect(UpdateOrgWriteSchema.safeParse({}).success).toBe(true);
    for (const invalidPayload of [
      { teamId, name: '', path: '/root' },
      { teamId, name: 'Valid', path: '/root', pathId: '' }
    ]) {
      const expectedField = invalidPayload.name === '' ? 'name' : 'pathId';
      const singleErr = await repo
        .create({ data: invalidPayload })
        .catch((error: unknown) => error);
      expect(singleErr).toBeInstanceOf(ZodError);
      expect((singleErr as ZodError).issues[0]?.path).toEqual([expectedField]);

      const batchErr = await repo
        .createMany({ items: [invalidPayload] })
        .catch((error: unknown) => error);
      expect(batchErr).toBeInstanceOf(ZodError);
      expect((batchErr as ZodError).issues[0]?.path).toEqual([expectedField]);
    }
  });

  it('handles cross-chunk createMany, lookup, and updatePaths (>500 rows) preserving exact order', async () => {
    const teamId = createEntityId();
    const total = DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1;
    const items = Array.from({ length: total }, (_, index) => ({
      teamId,
      pathId: `node-${index}`,
      path: '/root',
      name: `Dept ${index}`
    }));

    const created = await repo.createMany({ items });
    expect(created).toHaveLength(total);
    expect(created[0]?.pathId).toBe('node-0');
    expect(created[total - 1]?.pathId).toBe(`node-${total - 1}`);
    expect(await repo.createMany({ items: [] })).toEqual([]);

    const ids = created.map((org) => org._id);
    expect((await repo.findTeamOrgIds({ teamId, orgIds: ids })).size).toBe(total);
    expect(await repo.listNamesByIds({ teamId, ids })).toHaveLength(total);
    expect(await repo.listNamePathIdsByIds({ ids })).toHaveLength(total);
    expect(await repo.listDisplaysByIds({ teamId, ids })).toHaveLength(total);
    expect(
      await repo.listIdsByTeamAndPathIds({
        teamId,
        pathIds: created.map((org) => org.pathId)
      })
    ).toHaveLength(total);

    const modified = await repo.updatePaths({
      teamId,
      updates: created.map((org) => ({ id: org._id, path: '/root/batch' }))
    });
    expect(modified).toBe(total);
    expect(await repo.countByTeamAndPath({ teamId, path: '/root/batch' })).toBe(total);
  });

  it('matches Unicode names identically across MongoDB and OceanBase in listByTeam', async () => {
    const teamId = createEntityId();
    const names = [
      'İstanbul',
      'İZMİR',
      'ΑΘΗΝΑΣ',
      'ΟΣ',
      'café',
      'FASTGPT',
      '广州',
      'Straße',
      'Kelvin',
      'µs',
      'Ång',
      'ſearch',
      '研发A组',
      '研发Ａ组',
      '部门1',
      '部门１',
      '営業カナ',
      '営業かな',
      '営業ｶﾅ',
      '分组1',
      '分组①',
      'Meta\\[]().*+?^$|End',
      'ram_ɤ',
      'ram_Ɤ',
      'cyr_Ᲊ',
      'cyr_ᲊ',
      'a\\0b'
    ] as const;
    const idByName = new Map<string, string>();
    for (const [idx, name] of names.entries()) {
      const created = await repo.create({
        data: { teamId, pathId: `unicode-${idx}`, path: '/root', name }
      });
      idByName.set(name, created._id);
    }

    const assertMatches = async (targetRepo: OrgRepository) => {
      for (const name of names) {
        const expectedId = idByName.get(name)!;
        const listed = await targetRepo.listByTeam({ teamId, searchKey: name, limit: 1 });
        expect(
          listed.map((item) => item._id),
          `org listByTeam exact Unicode search "${name}"`
        ).toEqual([expectedId]);
      }

      // 大小写与 Simple Case Folding 等价类正例（不含宽度/假名/圈号折叠）
      const positiveAliases: readonly [string, readonly string[]][] = [
        ['ος', ['ΟΣ']],
        ['ς', ['ΑΘΗΝΑΣ', 'ΟΣ']],
        ['σ', ['ΑΘΗΝΑΣ', 'ΟΣ']],
        ['Σ', ['ΑΘΗΝΑΣ', 'ΟΣ']],
        ['CAFÉ', ['café']],
        ['STRAẞE', ['Straße']],
        ['Kelvin', ['Kelvin']],
        ['ΜS', ['µs']],
        ['μs', ['µs']],
        ['Ång', ['Ång']],
        ['SEARCH', ['ſearch']],
        ['研发a组', ['研发A组']],
        ['研发ａ组', ['研发Ａ组']],
        ['meta\\[]().*+?^$|end', ['Meta\\[]().*+?^$|End']],
        // Unicode 14.0.0 边界：单字符查询互不折叠，仅命中各自记录
        ['ɤ', ['ram_ɤ']],
        ['Ɤ', ['ram_Ɤ']],
        ['Ᲊ', ['cyr_Ᲊ']],
        ['ᲊ', ['cyr_ᲊ']],
        // 字面量 '\\0'（反斜杠 + '0'）保持普通文本匹配，不误匹配无关记录
        ['a\\0b', ['a\\0b']]
      ];
      for (const [searchKey, expectedNames] of positiveAliases) {
        const expectedIds = expectedNames.map((name) => idByName.get(name)!).sort();
        expect(
          (await targetRepo.listByTeam({ teamId, searchKey, limit: 10 })).map((i) => i._id).sort(),
          `org listByTeam alias "${searchKey}" -> "${expectedNames.join(',')}"`
        ).toEqual(expectedIds);
      }

      // 土耳其语带点大写 'İ' 与 ASCII 'i' 或组合序列 'i\u0307'（完整与部分前缀）以及无重音 'cafe' 在两库均不匹配
      for (const missKey of ['istanbul', 'istan', 'i\u0307stanbul', 'i\u0307sta', 'cafe']) {
        expect(
          await targetRepo.listByTeam({ teamId, searchKey: missKey }),
          `org listByTeam miss for "${missKey}"`
        ).toEqual([]);
      }

      // 真实 NUL 字节在 MongoDB PCRE2 与 OceanBase REGEXP_LIKE 均拒绝（与字面量 '\\0' 区分）
      await expect(targetRepo.listByTeam({ teamId, searchKey: 'a\0b' })).rejects.toThrow(
        ctx.dialect === 'oceanbase' ? RangeError : /null|nul/i
      );
    };

    await assertMatches(repo);

    if (ctx.dialect === 'oceanbase') {
      const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
        datasource: 'main'
      }) as Kysely<OrgDatabase>;
      await obDb.connection().execute(async (conn) => {
        const sessionVars = await sql<{ mode: string; cc: string }>`
          SELECT @@SESSION.sql_mode AS mode, @@SESSION.collation_connection AS cc
        `.execute(conn);
        const originalMode = sessionVars.rows[0]?.mode ?? '';
        const originalCollation = sessionVars.rows[0]?.cc ?? 'utf8mb4_bin';
        const noBackslashMode = originalMode
          ? `${originalMode},NO_BACKSLASH_ESCAPES`
          : 'NO_BACKSLASH_ESCAPES';
        const isolatedRuntime = new DbRuntime({
          dialect: 'oceanbase',
          mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
          oceanBaseExecutorResolver: () => conn
        });
        const isolatedRepo = new OceanBaseOrgRepository(isolatedRuntime);
        try {
          await sql`SET SESSION sql_mode = ${noBackslashMode}`.execute(conn);
          await sql`SET SESSION collation_connection = 'utf8mb4_general_ci'`.execute(conn);
          await assertMatches(isolatedRepo);
        } finally {
          await sql`SET SESSION sql_mode = ${originalMode}`.execute(conn);
          await sql`SET SESSION collation_connection = ${originalCollation}`.execute(conn);
          await isolatedRuntime.close();
        }
      });

      // 写入多租户噪声行并 ANALYZE 后验证 REGEXP_LIKE 查询仍走 fg_ 复合索引，无全表扫描。
      const noiseOrgs = Array.from({ length: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE }, (_, idx) => ({
        _id: createEntityId(),
        team_id: createEntityId(),
        path_id: `regex-noise-${idx}`,
        path: `/noise/${idx}`,
        name: `RegexNoiseOrg-${idx}`,
        avatar: null,
        description: null,
        update_time: new Date()
      }));
      await obDb.insertInto(OrgTableName).values(noiseOrgs).execute();
      await sql.raw(`ANALYZE TABLE \`${OrgTableName}\``).execute(obDb);

      const executor = obDb.getExecutor();
      const executeSpy = vi.spyOn(executor, 'executeQuery');
      const captured: CompiledQuery[] = [];
      try {
        await repo.listByTeam({ teamId, searchKey: '研发A组', limit: 10 });
        for (const call of executeSpy.mock.calls) {
          if (call[0] !== undefined) {
            captured.push(call[0]);
          }
        }
      } finally {
        executeSpy.mockRestore();
      }
      expect(captured).toHaveLength(1);
      expect(captured[0]!.sql).toContain('REGEXP_LIKE');
      expect(captured[0]!.sql).not.toContain('utf8mb4_0900_as_ci');
      const explainRes = await obDb.executeQuery<Record<string, unknown>>(
        CompiledQuery.raw(`EXPLAIN ${captured[0]!.sql}`, [...captured[0]!.parameters])
      );
      const planText = JSON.stringify(explainRes.rows);
      expect(planText, `expected fg_ index for org listByTeam: ${planText}`).toMatch(
        /team_orgs\(fg_torg_team_/
      );
      expect(planText, `unexpected TABLE FULL SCAN for org listByTeam: ${planText}`).not.toContain(
        'TABLE FULL SCAN'
      );
    }
  }, 60_000);

  it('rejects foreign dialect and wrong-datasource DbSession even on early-return inputs', async () => {
    const teamId = createEntityId();
    const foreignDialect = createManagedDbSession({
      dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    const wrongDatasource = createManagedDbSession({
      dialect: ctx.dialect,
      datasource: 'log',
      nativeTx: {}
    });

    try {
      for (const invalidTx of [foreignDialect.session, wrongDatasource.session]) {
        await expect(repo.findTreeDisplayById({ id: 'invalid', tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(repo.findTreeNodeById({ id: 'invalid', tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(repo.findDisplayById({ id: 'invalid', tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(repo.findRootByTeam({ teamId: 'invalid', tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repo.findTeamOrgIds({ teamId: 'invalid', orgIds: [], tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.listIdsByTeamAndPathIds({ teamId: 'invalid', pathIds: [], tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repo.listPathsByIds({ ids: [], tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repo.listPathsByTeamAndPathPrefix({ teamId: 'invalid', pathPrefix: '', tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repo.listPathIdsByTeam({ teamId: 'invalid', tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repo.existsByTeamAndPathPrefix({ teamId: 'invalid', pathPrefix: '', tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repo.listNamesByIds({ ids: [], tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(repo.listNamePathIdsByIds({ ids: [], tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(repo.listNamesByTeam({ teamId: 'invalid', tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(repo.listDisplaysByIds({ ids: [], tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repo.listAuditDisplaysByIds({ teamId, ids: [], tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.listTreeDisplaysByTeam({ teamId: 'invalid', tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repo.listTreeNodesByIds({ ids: [], tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repo.listTreeNodesByTeamPathIds({ queries: [], tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repo.listByTeam({ teamId: 'invalid', tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repo.countByTeamAndPath({ teamId: 'invalid', path: '', tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.create({ data: { teamId: 'invalid', name: 'x', path: '' }, tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repo.createMany({ items: [], tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repo.updateNonRootById({ id: 'invalid', teamId: 'invalid', data: {}, tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.updatePaths({ teamId: 'invalid', updates: [], tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.deleteById({ id: 'invalid', teamId: 'invalid', tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repo.deleteByTeam({ teamId: 'invalid', tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
      }
    } finally {
      foreignDialect.dispose('aborted');
      wrongDatasource.dispose('aborted');
    }
  });
});

describe('OrgRepository MongoDB explain, index upgrade & Phase 1A topology', () => {
  it('hits teamId_1_path_1 and teamId_1_pathId_1 indexes with zero COLLSCAN and upgrades legacy indexes in-place', async () => {
    const harness = await createMongoTestHarness({
      collections: [orgMongoCollection]
    });
    try {
      const repo = injectRepo(OrgRepoToken);
      const model = harness.getModel(orgMongoCollection);
      const teamId = createEntityId();

      await repo.createMany({
        items: [
          { teamId, pathId: 'root', path: '', name: 'ROOT' },
          { teamId, pathId: 'a', path: '/root', name: 'A' },
          { teamId, pathId: 'b', path: '/root/a', name: 'B' }
        ]
      });

      const prefixExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listPathsByTeamAndPathPrefix({ teamId, pathPrefix: '/root/a' })
      });
      expect(prefixExplain.explain.usesIndex('teamId_1_path_1')).toBe(true);
      expect(prefixExplain.explain.hasCollscan).toBe(false);
      expect(prefixExplain.explain.hasSort).toBe(false);

      const existsPrefixExplain = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.existsByTeamAndPathPrefix({ teamId, pathPrefix: '/root/a' })
      });
      expect(existsPrefixExplain.explain.usesIndex('teamId_1_path_1')).toBe(true);
      expect(existsPrefixExplain.explain.hasCollscan).toBe(false);

      const slashPrefixExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listPathsByTeamAndPathPrefix({ teamId, pathPrefix: '/root/a/' })
      });
      expect(slashPrefixExplain.explain.usesIndex('teamId_1_path_1')).toBe(true);
      expect(slashPrefixExplain.explain.hasCollscan).toBe(false);
      expect(slashPrefixExplain.explain.hasSort).toBe(false);

      const longPrefix = `/${'p'.repeat(84_000)}`;
      const longPrefixExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listPathsByTeamAndPathPrefix({ teamId, pathPrefix: longPrefix })
      });
      expect(longPrefixExplain.explain.usesIndex('teamId_1_path_1')).toBe(true);
      expect(longPrefixExplain.explain.hasCollscan).toBe(false);
      expect(longPrefixExplain.explain.hasSort).toBe(false);

      const rootExplain = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findRootByTeam({ teamId })
      });
      expect(rootExplain.explain.usesIndex('teamId_1_path_1')).toBe(true);
      expect(rootExplain.explain.hasCollscan).toBe(false);

      const pathIdExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listIdsByTeamAndPathIds({ teamId, pathIds: ['root', 'a'] })
      });
      expect(pathIdExplain.explain.usesIndex('teamId_1_pathId_1')).toBe(true);
      expect(pathIdExplain.explain.hasCollscan).toBe(false);

      // 校验旧库就地升级零漂移与全注册表过滤同步
      await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: orgMongoCollection,
        legacyIndexes: [
          { key: { teamId: 1, path: 1 } },
          { key: { teamId: 1, pathId: 1 }, options: { unique: true } }
        ]
      });

      const syncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: coreMongoCollections,
        datasource: 'main'
      });
      expect(syncReport.errors.filter((e) => e.collection === OrgCollectionName)).toEqual([]);
      expect(
        syncReport.optionDriftWarnings.filter((w) => w.collection === OrgCollectionName)
      ).toEqual([]);
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('declares native OceanBase utf8mb4_bin DDL with fg_ index naming and registers both backends', () => {
    expect(ORG_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `team_orgs`');
    expect(ORG_OCEANBASE_DDL).toContain('`path_id` MEDIUMTEXT NOT NULL');
    expect(ORG_OCEANBASE_DDL).toContain(
      '`path_id_sha256` CHAR(64) GENERATED ALWAYS AS (SHA2(`path_id`, 256)) STORED NOT NULL'
    );
    expect(ORG_OCEANBASE_DDL).toContain('`path` MEDIUMTEXT NOT NULL');
    expect(ORG_OCEANBASE_DDL).toContain('`name` MEDIUMTEXT NOT NULL');
    expect(ORG_OCEANBASE_DDL).toContain('`avatar` MEDIUMTEXT NULL');
    expect(ORG_OCEANBASE_DDL).toContain('`update_time` DATETIME(3) NOT NULL');
    expect(ORG_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_torg_team_path_id` (`team_id`, `path_id_sha256`)'
    );
    expect(ORG_OCEANBASE_DDL).toContain('KEY `fg_torg_team_path` (`team_id`, `path`(191))');
    expect(ORG_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');

    const dualBackends = createContractBackends({
      mongoCollections: [orgMongoCollection],
      oceanBaseTables: [OrgTableName],
      oceanBaseDdls: coreOceanBaseDdls,
      env: {
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1',
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://127.0.0.1:2881/fastgpt_test'
      }
    });
    expect(dualBackends.map((backend) => backend.dialect)).toEqual(['mongo', 'oceanbase']);
  });

  it('counts updatePaths strictly by numChangedRows when Kysely reports matched=1 and changed=0', async () => {
    const mock = createMockOceanBaseKysely(() => ({
      rows: [],
      numAffectedRows: BigInt(1),
      numChangedRows: BigInt(0)
    }));

    await closeDbRuntime();
    try {
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        oceanBaseExecutorResolver: () => mock.db,
        transactionRunner: vi.fn(async ({ execute }) => execute(mock.db))
      });
      const obRepo = injectRepo(OrgRepoToken);
      const modified = await obRepo.updatePaths({
        teamId: createEntityId(),
        updates: [{ id: createEntityId(), path: '/same' }]
      });
      expect(modified).toBe(0);
    } finally {
      await closeDbRuntime();
    }
  });

  it('enforces explicit local readConcern on replica search and audit lookups under majority connection while preserving tx readConcern', async () => {
    const harness = await createMongoTestHarness({
      collections: [orgMongoCollection],
      connectOptions: {
        readConcern: { level: 'majority' },
        monitorCommands: true
      }
    });

    try {
      const repo = injectRepo(OrgRepoToken);
      const teamId = createEntityId();
      const org = await repo.create({
        data: { teamId, name: 'Engineering Dept', path: '/root', pathId: 'eng' }
      });

      const started: Array<{ commandName: string; command: Record<string, unknown> }> = [];
      const listener = (event: { commandName: string; command: Record<string, unknown> }) => {
        started.push({ commandName: event.commandName, command: event.command });
      };
      const nativeClient = harness.client.connection.getClient();
      nativeClient.on('commandStarted', listener);
      const findOrgQueries = () =>
        started.filter(
          (entry) => entry.commandName === 'find' && entry.command.find === OrgCollectionName
        );

      try {
        // 1. 副本搜索与审计补查：在连接默认 majority 下显式下发 local + secondaryPreferred
        started.length = 0;
        const searchHits = await repo.listByTeam({
          teamId,
          searchKey: 'Engineering',
          limit: 10,
          useReadReplica: true
        });
        expect(searchHits).toHaveLength(1);
        const replicaSearchCmds = findOrgQueries();
        expect(replicaSearchCmds).toHaveLength(1);
        expect(replicaSearchCmds[0]?.command.readConcern).toEqual({ level: 'local' });
        expect(replicaSearchCmds[0]?.command.$readPreference).toEqual({
          mode: 'secondaryPreferred'
        });

        started.length = 0;
        const auditHits = await repo.listAuditDisplaysByIds({
          teamId,
          ids: [org._id],
          useReadReplica: true
        });
        expect(auditHits).toHaveLength(1);
        const replicaAuditCmds = findOrgQueries();
        expect(replicaAuditCmds).toHaveLength(1);
        expect(replicaAuditCmds[0]?.command.readConcern).toEqual({ level: 'local' });
        expect(replicaAuditCmds[0]?.command.$readPreference).toEqual({
          mode: 'secondaryPreferred'
        });

        // 2. 主库直读（未开启副本读或显式 useReadReplica: false）保持连接默认 readConcern（不被覆写为 local）
        started.length = 0;
        await repo.listByTeam({ teamId, searchKey: 'Engineering', useReadReplica: false });
        await repo.listAuditDisplaysByIds({ teamId, ids: [org._id] });
        const primaryCmds = findOrgQueries();
        expect(primaryCmds).toHaveLength(2);
        expect(primaryCmds[0]?.command.readConcern).toMatchObject({ level: 'majority' });
        expect(primaryCmds[1]?.command.readConcern).toMatchObject({ level: 'majority' });

        // 3. 活跃事务内即使传入 useReadReplica: true，也不下发单命令 local，保留事务自身一致性与主库读己之写
        started.length = 0;
        await runInTransaction(
          async (tx) => {
            expect(
              await repo.listByTeam({ teamId, searchKey: 'Engineering', useReadReplica: true, tx })
            ).toHaveLength(1);
            expect(
              await repo.listAuditDisplaysByIds({
                teamId,
                ids: [org._id],
                useReadReplica: true,
                tx
              })
            ).toHaveLength(1);
          },
          { repos: [OrgRepoToken] }
        );
        const txCmds = findOrgQueries();
        expect(txCmds).toHaveLength(2);
        expect(txCmds[0]?.command.readConcern).toMatchObject({ level: 'majority' });
        expect(txCmds[1]?.command.readConcern).toBeUndefined();
        // MongoDB 驱动在 directConnection=true（Single 拓扑）下会对事务命令下发 primaryPreferred，断言未下发副本读偏好且保持主库兼容模式
        for (const txCmd of txCmds) {
          const rawReadPreference = txCmd.command.$readPreference;
          const txReadPreferenceMode =
            typeof rawReadPreference === 'object' &&
            rawReadPreference !== null &&
            'mode' in rawReadPreference
              ? rawReadPreference.mode
              : rawReadPreference;
          expect(txReadPreferenceMode).not.toBe('secondaryPreferred');
          expect([undefined, 'primary', 'primaryPreferred']).toContain(txReadPreferenceMode);
        }
      } finally {
        nativeClient.off('commandStarted', listener);
      }
    } finally {
      await harness.close();
    }
  }, 60_000);
});
