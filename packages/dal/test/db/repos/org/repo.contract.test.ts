import { Mongoose, Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { OrgRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import {
  CreateOrgWriteSchema,
  UpdateOrgWriteSchema,
  type OrgRepository
} from '@fastgpt/dal/db/repos/org/repo.type';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  buildWorkerIsolatedDatabaseName,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { OrgCollectionName, orgMongoCollection } from '../../../../db/repos/org/mongo/schema';

const backends = createContractBackends({
  mongoCollections: [orgMongoCollection]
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
    await expect(
      repo.create({
        data: { teamId: teamA, name: 'Dup Eng', path: `/${root.pathId}`, pathId: 'eng' }
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);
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
    const [root, parent, childA, childB, siblingSpecial] = await repo.createMany({
      items: [
        { teamId, pathId: 'root', path: '', name: 'ROOT' },
        { teamId, pathId: 'dept.1', path: '/root', name: 'Dept [Alpha]' },
        { teamId, pathId: 'sub1', path: '/root/dept.1', name: 'Sub 1' },
        { teamId, pathId: 'leaf1', path: '/root/dept.1/sub1', name: 'Leaf 1' },
        { teamId, pathId: 'deptX1', path: '/root/deptX1', name: 'Dot Collision' }
      ]
    });
    await repo.create({
      data: { teamId: otherTeamId, pathId: 'dept.1', path: '/root', name: 'Foreign Dept' }
    });

    // 物化路径前缀必须精确转义正则元字符（`.` 不得误匹配 `X`）
    const prefixPaths = await repo.listPathsByTeamAndPathPrefix({
      teamId,
      pathPrefix: '/root/dept.1'
    });
    expect(prefixPaths.map((item) => item._id).sort()).toEqual([childA._id, childB._id].sort());
    expect(prefixPaths.some((item) => item._id === siblingSpecial._id)).toBe(false);

    expect(await repo.existsByTeamAndPathPrefix({ teamId, pathPrefix: '/root/dept.1' })).toBe(true);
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
    expect(await repo.updatePaths({ teamId, updates: [] })).toBe(0);
  });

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

    // 窄读视图不受无关损坏字段影响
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
    // 插件用户信息窄投影：隔离 path: null / 损坏 teamId，同时保持 listTreeNodesByIds 树节点契约独立不变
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

    // 审计回表：严格拒绝非法 teamId（防静默返回 [] 误标 deleted: true），并对脏展示值独立降级不丢行
    await expect(
      repo.listAuditDisplaysByIds({ teamId: 'invalid-team', ids: [corruptedDisplayOrgId] })
    ).rejects.toThrow();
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

    // WriteSchema 校验
    expect(CreateOrgWriteSchema.safeParse({ teamId: 'bad', name: 'x', path: '' }).success).toBe(
      false
    );
    expect(UpdateOrgWriteSchema.safeParse({}).success).toBe(true);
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

  it('fails closed in pure OceanBase mode and routes hybrid fallbackMongo while rejecting foreign OceanBase tx', async () => {
    const teamId = createEntityId();
    const orgId = createEntityId();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => injectRepo(OrgRepoToken).findTreeDisplayById({ id: orgId, teamId }),
        () => injectRepo(OrgRepoToken).findRootByTeam({ teamId }),
        () => injectRepo(OrgRepoToken).deleteByTeam({ teamId })
      ],
      expectedMessagePattern: /OceanBase OrgRepository is not yet implemented/
    });

    await runPhase1AHybridVerification({
      collections: [orgMongoCollection],
      verify: async ({ assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(OrgRepoToken);
        const created = await runInTransaction(
          (tx) => repo.create({ data: { teamId, name: 'Hybrid Org', path: '' }, tx }),
          { repos: [OrgRepoToken] }
        );
        expect(created.name).toBe('Hybrid Org');

        // 即使输入为空数组或非法 ID，首行 readOpts/txOpts 仍必须 fail-closed 拒绝外方言 OceanBase tx
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findTreeDisplayById({ id: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findTreeNodeById({ id: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.findDisplayById({ id: 'invalid', tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findRootByTeam({ teamId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findTeamOrgIds({ teamId: 'invalid', orgIds: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listIdsByTeamAndPathIds({ teamId: 'invalid', pathIds: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.listPathsByIds({ ids: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listPathsByTeamAndPathPrefix({ teamId: 'invalid', pathPrefix: '', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listPathIdsByTeam({ teamId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.existsByTeamAndPathPrefix({ teamId: 'invalid', pathPrefix: '', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.listNamesByIds({ ids: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) => repo.listNamePathIdsByIds({ ids: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listNamesByTeam({ teamId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.listDisplaysByIds({ ids: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listAuditDisplaysByIds({ teamId, ids: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listTreeDisplaysByTeam({ teamId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.listTreeNodesByIds({ ids: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listTreeNodesByTeamPathIds({ queries: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.listByTeam({ teamId: 'invalid', tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.countByTeamAndPath({ teamId: 'invalid', path: '', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.create({ data: { teamId: 'invalid', name: 'x', path: '' }, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.createMany({ items: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.updateNonRootById({ id: 'invalid', teamId: 'invalid', data: {}, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.updatePaths({ teamId: 'invalid', updates: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.deleteById({ id: 'invalid', teamId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.deleteByTeam({ teamId: 'invalid', tx: obTx })
        );
      }
    });
  }, 60_000);

  it('enforces explicit local readConcern on replica search and audit lookups under majority connection while preserving tx readConcern', async () => {
    const externalUri = process.env.FASTGPT_TEST_MONGODB_URI?.trim() ?? '';
    let replSet: { getUri: (dbName?: string) => string; stop: () => Promise<boolean> } | undefined;
    if (externalUri.length === 0) {
      const { MongoMemoryReplSet } = await import('mongodb-memory-server');
      replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    }

    const baseUri = externalUri.length > 0 ? externalUri : replSet!.getUri();
    const dbName = buildWorkerIsolatedDatabaseName('fg_dal_org_rc');
    const majorityClient = new Mongoose();
    majorityClient.set('strictQuery', 'throw');
    majorityClient.set('autoIndex', false);

    try {
      await majorityClient.connect(baseUri, {
        dbName,
        readConcern: { level: 'majority' },
        monitorCommands: true
      });
      await closeDbRuntime();
      configureDbRuntime({
        dialect: 'mongo',
        mainWriteUrl: baseUri,
        ...createMongoRuntimeDeps({ getMainClient: () => majorityClient })
      });
      await syncMongoCollectionIndexes({
        client: majorityClient,
        collections: [orgMongoCollection]
      });

      const repo = injectRepo(OrgRepoToken);
      const teamId = createEntityId();
      const org = await repo.create({
        data: { teamId, name: 'Engineering Dept', path: '/root', pathId: 'eng' }
      });

      const started: Array<{ commandName: string; command: Record<string, unknown> }> = [];
      const listener = (event: { commandName: string; command: Record<string, unknown> }) => {
        started.push({ commandName: event.commandName, command: event.command });
      };
      const nativeClient = majorityClient.connection.getClient();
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
        expect(txCmds[0]?.command.$readPreference).toBeUndefined();
      } finally {
        nativeClient.off('commandStarted', listener);
      }
    } finally {
      await closeDbRuntime();
      await majorityClient.connection.dropDatabase().catch(() => undefined);
      await majorityClient.disconnect().catch(() => undefined);
      await replSet?.stop().catch(() => undefined);
    }
  }, 60_000);
});
