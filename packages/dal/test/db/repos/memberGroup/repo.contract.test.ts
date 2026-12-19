import { CompiledQuery, sql, type Kysely } from 'kysely';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  isOceanBaseUniqueConflictOnKey
} from '@fastgpt/dal/db/oceanbase/base';
import { buildOceanBaseSessionInitSql } from '@fastgpt/dal/db/oceanbase/runtime';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import {
  CreateMemberGroupWriteSchema,
  UpdateMemberGroupWriteSchema,
  type MemberGroupRepository
} from '@fastgpt/dal/db/repos/memberGroup/repo.type';
import { coreMongoCollections, coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { DbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { groupMemberMongoCollection } from '../../../../db/repos/groupMember/mongo/schema';
import {
  GROUP_MEMBER_OCEANBASE_DDL,
  GroupMemberTableName
} from '../../../../db/repos/groupMember/oceanbase/table';
import {
  MemberGroupCollectionName,
  memberGroupMongoCollection
} from '../../../../db/repos/memberGroup/mongo/schema';
import { OceanBaseMemberGroupRepository } from '../../../../db/repos/memberGroup/oceanbase/repo';
import {
  MEMBER_GROUP_OCEANBASE_DDL,
  MemberGroupTableName,
  type MemberGroupDatabase
} from '../../../../db/repos/memberGroup/oceanbase/table';

const backends = createContractBackends({
  mongoCollections: [memberGroupMongoCollection, groupMemberMongoCollection],
  oceanBaseTables: [MemberGroupTableName, GroupMemberTableName],
  // 全量注册表幂等建表由 schema-drift-guard.test.ts 覆盖，单域契约仅建本域所需表避免共享 SeekDB 启动超时。
  oceanBaseDdls: [MEMBER_GROUP_OCEANBASE_DDL, GROUP_MEMBER_OCEANBASE_DDL]
});

describe.each(backends)('MemberGroupRepository contract ($name)', (backend) => {
  let ctx!: ContractBackendContext;
  let repo!: MemberGroupRepository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(MemberGroupRepoToken);
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('supports create, tenant-isolated findDisplayById/findSummaryById/findIdByTeamAndName, unique conflicts, and delete', async () => {
    const teamA = createEntityId();
    const teamB = createEntityId();

    const created = await repo.create({
      data: {
        teamId: teamA.toUpperCase(),
        name: 'Engineering',
        avatar: '/imgs/group-eng.png'
      }
    });
    expect(created).toMatchObject({
      teamId: teamA,
      name: 'Engineering',
      avatar: '/imgs/group-eng.png'
    });
    expect(created.updateTime).toBeInstanceOf(Date);

    // 同团队同名违反唯一索引映射为 DbUniqueConflictError；不同团队同名允许创建
    let duplicateError: unknown;
    try {
      await repo.create({ data: { teamId: teamA, name: 'Engineering' } });
    } catch (error) {
      duplicateError = error;
    }
    expect(duplicateError).toBeInstanceOf(DbUniqueConflictError);
    if (ctx.dialect === 'oceanbase') {
      expect(
        isOceanBaseUniqueConflictOnKey({
          error: duplicateError,
          table: MemberGroupTableName,
          keyNames: ['fg_tmg_team_name']
        })
      ).toBe(true);
    }
    const createdTeamB = await repo.create({
      data: { teamId: teamB, name: 'Engineering' }
    });
    expect(createdTeamB.teamId).toBe(teamB);
    expect(createdTeamB.avatar).toBeUndefined();

    // findDisplayById 强制按 teamId 租户隔离且仅返回展示字段；findSummaryById 支持显式 teamId 及不带 teamId 预鉴权查询
    expect(await repo.findDisplayById({ id: created._id.toUpperCase(), teamId: teamA })).toEqual({
      _id: created._id,
      name: 'Engineering',
      avatar: '/imgs/group-eng.png'
    });
    expect(await repo.findDisplayById({ id: created._id, teamId: teamB })).toBeNull();
    expect(await repo.findDisplayById({ id: 'invalid-id', teamId: teamA })).toBeNull();
    expect(await repo.findDisplayById({ id: created._id, teamId: 'invalid-team' })).toBeNull();

    expect(await repo.findSummaryById({ id: created._id.toUpperCase(), teamId: teamA })).toEqual({
      _id: created._id,
      teamId: teamA,
      name: 'Engineering'
    });
    expect(await repo.findSummaryById({ id: created._id, teamId: teamB })).toBeNull();
    expect(await repo.findSummaryById({ id: created._id })).toEqual({
      _id: created._id,
      teamId: teamA,
      name: 'Engineering'
    });
    expect(await repo.findSummaryById({ id: 'invalid-id', teamId: teamA })).toBeNull();

    // findIdByTeamAndName 严格纯只读，不触发默认组补建
    expect(await repo.findIdByTeamAndName({ teamId: teamA, name: 'Engineering' })).toBe(
      created._id
    );
    expect(await repo.findIdByTeamAndName({ teamId: teamA, name: DefaultGroupName })).toBeNull();
    expect(await repo.findIdByTeamAndName({ teamId: 'invalid', name: 'Engineering' })).toBeNull();

    // deleteById 强制带 teamId 隔离
    expect(await repo.deleteById({ id: created._id, teamId: teamB })).toBe(false);
    expect(await repo.deleteById({ id: created._id, teamId: teamA })).toBe(true);
    expect(await repo.deleteById({ id: created._id, teamId: teamA })).toBe(false);
    expect(await repo.deleteById({ id: 'invalid', teamId: teamA })).toBe(false);

    // deleteByTeam 仅删本团队
    await repo.create({ data: { teamId: teamA, name: 'Design' } });
    await repo.create({ data: { teamId: teamA, name: 'Product' } });
    expect(await repo.deleteByTeam({ teamId: teamA })).toBe(2);
    expect(await repo.deleteByTeam({ teamId: 'invalid' })).toBe(0);
    expect(await repo.listByTeam({ teamId: teamB })).toEqual([createdTeamB]);

    // 尾部空格身份与超长组名/头像（>255 / >1024）保持双库字节级 1:1 等价，且不把带尾空格的 DEFAULT_GROUP 误认作默认组
    const spaceTeamId = createEntityId();
    const qaGroup = await repo.create({ data: { teamId: spaceTeamId, name: 'QA' } });
    const qaTrailingGroup = await repo.create({ data: { teamId: spaceTeamId, name: 'QA ' } });
    expect(qaTrailingGroup._id).not.toBe(qaGroup._id);
    expect(await repo.findIdByTeamAndName({ teamId: spaceTeamId, name: 'QA' })).toBe(qaGroup._id);
    expect(await repo.findIdByTeamAndName({ teamId: spaceTeamId, name: 'QA ' })).toBe(
      qaTrailingGroup._id
    );
    await expect(
      repo.create({ data: { teamId: spaceTeamId, name: 'QA ' } })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    const exactMatchPage = await repo.findDisplayPageByTeam({
      teamId: spaceTeamId,
      searchKey: 'nomatch-localized-search',
      includeExactNames: ['QA'],
      offset: 0,
      limit: 10
    });
    expect(exactMatchPage.list.map((item) => item._id)).toEqual([qaGroup._id]);

    const fakeDefaultTrailing = await repo.create({
      data: { teamId: spaceTeamId, name: `${DefaultGroupName} `, avatar: '/fake-default.png' }
    });
    const realDefault = await repo.ensureDefaultGroup({ teamId: spaceTeamId });
    expect(realDefault._id).not.toBe(fakeDefaultTrailing._id);
    expect(
      await repo.updateDefaultGroupAvatar({ teamId: spaceTeamId, avatar: '/real-default.png' })
    ).toBe(true);
    expect(
      (await repo.findDisplayById({ id: fakeDefaultTrailing._id, teamId: spaceTeamId }))?.avatar
    ).toBe('/fake-default.png');
    expect(
      await repo.updateNonDefaultById({
        id: fakeDefaultTrailing._id,
        teamId: spaceTeamId,
        data: { name: `${DefaultGroupName}  ` }
      })
    ).toEqual({ _id: fakeDefaultTrailing._id, avatar: '/fake-default.png' });

    const longName = 'G'.repeat(300);
    const longAvatar = `https://example.com/${'a'.repeat(1200)}.png`;
    const longGroup = await repo.create({
      data: { teamId: spaceTeamId, name: longName, avatar: longAvatar }
    });
    expect(longGroup.name).toBe(longName);
    expect(longGroup.avatar).toBe(longAvatar);
    expect(await repo.findIdByTeamAndName({ teamId: spaceTeamId, name: longName })).toBe(
      longGroup._id
    );
    await expect(
      repo.create({ data: { teamId: spaceTeamId, name: longName } })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    if (ctx.dialect === 'oceanbase') {
      const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
        datasource: 'main'
      }) as Kysely<MemberGroupDatabase>;
      const noiseRows = Array.from({ length: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE }, (_, idx) => ({
        _id: createEntityId(),
        team_id: createEntityId(),
        name: `NoiseGroup-${idx}`,
        avatar: null,
        update_time: new Date()
      }));
      await obDb.insertInto(MemberGroupTableName).values(noiseRows).execute();
      await sql.raw(`ANALYZE TABLE \`${MemberGroupTableName}\``).execute(obDb);

      const executor = obDb.getExecutor();
      const executeSpy = vi.spyOn(executor, 'executeQuery');
      const captured: CompiledQuery[] = [];
      try {
        expect(await repo.findIdByTeamAndName({ teamId: spaceTeamId, name: 'QA ' })).toBe(
          qaTrailingGroup._id
        );
        for (const call of executeSpy.mock.calls) {
          if (call[0] !== undefined) {
            captured.push(call[0]);
          }
        }
      } finally {
        executeSpy.mockRestore();
      }
      expect(captured).toHaveLength(1);
      const explainRes = await obDb.executeQuery<Record<string, unknown>>(
        CompiledQuery.raw(`EXPLAIN ${captured[0]!.sql}`, [...captured[0]!.parameters])
      );
      const planText = JSON.stringify(explainRes.rows);
      expect(planText).toContain('team_member_groups(fg_tmg_team_name)');
      expect(planText).not.toContain('TABLE FULL SCAN');
    }
  });

  it('idempotently ensures default group under concurrent first-visit without mutating existing avatar or updateTime', async () => {
    const teamId = createEntityId();

    // 1. 并发首次访问：全部调用方收敛回读同一权威默认组记录且库内仅 1 行
    const concurrentResults = await Promise.all(
      Array.from({ length: 10 }, () => repo.ensureDefaultGroup({ teamId: teamId.toUpperCase() }))
    );
    const uniqueIds = new Set(concurrentResults.map((item) => item._id));
    expect(uniqueIds.size).toBe(1);
    const canonical = concurrentResults[0];
    expect(canonical).toEqual({
      _id: canonical._id,
      teamId,
      name: DefaultGroupName
    });
    const fullGroups = await repo.listByTeam({ teamId });
    expect(fullGroups).toHaveLength(1);
    expect(fullGroups[0]?.updateTime).toBeInstanceOf(Date);

    // 2. 更新默认组头像并再次 ensureDefaultGroup：快路径纯读不覆写既有 avatar 或 updateTime
    expect(await repo.updateDefaultGroupAvatar({ teamId, avatar: '/imgs/team-avatar.png' })).toBe(
      true
    );
    expect(await repo.updateDefaultGroupAvatar({ teamId, avatar: '/imgs/team-avatar.png' })).toBe(
      true
    );
    const [afterAvatar] = await repo.listByTeam({ teamId });
    expect(afterAvatar?.avatar).toBe('/imgs/team-avatar.png');

    await new Promise((resolve) => setTimeout(resolve, 20));
    const reRead = await repo.ensureDefaultGroup({ teamId });
    expect(reRead).toEqual(canonical);
    expect(await repo.listByTeam({ teamId })).toEqual([afterAvatar]);

    // 无效 teamId 更新默认组头像返回 false
    expect(await repo.updateDefaultGroupAvatar({ teamId: 'invalid', avatar: '/a.png' })).toBe(
      false
    );
  });

  it('supports partial updateNonDefaultById (including empty string name and empty patch monotonic updateTime) and blocks default group mutation', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const defaultGroup = await repo.ensureDefaultGroup({ teamId });
    const groupA = await repo.create({
      data: { teamId, name: 'Alpha', avatar: '/imgs/alpha-v1.png' }
    });
    await repo.create({
      data: { teamId, name: 'Beta', avatar: '/imgs/beta.png' }
    });
    const findFullGroup = async (id: string) =>
      (await repo.listByTeam({ teamId })).find((item) => item._id === id);

    // 1. 仅更新 avatar 不抹除 name，返回更新前窄快照 { _id, avatar }
    const beforeAvatarUpdate = await repo.updateNonDefaultById({
      id: groupA._id,
      teamId,
      data: { avatar: '/imgs/alpha-v2.png' }
    });
    expect(beforeAvatarUpdate).toEqual({
      _id: groupA._id,
      avatar: '/imgs/alpha-v1.png'
    });
    expect(await findFullGroup(groupA._id)).toMatchObject({
      name: 'Alpha',
      avatar: '/imgs/alpha-v2.png'
    });

    // 2. 仅更新 name（含 '$' 前缀字面量）不抹除 avatar，防聚合管道路径注入
    const beforeLiteralName = await repo.updateNonDefaultById({
      id: groupA._id,
      teamId,
      data: { name: '$alpha-literal' }
    });
    expect(beforeLiteralName).toEqual({
      _id: groupA._id,
      avatar: '/imgs/alpha-v2.png'
    });
    expect(await findFullGroup(groupA._id)).toMatchObject({
      name: '$alpha-literal',
      avatar: '/imgs/alpha-v2.png'
    });

    // 3. 兼容已发布 UpdateGroupBodySchema：更新接口允许保存空字符串名称（新建接口仍拒绝空串）
    expect(CreateMemberGroupWriteSchema.safeParse({ teamId, name: '' }).success).toBe(false);
    expect(UpdateMemberGroupWriteSchema.safeParse({ name: '' }).success).toBe(true);
    const beforeEmptyName = await repo.updateNonDefaultById({
      id: groupA._id,
      teamId,
      data: { name: '' }
    });
    expect(beforeEmptyName).toEqual({
      _id: groupA._id,
      avatar: '/imgs/alpha-v2.png'
    });
    expect(await findFullGroup(groupA._id)).toMatchObject({
      name: '',
      avatar: '/imgs/alpha-v2.png'
    });

    await repo.updateNonDefaultById({
      id: groupA._id,
      teamId,
      data: { name: 'Alpha Renamed' }
    });
    const afterNameUpdate = await findFullGroup(groupA._id);
    expect(afterNameUpdate).toMatchObject({
      name: 'Alpha Renamed',
      avatar: '/imgs/alpha-v2.png'
    });

    // 4. 空局部补丁（仅替换成员场景）也必须执行真实条件写入并单调推进 updateTime（同毫秒也递增 >=1ms）
    const touchBefore = await repo.updateNonDefaultById({
      id: groupA._id,
      teamId,
      data: {}
    });
    expect(touchBefore).toEqual({
      _id: groupA._id,
      avatar: '/imgs/alpha-v2.png'
    });
    const afterFirstTouch = await findFullGroup(groupA._id);
    expect(afterFirstTouch).toMatchObject({
      name: 'Alpha Renamed',
      avatar: '/imgs/alpha-v2.png'
    });
    expect(afterFirstTouch!.updateTime.getTime()).toBeGreaterThan(
      afterNameUpdate!.updateTime.getTime()
    );

    const afterSecondTouchBefore = await repo.updateNonDefaultById({
      id: groupA._id,
      teamId,
      data: {}
    });
    expect(afterSecondTouchBefore).toEqual({
      _id: groupA._id,
      avatar: '/imgs/alpha-v2.png'
    });
    const afterSecondTouch = await findFullGroup(groupA._id);
    expect(afterSecondTouch!.updateTime.getTime()).toBeGreaterThan(
      afterFirstTouch!.updateTime.getTime()
    );

    // 5. 更新重名映射为 DbUniqueConflictError
    await expect(
      repo.updateNonDefaultById({
        id: groupA._id,
        teamId,
        data: { name: 'Beta' }
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    // 6. 默认组、跨团队与非法 ID 均拒绝更新并返回 null
    expect(
      await repo.updateNonDefaultById({
        id: defaultGroup._id,
        teamId,
        data: { name: 'Hacked' }
      })
    ).toBeNull();
    expect(
      await repo.updateNonDefaultById({
        id: groupA._id,
        teamId: otherTeamId,
        data: { name: 'CrossTeam' }
      })
    ).toBeNull();
    expect(
      await repo.updateNonDefaultById({
        id: 'invalid',
        teamId,
        data: { name: 'Invalid' }
      })
    ).toBeNull();
  });

  it('supports chunked findTeamMemberGroupIds/listDisplaysByIds (>500 IDs), listByTeam search/limit, and findDisplayPageByTeam pagination', async () => {
    const teamA = createEntityId();
    const teamB = createEntityId();

    // 构造跨分片样本（DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1 = 501）验证分片回表与存在性校验
    const chunkCount = DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1;
    const createdIds: string[] = [];
    for (let start = 0; start < chunkCount; start += 50) {
      const end = Math.min(start + 50, chunkCount);
      await Promise.all(
        Array.from({ length: end - start }, (_, offset) => {
          const i = start + offset;
          const id = createEntityId();
          createdIds.push(id);
          return ctx.insertRawRow(
            ctx.dialect === 'mongo'
              ? {
                  table: MemberGroupCollectionName,
                  row: {
                    _id: new Types.ObjectId(id),
                    teamId: new Types.ObjectId(teamA),
                    name: `Group-${String(i).padStart(4, '0')}`,
                    updateTime: new Date(Date.UTC(2026, 0, 1, 0, 0, i))
                  }
                }
              : {
                  table: MemberGroupTableName,
                  row: {
                    _id: id,
                    team_id: teamA,
                    name: `Group-${String(i).padStart(4, '0')}`,
                    avatar: null,
                    update_time: new Date(Date.UTC(2026, 0, 1, 0, 0, i))
                  }
                }
          );
        })
      );
    }
    const foreignGroup = await repo.create({ data: { teamId: teamB, name: 'Foreign' } });

    const existingIdSet = await repo.findTeamMemberGroupIds({
      teamId: teamA,
      groupIds: [...createdIds, foreignGroup._id, 'not-an-id']
    });
    expect(existingIdSet.size).toBe(chunkCount);
    expect(existingIdSet.has(foreignGroup._id)).toBe(false);

    const listedDisplays = await repo.listDisplaysByIds({
      teamId: teamA,
      groupIds: [...createdIds, foreignGroup._id, 'not-an-id'],
      useReadReplica: true
    });
    expect(listedDisplays).toHaveLength(chunkCount);
    expect(new Set(listedDisplays.map((item) => item._id)).has(foreignGroup._id)).toBe(false);

    // listByTeam：按 updateTime 倒序 + _id 倒序，支持正则特殊字符转义与 limit 截断
    const specialGroup = await repo.create({ data: { teamId: teamA, name: 'Team.[A+B]' } });
    const regexMatched = await repo.listByTeam({
      teamId: teamA,
      searchKey: '.[a+b]',
      limit: 10
    });
    expect(regexMatched.map((item) => item._id)).toEqual([specialGroup._id]);

    // listByTeam / findDisplayPageByTeam：LIKE 元字符 `!` / `%` / `_` / `\` 精确字面量转义与 NO_BACKSLASH_ESCAPES 会话兼容
    const likeTeamId = createEntityId();
    const likeExactGroup = await repo.create({
      data: { teamId: likeTeamId, name: 'Ops!_%\\Team' }
    });
    await repo.create({ data: { teamId: likeTeamId, name: 'Ops!X123\\Team' } });
    await repo.create({ data: { teamId: likeTeamId, name: 'Ops_%\\Team' } });

    expect(
      (await repo.listByTeam({ teamId: likeTeamId, searchKey: 'ops!_%\\team' })).map(
        (item) => item._id
      )
    ).toEqual([likeExactGroup._id]);
    const likeDisplayPage = await repo.findDisplayPageByTeam({
      teamId: likeTeamId,
      searchKey: 'ops!_%\\team',
      offset: 0,
      limit: 10,
      useReadReplica: false
    });
    expect(likeDisplayPage.total).toBe(1);
    expect(likeDisplayPage.list.map((item) => item._id)).toEqual([likeExactGroup._id]);

    if (ctx.dialect === 'oceanbase') {
      // Case A1 跨模式回归：默认模式先写入含 `!`/`%`/`_`/`\` 的组名，
      // 再于同一已借出连接开启 NO_BACKSLASH_ESCAPES（不重新初始化），断言关键词、精确名称与分页并集与 Mongo 1:1 一致。
      const noBackslashTeamId = createEntityId();
      const nbExactGroup = await repo.create({
        data: { teamId: noBackslashTeamId, name: 'Ops!_%\\Team' }
      });
      await repo.create({ data: { teamId: noBackslashTeamId, name: 'Ops!X123\\Team' } });
      await repo.create({ data: { teamId: noBackslashTeamId, name: 'Ops_%\\Team' } });
      const nbExactOnlyGroup = await repo.create({
        data: { teamId: noBackslashTeamId, name: 'Exact\\Only' }
      });

      const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
        datasource: 'main'
      }) as Kysely<MemberGroupDatabase>;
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
        const isolatedRepo = new OceanBaseMemberGroupRepository(isolatedRuntime);
        try {
          await sql`SET SESSION sql_mode = ${noBackslashMode}`.execute(conn);
          expect(
            (
              await isolatedRepo.listByTeam({
                teamId: noBackslashTeamId,
                searchKey: 'ops!_%\\team'
              })
            ).map((item) => item._id)
          ).toEqual([nbExactGroup._id]);
          expect(
            await isolatedRepo.findIdByTeamAndName({
              teamId: noBackslashTeamId,
              name: 'Ops!_%\\Team'
            })
          ).toBe(nbExactGroup._id);
          const isolatedPage = await isolatedRepo.findDisplayPageByTeam({
            teamId: noBackslashTeamId,
            searchKey: 'ops!_%\\team',
            offset: 0,
            limit: 10,
            useReadReplica: false
          });
          expect(isolatedPage.total).toBe(1);
          expect(isolatedPage.list.map((item) => item._id)).toEqual([nbExactGroup._id]);

          const combinedBsPage = await isolatedRepo.findDisplayPageByTeam({
            teamId: noBackslashTeamId,
            searchKey: 'ops!_%\\team',
            includeExactNames: ['Exact\\Only'],
            offset: 0,
            limit: 10,
            useReadReplica: false
          });
          expect(combinedBsPage.total).toBe(2);
          expect(combinedBsPage.list.map((item) => item._id).sort()).toEqual(
            [nbExactGroup._id, nbExactOnlyGroup._id].sort()
          );

          // 同一初始含 NO_BACKSLASH_ESCAPES 的连接执行 DAL 会话初始化 SQL 后：
          // 其余 sql_mode 原样保留，且含反斜杠组名无损入库/回读，原值与回读值均精确命中 findIdByTeamAndName。
          await sql`SET SESSION sql_mode = ${noBackslashMode}`.execute(conn);
          await sql
            .raw(buildOceanBaseSessionInitSql({ queryTimeoutMs: 30_000, trxTimeoutMs: 60_000 }))
            .execute(conn);
          const afterInitModeRow = await sql<{
            mode: string;
          }>`SELECT @@SESSION.sql_mode AS mode`.execute(conn);
          const expectedModes = originalMode
            .split(',')
            .map((token) => token.trim().toUpperCase())
            .filter((token) => token.length > 0 && token !== 'NO_BACKSLASH_ESCAPES');
          const afterInitModes = (afterInitModeRow.rows[0]?.mode ?? '')
            .split(',')
            .map((token) => token.trim().toUpperCase())
            .filter((token) => token.length > 0);
          expect(afterInitModes).not.toContain('NO_BACKSLASH_ESCAPES');
          expect(afterInitModes).toEqual(expectedModes);

          const rtTeamId = createEntityId();
          const targetName = 'Bs!_%\\Name';
          const rtGroup = await isolatedRepo.create({
            data: { teamId: rtTeamId, name: targetName }
          });
          const readbackGroup = await isolatedRepo.findSummaryById({
            id: rtGroup._id,
            teamId: rtTeamId
          });
          expect(readbackGroup?.name).toBe(targetName);
          const hexRow = await sql<{ h: string }>`
            SELECT HEX(\`name\`) AS h FROM \`team_member_groups\` WHERE \`_id\` = ${rtGroup._id}
          `.execute(conn);
          expect(hexRow.rows[0]?.h.toLowerCase()).toBe(
            Buffer.from(targetName, 'utf8').toString('hex')
          );
          expect(
            await isolatedRepo.findIdByTeamAndName({ teamId: rtTeamId, name: targetName })
          ).toBe(rtGroup._id);
          expect(
            await isolatedRepo.findIdByTeamAndName({
              teamId: rtTeamId,
              name: readbackGroup!.name
            })
          ).toBe(rtGroup._id);
        } finally {
          await sql`SET SESSION sql_mode = ${originalMode}`.execute(conn);
          await isolatedRuntime.close();
        }
      });
    }

    const limited = await repo.listByTeam({ teamId: teamA, limit: 5 });
    expect(limited).toHaveLength(5);
    expect(limited[0]._id).toBe(specialGroup._id);

    // findDisplayPageByTeam：支持默认组本地化精确名称附加匹配、稳定 _id 升序与 PaginationPageSizeLimit 钳制
    const defaultGroup = await repo.ensureDefaultGroup({ teamId: teamA });
    const localizedDefault = await repo.findDisplayPageByTeam({
      teamId: teamA,
      searchKey: 'DEFAULT GROUP',
      includeExactNames: [DefaultGroupName],
      offset: 0,
      limit: 10,
      useReadReplica: false
    });
    expect(localizedDefault.total).toBe(1);
    expect(localizedDefault.list.map((item) => item._id)).toEqual([defaultGroup._id]);

    const cappedPage = await repo.findDisplayPageByTeam({
      teamId: teamA,
      offset: 0,
      limit: PaginationPageSizeLimit + 100,
      useReadReplica: false
    });
    expect(cappedPage.total).toBe(chunkCount + 2);
    expect(cappedPage.list).toHaveLength(PaginationPageSizeLimit);

    // 第二页与第一页按 _id 升序无重叠
    const secondPage = await repo.findDisplayPageByTeam({
      teamId: teamA,
      offset: PaginationPageSizeLimit,
      limit: 50,
      useReadReplica: false
    });
    expect(secondPage.list).toHaveLength(chunkCount + 2 - PaginationPageSizeLimit);
    const combinedIds = new Set([
      ...cappedPage.list.map((item) => item._id),
      ...secondPage.list.map((item) => item._id)
    ]);
    expect(combinedIds.size).toBe(chunkCount + 2);
  }, 60_000);

  it('normalizes legacy nullish avatar/updateTime, isolates display/summary/id reads from corrupted rows, preserves strict single-row reads, and narrows write-after-update parsing', async () => {
    const teamId = createEntityId();

    if (ctx.dialect === 'mongo') {
      const legacyId = createEntityId();
      const corruptedDefaultId = createEntityId();
      const corruptedNormalId = createEntityId();
      const corruptedAvatarId = createEntityId();

      await ctx.insertRawRow({
        table: MemberGroupCollectionName,
        row: {
          _id: new Types.ObjectId(legacyId),
          teamId: new Types.ObjectId(teamId),
          name: 'Legacy Group',
          avatar: null,
          updateTime: null
        }
      });
      await ctx.insertRawRow({
        table: MemberGroupCollectionName,
        row: {
          _id: new Types.ObjectId(corruptedDefaultId),
          teamId: new Types.ObjectId(teamId),
          name: DefaultGroupName,
          avatar: '/imgs/default.png',
          updateTime: 'not-a-date'
        }
      });
      await ctx.insertRawRow({
        table: MemberGroupCollectionName,
        row: {
          _id: new Types.ObjectId(corruptedNormalId),
          teamId: new Types.ObjectId(teamId),
          name: 'Corrupted UpdateTime Group',
          avatar: '/imgs/old.png',
          updateTime: 'not-a-date'
        }
      });
      await ctx.insertRawRow({
        table: MemberGroupCollectionName,
        row: {
          _id: new Types.ObjectId(corruptedAvatarId),
          teamId: new Types.ObjectId(teamId),
          name: 'Corrupted Avatar Group',
          avatar: 12345,
          updateTime: new Date('2026-01-01T00:00:00.000Z')
        }
      });

      const listedFull = await repo.listByTeam({ teamId });
      expect(listedFull).toEqual([
        {
          _id: legacyId,
          teamId,
          name: 'Legacy Group',
          avatar: undefined,
          updateTime: new Date(0)
        }
      ]);

      expect(await repo.findDisplayById({ id: legacyId, teamId })).toEqual({
        _id: legacyId,
        name: 'Legacy Group',
        avatar: undefined
      });
      expect(await repo.findDisplayById({ id: corruptedDefaultId, teamId })).toEqual({
        _id: corruptedDefaultId,
        name: DefaultGroupName,
        avatar: '/imgs/default.png'
      });
      expect(await repo.findDisplayById({ id: corruptedNormalId, teamId })).toEqual({
        _id: corruptedNormalId,
        name: 'Corrupted UpdateTime Group',
        avatar: '/imgs/old.png'
      });
      await expect(repo.findDisplayById({ id: corruptedAvatarId, teamId })).rejects.toBeInstanceOf(
        DbRecordCorruptedError
      );

      const displayByIds = await repo.listDisplaysByIds({
        teamId,
        groupIds: [legacyId, corruptedDefaultId, corruptedNormalId]
      });
      expect(displayByIds.map((item) => item._id).sort()).toEqual(
        [legacyId, corruptedDefaultId, corruptedNormalId].sort()
      );
      expect(displayByIds.find((item) => item._id === corruptedNormalId)).toEqual({
        _id: corruptedNormalId,
        name: 'Corrupted UpdateTime Group',
        avatar: '/imgs/old.png'
      });

      const displayPage = await repo.findDisplayPageByTeam({
        teamId,
        searchKey: 'Corrupted UpdateTime',
        offset: 0,
        limit: 10,
        useReadReplica: false
      });
      expect(displayPage).toEqual({
        total: 1,
        list: [
          {
            _id: corruptedNormalId,
            name: 'Corrupted UpdateTime Group',
            avatar: '/imgs/old.png'
          }
        ]
      });

      expect(await repo.ensureDefaultGroup({ teamId })).toEqual({
        _id: corruptedDefaultId,
        teamId,
        name: DefaultGroupName
      });
      expect(await repo.findIdByTeamAndName({ teamId, name: DefaultGroupName })).toBe(
        corruptedDefaultId
      );
      expect(await repo.findIdByTeamAndName({ teamId, name: 'Corrupted UpdateTime Group' })).toBe(
        corruptedNormalId
      );
      expect(await repo.findSummaryById({ id: corruptedDefaultId, teamId })).toEqual({
        _id: corruptedDefaultId,
        teamId,
        name: DefaultGroupName
      });
      expect(await repo.findSummaryById({ id: corruptedNormalId, teamId })).toEqual({
        _id: corruptedNormalId,
        teamId,
        name: 'Corrupted UpdateTime Group'
      });
      expect(await repo.findSummaryById({ id: corruptedAvatarId, teamId })).toEqual({
        _id: corruptedAvatarId,
        teamId,
        name: 'Corrupted Avatar Group'
      });
      expect((await repo.listIdsByTeam({ teamId })).sort()).toEqual(
        [legacyId, corruptedDefaultId, corruptedNormalId, corruptedAvatarId].sort()
      );
      expect((await repo.listSummariesByTeam({ teamId })).map((item) => item._id).sort()).toEqual(
        [legacyId, corruptedDefaultId, corruptedNormalId, corruptedAvatarId].sort()
      );
      expect(
        (
          await repo.listSummariesByIds({
            teamId,
            groupIds: [legacyId, corruptedDefaultId, corruptedNormalId, corruptedAvatarId]
          })
        )
          .map((item) => item._id)
          .sort()
      ).toEqual([legacyId, corruptedDefaultId, corruptedNormalId, corruptedAvatarId].sort());
      const foundIdSet = await repo.findTeamMemberGroupIds({
        teamId,
        groupIds: [corruptedDefaultId, corruptedNormalId, corruptedAvatarId]
      });
      expect([...foundIdSet].sort()).toEqual(
        [corruptedDefaultId, corruptedNormalId, corruptedAvatarId].sort()
      );

      const narrowBefore = await repo.updateNonDefaultById({
        id: corruptedNormalId,
        teamId,
        data: { avatar: '/imgs/new.png' }
      });
      expect(narrowBefore).toEqual({
        _id: corruptedNormalId,
        avatar: '/imgs/old.png'
      });
      const healed = (await repo.listByTeam({ teamId })).find(
        (item) => item._id === corruptedNormalId
      );
      expect(healed?.avatar).toBe('/imgs/new.png');
      expect(healed?.updateTime).toBeInstanceOf(Date);
    } else {
      const validNullAvatarId = createEntityId();
      const corruptedTeamIdRowId = createEntityId();

      await ctx.insertRawRow({
        table: MemberGroupTableName,
        row: {
          _id: validNullAvatarId,
          team_id: teamId,
          name: 'Nullable Avatar Group',
          avatar: null,
          update_time: new Date('2026-01-01T00:00:00.000Z')
        }
      });
      await ctx.insertRawRow({
        table: MemberGroupTableName,
        row: {
          _id: corruptedTeamIdRowId,
          team_id: 'not-an-object-id',
          name: 'Corrupted TeamId Group',
          avatar: null,
          update_time: new Date('2026-01-01T00:00:00.000Z')
        }
      });

      expect(await repo.findDisplayById({ id: validNullAvatarId, teamId })).toEqual({
        _id: validNullAvatarId,
        name: 'Nullable Avatar Group',
        avatar: undefined
      });
      await expect(repo.findSummaryById({ id: corruptedTeamIdRowId })).rejects.toBeInstanceOf(
        DbRecordCorruptedError
      );
      expect(await repo.listIdsByTeam({ teamId })).toEqual([validNullAvatarId]);
    }
  });

  it('commits and rolls back inside runInTransaction and runs findDisplayPageByTeam serially inside active tx', async () => {
    const teamId = createEntityId();

    await expect(
      runInTransaction(
        async (tx) => {
          await repo.ensureDefaultGroup({ teamId, tx });
          await repo.create({ data: { teamId, name: 'Temp Group' }, tx });
          const pageInTx = await repo.findDisplayPageByTeam({ teamId, offset: 0, limit: 10, tx });
          expect(pageInTx.total).toBe(2);
          throw new Error('rollback me');
        },
        { repos: [MemberGroupRepoToken] }
      )
    ).rejects.toThrow('rollback me');

    expect(await repo.listByTeam({ teamId })).toEqual([]);
  });

  it('converges concurrent ensureDefaultGroup inside transactions and serializes concurrent empty-group member replacement', async () => {
    const teamId = createEntityId();

    // 双并发事务首次创建默认组（防 OceanBase 事务中毒 / Mongo 251）
    const txResults = await Promise.all([
      runInTransaction((tx) => repo.ensureDefaultGroup({ teamId, tx }), {
        repos: [MemberGroupRepoToken]
      }),
      runInTransaction((tx) => repo.ensureDefaultGroup({ teamId, tx }), {
        repos: [MemberGroupRepoToken]
      })
    ]);
    expect(new Set(txResults.map((item) => item._id)).size).toBe(1);
    expect(await repo.listIdsByTeam({ teamId })).toHaveLength(1);

    // 快照滞后竞态：事务内先读为空 -> 事务外抢先写入 -> 事务内 ensureDefaultGroup 收敛同一默认组
    const raceTeamId = createEntityId();
    let seenEmptySnapshot = false;
    const converged = await runInTransaction(
      async (tx) => {
        if (!seenEmptySnapshot) {
          seenEmptySnapshot = true;
          expect(
            await repo.findIdByTeamAndName({ teamId: raceTeamId, name: DefaultGroupName, tx })
          ).toBeNull();
          await repo.create({
            data: { teamId: raceTeamId, name: DefaultGroupName, avatar: '/winner.png' }
          });
        }
        return repo.ensureDefaultGroup({ teamId: raceTeamId, tx });
      },
      { repos: [MemberGroupRepoToken] }
    );
    expect((await repo.findDisplayById({ id: converged._id, teamId: raceTeamId }))?.avatar).toBe(
      '/winner.png'
    );

    // 空成员组并发替换串行化（仅传 data: {} 的 updateNonDefaultById 阻塞/串行化并发事务）
    const groupMemberRepo = injectRepo(GroupMemberRepoToken);
    const emptyGroup = await repo.create({ data: { teamId, name: 'DualConcurrentEmptyGroup' } });
    const memberA = createEntityId();
    const memberB = createEntityId();

    await Promise.all([
      runInTransaction(
        async (tx) => {
          await repo.updateNonDefaultById({ id: emptyGroup._id, teamId, data: {}, tx });
          await groupMemberRepo.replaceByGroup({
            groupId: emptyGroup._id,
            members: [{ tmbId: memberA, role: GroupMemberRole.owner }],
            tx
          });
        },
        { repos: [MemberGroupRepoToken, GroupMemberRepoToken] }
      ),
      runInTransaction(
        async (tx) => {
          await repo.updateNonDefaultById({ id: emptyGroup._id, teamId, data: {}, tx });
          await groupMemberRepo.replaceByGroup({
            groupId: emptyGroup._id,
            members: [{ tmbId: memberB, role: GroupMemberRole.owner }],
            tx
          });
        },
        { repos: [MemberGroupRepoToken, GroupMemberRepoToken] }
      )
    ]);

    const finalMembers = await groupMemberRepo.listByGroupIds({ groupIds: [emptyGroup._id] });
    expect(finalMembers).toHaveLength(1);
    expect([memberA, memberB]).toContain(finalMembers[0]?.tmbId);
  });

  it('rejects foreign dialect and wrong-datasource DbSession even on early-return inputs', async () => {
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
        await expect(
          repo.findDisplayById({ id: 'invalid', teamId: 'invalid', tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.findSummaryById({ id: 'invalid', teamId: 'invalid', tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.findIdByTeamAndName({ teamId: 'invalid', name: 'x', tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repo.listIdsByTeam({ teamId: 'invalid', tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repo.listSummariesByIds({ teamId: 'invalid', groupIds: [], tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.listSummariesByTeam({ teamId: 'invalid', tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.listDisplaysByIds({ teamId: 'invalid', groupIds: [], tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.findDisplayPageByTeam({ teamId: 'invalid', tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.findTeamMemberGroupIds({ teamId: 'invalid', groupIds: [], tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.updateNonDefaultById({ id: 'invalid', teamId: 'invalid', data: {}, tx: invalidTx })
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

  it('round-trips ~80 KiB UTF-8 values for name and avatar across both engines', async () => {
    const teamId = createEntityId();
    const longName = `组-${'名'.repeat(28_000)}`;
    const longAvatar = `https://example.com/${'a'.repeat(80 * 1024)}`;
    expect(Buffer.byteLength(longName, 'utf8')).toBeGreaterThan(80 * 1024);
    expect(Buffer.byteLength(longAvatar, 'utf8')).toBeGreaterThan(80 * 1024);

    const created = await repo.create({
      data: {
        teamId,
        name: longName,
        avatar: longAvatar
      }
    });
    const display = await repo.findDisplayById({ id: created._id, teamId });
    expect(display).toEqual({
      _id: created._id,
      name: longName,
      avatar: longAvatar
    });
    expect(await repo.findIdByTeamAndName({ teamId, name: longName })).toBe(created._id);
    await expect(
      repo.create({
        data: { teamId, name: longName }
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);
  });

  it('batches findDisplayPageByTeam includeExactNames under 2,000 SQL params with deduplicated pagination and tenant isolation', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const exactNames = Array.from({ length: 2_501 }, (_, idx) => `ExactName-${idx}`);
    const headName = exactNames[0]!;
    const midExactOnlyName = exactNames[900]!;
    const tailName = exactNames[2_500]!;
    const trailingSpaceName = 'ExactTail ';
    const backslashName = 'Exact\\Slash';
    const quoteName = 'Exact"Quote';
    const emojiName = 'Exact😀Emoji';

    // 构造同时命中关键词与精确名称的重叠记录、仅精确命中记录（跨首/中/尾批、尾空格/反斜杠/双引号/非 BMP）及跨租户同名干扰项。
    const kw1 = await repo.create({ data: { teamId, name: 'Needle Alpha' } });
    const exactHead = await repo.create({ data: { teamId, name: headName } });
    const overlap = await repo.create({ data: { teamId, name: `Needle ${midExactOnlyName}` } });
    const exactMid = await repo.create({ data: { teamId, name: midExactOnlyName } });
    const kw2 = await repo.create({ data: { teamId, name: 'Needle Beta' } });
    const exactTail = await repo.create({ data: { teamId, name: tailName } });
    const exactTrailing = await repo.create({ data: { teamId, name: trailingSpaceName } });
    await repo.create({ data: { teamId, name: 'ExactTail' } });
    const exactBackslash = await repo.create({ data: { teamId, name: backslashName } });
    const exactQuote = await repo.create({ data: { teamId, name: quoteName } });
    const exactEmoji = await repo.create({ data: { teamId, name: emojiName } });
    await repo.create({ data: { teamId: otherTeamId, name: headName } });
    await repo.create({ data: { teamId: otherTeamId, name: tailName } });
    await repo.create({ data: { teamId: otherTeamId, name: 'Needle Foreign' } });
    await repo.create({ data: { teamId: otherTeamId, name: backslashName } });

    const expectedIds = [
      kw1._id,
      exactHead._id,
      overlap._id,
      exactMid._id,
      kw2._id,
      exactTail._id,
      exactTrailing._id,
      exactBackslash._id,
      exactQuote._id,
      exactEmoji._id
    ].sort();
    const specialExactNames = [trailingSpaceName, backslashName, quoteName, emojiName];
    const queryExactNames = [...exactNames, overlap.name, ...specialExactNames];
    const budgetExactNames = [...exactNames.slice(0, 396), ...specialExactNames];
    expect(budgetExactNames).toHaveLength(400);
    const overBudgetMinNames = [...exactNames.slice(0, 397), ...specialExactNames];
    expect(overBudgetMinNames).toHaveLength(401);

    const runChecks = async () => {
      const collectedIds: string[] = [];
      for (let offset = 0; offset < expectedIds.length; offset += 2) {
        const page = await repo.findDisplayPageByTeam({
          teamId,
          searchKey: 'needle',
          includeExactNames: queryExactNames,
          offset,
          limit: 2,
          useReadReplica: false
        });
        expect(page.total).toBe(expectedIds.length);
        collectedIds.push(...page.list.map((item) => item._id));
      }
      const beyond = await repo.findDisplayPageByTeam({
        teamId,
        searchKey: 'needle',
        includeExactNames: queryExactNames,
        offset: 20,
        limit: 2,
        useReadReplica: false
      });
      expect(beyond).toEqual({ total: expectedIds.length, list: [] });
      expect(collectedIds).toEqual(expectedIds);

      // 400（预算内 IN 路径）与 401（超预算 JSON_TABLE 路径）均精确区分尾空格、反斜杠、引号与非 BMP 字符。
      const expectedSpecialIds = [
        kw1._id,
        exactHead._id,
        overlap._id,
        kw2._id,
        exactTrailing._id,
        exactBackslash._id,
        exactQuote._id,
        exactEmoji._id
      ].sort();
      const budgetPage = await repo.findDisplayPageByTeam({
        teamId,
        searchKey: 'needle',
        includeExactNames: budgetExactNames,
        offset: 0,
        limit: 20,
        useReadReplica: false
      });
      expect(budgetPage.total).toBe(expectedSpecialIds.length);
      expect(budgetPage.list.map((item) => item._id)).toEqual(expectedSpecialIds);

      const overBudgetMinPage = await repo.findDisplayPageByTeam({
        teamId,
        searchKey: 'needle',
        includeExactNames: overBudgetMinNames,
        offset: 0,
        limit: 20,
        useReadReplica: false
      });
      expect(overBudgetMinPage.total).toBe(expectedSpecialIds.length);
      expect(overBudgetMinPage.list.map((item) => item._id)).toEqual(expectedSpecialIds);
    };

    if (ctx.dialect === 'oceanbase') {
      const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
        datasource: 'main'
      }) as Kysely<MemberGroupDatabase>;
      const noiseRows = Array.from({ length: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE }, (_, idx) => ({
        _id: createEntityId(),
        team_id: createEntityId(),
        name: `PageNoiseGroup-${idx}`,
        avatar: null,
        update_time: new Date()
      }));
      await obDb.insertInto(MemberGroupTableName).values(noiseRows).execute();
      await sql.raw(`ANALYZE TABLE \`${MemberGroupTableName}\``).execute(obDb);

      const executor = obDb.getExecutor();
      const executeSpy = vi.spyOn(executor, 'executeQuery');
      try {
        await runChecks();
        const allCalls = executeSpy.mock.calls.map((call) => call[0]).filter(Boolean);
        expect(allCalls.length).toBeGreaterThan(0);
        for (const compiled of allCalls) {
          expect(compiled.parameters.length).toBeLessThanOrEqual(2_000);
        }

        // 预算内（400）最多 804 个参数；超预算（401 / 2,501 JSON_TABLE）最多 5 个参数。
        executeSpy.mockClear();
        await repo.findDisplayPageByTeam({
          teamId,
          searchKey: 'needle',
          includeExactNames: budgetExactNames,
          offset: 0,
          limit: 20,
          useReadReplica: false
        });
        const budgetCalls = executeSpy.mock.calls.map((call) => call[0]).filter(Boolean);
        expect(budgetCalls).toHaveLength(2);
        for (const compiled of budgetCalls) {
          expect(compiled.parameters.length).toBeLessThanOrEqual(804);
        }

        executeSpy.mockClear();
        await repo.findDisplayPageByTeam({
          teamId,
          searchKey: 'needle',
          includeExactNames: queryExactNames,
          offset: 0,
          limit: 20,
          useReadReplica: false
        });
        const overBudgetCalls = executeSpy.mock.calls.map((call) => call[0]).filter(Boolean);
        expect(overBudgetCalls).toHaveLength(2);
        for (const compiled of overBudgetCalls) {
          expect(compiled.parameters.length).toBeLessThanOrEqual(5);
        }

        // 校验无精确名、预算内（400）与超预算（2,506）三组 COUNT(*) 与分页 SELECT 均命中 fg_tmg_team_name 索引。
        executeSpy.mockClear();
        await repo.findDisplayPageByTeam({
          teamId,
          searchKey: 'needle',
          offset: 0,
          limit: 20,
          useReadReplica: false
        });
        const noExactCalls = executeSpy.mock.calls.map((call) => call[0]).filter(Boolean);
        executeSpy.mockRestore();

        for (const [label, calls] of [
          ['noExact', noExactCalls],
          ['budget400', budgetCalls],
          ['overBudget2506', overBudgetCalls]
        ] as const) {
          const countQuery = calls.find((item) => item.sql.toLowerCase().includes('count(*)'));
          const selectQuery = calls.find((item) =>
            item.sql.toLowerCase().includes('select `_id`, `name`, `avatar`')
          );
          expect(countQuery, `missing COUNT(*) SQL for ${label}`).toBeDefined();
          expect(selectQuery, `missing SELECT SQL for ${label}`).toBeDefined();
          for (const [kind, query] of [
            ['COUNT', countQuery!],
            ['SELECT', selectQuery!]
          ] as const) {
            const explainRes = await obDb.executeQuery<Record<string, unknown>>(
              CompiledQuery.raw(`EXPLAIN ${query.sql}`, [...query.parameters])
            );
            const planText = JSON.stringify(explainRes.rows);
            expect(
              planText,
              `expected fg_tmg_team_name index for ${label}/${kind}: ${planText}`
            ).toContain('team_member_groups(fg_tmg_team_name)');
            expect(
              planText,
              `unexpected TABLE FULL SCAN for ${label}/${kind}: ${planText}`
            ).not.toContain('TABLE FULL SCAN');
          }
        }
      } finally {
        executeSpy.mockRestore();
      }

      // NO_BACKSLASH_ESCAPES + utf8mb4_general_ci 会话下验证超预算（401）JSON_TABLE 精确匹配无损命中且不触发 ERROR 1267。
      const lowerCaseMismatch = await repo.create({ data: { teamId, name: 'exacttail ' } });
      try {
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
          const isolatedRepo = new OceanBaseMemberGroupRepository(isolatedRuntime);
          try {
            await sql`SET SESSION sql_mode = ${noBackslashMode}`.execute(conn);
            await sql`SET SESSION collation_connection = 'utf8mb4_general_ci'`.execute(conn);
            const page = await isolatedRepo.findDisplayPageByTeam({
              teamId,
              searchKey: 'nomatch-nb-json-table',
              includeExactNames: overBudgetMinNames,
              offset: 0,
              limit: 20,
              useReadReplica: false
            });
            expect(page.total).toBe(5);
            expect(page.list.map((item) => item._id)).toEqual(
              [
                exactHead._id,
                exactTrailing._id,
                exactBackslash._id,
                exactQuote._id,
                exactEmoji._id
              ].sort()
            );
          } finally {
            await sql`SET SESSION sql_mode = ${originalMode}`.execute(conn);
            await sql`SET SESSION collation_connection = ${originalCollation}`.execute(conn);
            await isolatedRuntime.close();
          }
        });
      } finally {
        await repo.deleteById({ id: lowerCaseMismatch._id, teamId });
      }
    } else {
      await runChecks();
    }
  }, 60_000);

  it('matches Unicode names identically across MongoDB and OceanBase in listByTeam and findDisplayPageByTeam', async () => {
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
    for (const name of names) {
      const created = await repo.create({ data: { teamId, name } });
      idByName.set(name, created._id);
    }

    const assertMatches = async (targetRepo: MemberGroupRepository) => {
      for (const name of names) {
        const expectedId = idByName.get(name)!;
        const listed = await targetRepo.listByTeam({ teamId, searchKey: name, limit: 1 });
        expect(
          listed.map((item) => item._id),
          `listByTeam exact Unicode search "${name}"`
        ).toEqual([expectedId]);

        const page = await targetRepo.findDisplayPageByTeam({
          teamId,
          searchKey: name,
          offset: 0,
          limit: 1,
          useReadReplica: false
        });
        expect(page.total, `findDisplayPageByTeam total for "${name}"`).toBe(1);
        expect(
          page.list.map((item) => item._id),
          `findDisplayPageByTeam list for "${name}"`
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
        // Unicode 14.0.0 边界：单字符查询互不折叠，仅命中各自记录（total=1）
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
          `listByTeam alias "${searchKey}" -> "${expectedNames.join(',')}"`
        ).toEqual(expectedIds);
        const aliasPage = await targetRepo.findDisplayPageByTeam({
          teamId,
          searchKey,
          offset: 0,
          limit: 1,
          useReadReplica: false
        });
        expect(aliasPage.total, `findDisplayPageByTeam total alias "${searchKey}"`).toBe(
          expectedIds.length
        );
        expect(
          aliasPage.list.map((i) => i._id),
          `findDisplayPageByTeam page1 alias "${searchKey}"`
        ).toEqual([expectedIds[0]]);
      }

      // 精确名 OR 分页：搜 '研发A组' 仅命中自身，叠加 includeExactNames: ['研发Ａ组'] 后 total=2 且小页稳定不重不漏
      const halfId = idByName.get('研发A组')!;
      const fullId = idByName.get('研发Ａ组')!;
      const orderedPair = [halfId, fullId].sort();
      const orPage1 = await targetRepo.findDisplayPageByTeam({
        teamId,
        searchKey: '研发A组',
        includeExactNames: ['研发Ａ组'],
        offset: 0,
        limit: 1,
        useReadReplica: false
      });
      const orPage2 = await targetRepo.findDisplayPageByTeam({
        teamId,
        searchKey: '研发A组',
        includeExactNames: ['研发Ａ组'],
        offset: 1,
        limit: 1,
        useReadReplica: false
      });
      expect(orPage1.total).toBe(2);
      expect(orPage2.total).toBe(2);
      expect([orPage1.list[0]?._id, orPage2.list[0]?._id]).toEqual(orderedPair);

      // 土耳其语带点大写 'İ' 与 ASCII 'i' 或组合序列 'i\u0307'（完整与部分前缀）以及无重音 'cafe' 在两库均不匹配
      for (const missKey of ['istanbul', 'istan', 'i\u0307stanbul', 'i\u0307sta', 'cafe']) {
        expect(
          await targetRepo.listByTeam({ teamId, searchKey: missKey }),
          `listByTeam miss for "${missKey}"`
        ).toEqual([]);
        const missPage = await targetRepo.findDisplayPageByTeam({
          teamId,
          searchKey: missKey,
          offset: 0,
          limit: 10,
          useReadReplica: false
        });
        expect(missPage.total, `findDisplayPageByTeam total miss for "${missKey}"`).toBe(0);
        expect(missPage.list, `findDisplayPageByTeam list miss for "${missKey}"`).toEqual([]);
      }

      // 真实 NUL 字节在 MongoDB PCRE2 与 OceanBase REGEXP_LIKE 均拒绝（与字面量 '\\0' 区分）
      await expect(targetRepo.listByTeam({ teamId, searchKey: 'a\0b' })).rejects.toThrow(
        ctx.dialect === 'oceanbase' ? RangeError : /null|nul/i
      );
      await expect(
        targetRepo.findDisplayPageByTeam({
          teamId,
          searchKey: 'a\0b',
          offset: 0,
          limit: 10,
          useReadReplica: false
        })
      ).rejects.toThrow(ctx.dialect === 'oceanbase' ? RangeError : /null|nul/i);
    };

    await assertMatches(repo);

    if (ctx.dialect === 'oceanbase') {
      const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
        datasource: 'main'
      }) as Kysely<MemberGroupDatabase>;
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
        const isolatedRepo = new OceanBaseMemberGroupRepository(isolatedRuntime);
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

      // 写入多租户噪声行并 ANALYZE 后验证 REGEXP_LIKE 查询仍走 fg_tmg_team_name 索引，无全表扫描。
      const noiseRows = Array.from({ length: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE }, (_, idx) => ({
        _id: createEntityId(),
        team_id: createEntityId(),
        name: `RegexNoiseGroup-${idx}`,
        avatar: null,
        update_time: new Date()
      }));
      await obDb.insertInto(MemberGroupTableName).values(noiseRows).execute();
      await sql.raw(`ANALYZE TABLE \`${MemberGroupTableName}\``).execute(obDb);

      const executor = obDb.getExecutor();
      const executeSpy = vi.spyOn(executor, 'executeQuery');
      const captured: CompiledQuery[] = [];
      try {
        await repo.listByTeam({ teamId, searchKey: '研发A组', limit: 10 });
        await repo.findDisplayPageByTeam({
          teamId,
          searchKey: '研发A组',
          offset: 0,
          limit: 10,
          useReadReplica: false
        });
        for (const call of executeSpy.mock.calls) {
          if (call[0] !== undefined) {
            captured.push(call[0]);
          }
        }
      } finally {
        executeSpy.mockRestore();
      }
      expect(captured).toHaveLength(3);
      for (const [idx, query] of captured.entries()) {
        expect(query.sql).toContain('REGEXP_LIKE');
        expect(query.sql).not.toContain('utf8mb4_0900_as_ci');
        const explainRes = await obDb.executeQuery<Record<string, unknown>>(
          CompiledQuery.raw(`EXPLAIN ${query.sql}`, [...query.parameters])
        );
        const planText = JSON.stringify(explainRes.rows);
        expect(planText, `expected fg_tmg_team_name index for query#${idx}: ${planText}`).toContain(
          'team_member_groups(fg_tmg_team_name)'
        );
        expect(planText, `unexpected TABLE FULL SCAN for query#${idx}: ${planText}`).not.toContain(
          'TABLE FULL SCAN'
        );
      }
    }
  }, 60_000);

  it('keeps findDisplayPageByTeam page snapshots consistent under concurrent renames (in-budget and over-budget)', async () => {
    const insertWithId = async (id: string, teamId: string, name: string) => {
      await ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: MemberGroupCollectionName,
              row: {
                _id: new Types.ObjectId(id),
                teamId: new Types.ObjectId(teamId),
                name,
                updateTime: new Date()
              }
            }
          : {
              table: MemberGroupTableName,
              row: {
                _id: id,
                team_id: teamId,
                name,
                avatar: null,
                update_time: new Date()
              }
            }
      );
    };

    const extraExactNames = Array.from({ length: 400 }, (_, idx) => `PaddingExact-${idx}`);
    const runWithRenameInterleave = async ({
      testName,
      includeExactNames,
      setupAndQuery
    }: {
      testName: string;
      includeExactNames: readonly string[];
      setupAndQuery: (params: { teamId: string; includeExactNames: readonly string[] }) => Promise<{
        triggerMatch: (sqlLower: string) => boolean;
        runRename: () => Promise<void>;
        assertResult: (result: {
          total: number;
          list: { _id: string; name: string; avatar?: string }[];
        }) => void;
        searchKey: string;
        offset: number;
        limit: number;
      }>;
    }) => {
      const teamId = createEntityId();
      const scenario = await setupAndQuery({ teamId, includeExactNames });

      if (ctx.dialect === 'oceanbase') {
        const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
          datasource: 'main'
        }) as Kysely<MemberGroupDatabase>;
        const executor = obDb.getExecutor();
        const originalExecuteQuery = executor.executeQuery.bind(executor);
        let triggered = false;
        let released = false;
        let releaseGate!: () => void;
        const gate = new Promise<void>((resolve) => {
          releaseGate = () => {
            if (!released) {
              released = true;
              resolve();
            }
          };
        });

        const executeSpy = vi
          .spyOn(executor, 'executeQuery')
          .mockImplementation(async (compiledQuery, queryId) => {
            const sqlLower = compiledQuery.sql.toLowerCase();
            const isTargetSelect =
              sqlLower.includes('`team_member_groups`') &&
              sqlLower.includes('select `_id`, `name`, `avatar`') &&
              !sqlLower.includes('for update');
            if (isTargetSelect) {
              await gate;
              return originalExecuteQuery(compiledQuery, queryId);
            }
            const result = await originalExecuteQuery(compiledQuery, queryId);
            if (
              !triggered &&
              sqlLower.includes('`team_member_groups`') &&
              scenario.triggerMatch(sqlLower)
            ) {
              triggered = true;
              try {
                await scenario.runRename();
              } finally {
                releaseGate();
              }
            }
            return result;
          });

        try {
          const page = await repo.findDisplayPageByTeam({
            teamId,
            searchKey: scenario.searchKey,
            includeExactNames,
            offset: scenario.offset,
            limit: scenario.limit,
            useReadReplica: false
          });
          expect(triggered, `interleave trigger did not fire for ${testName}`).toBe(true);
          scenario.assertResult(page);
        } finally {
          releaseGate();
          executeSpy.mockRestore();
        }
      } else {
        const [page] = await Promise.all([
          repo.findDisplayPageByTeam({
            teamId,
            searchKey: scenario.searchKey,
            includeExactNames,
            offset: scenario.offset,
            limit: scenario.limit,
            useReadReplica: false
          }),
          scenario.runRename()
        ]);
        scenario.assertResult(page);
      }
    };

    for (const variant of [
      { label: 'in-budget', extras: [] as string[] },
      { label: 'over-budget', extras: extraExactNames }
    ]) {
      // 场景 1：用量筛选并发改名交错——按 _id 升序 A1, A2, D(DEFAULT_GROUP), B, C，在 COUNT 后将 A2 改为 unrelated。
      // 单页 SELECT 只能落入改名前 [D, B] 或改名后 [B, C]，绝不能跳过 B 返回 [D, C]。
      await runWithRenameInterleave({
        testName: `skip-row-${variant.label}`,
        includeExactNames: [DefaultGroupName, ...variant.extras],
        setupAndQuery: async ({ teamId }) => {
          const sortedIds = Array.from({ length: 5 }, () => createEntityId()).sort();
          const a1Id = sortedIds[0]!;
          const a2Id = sortedIds[1]!;
          const dId = sortedIds[2]!;
          const bId = sortedIds[3]!;
          const cId = sortedIds[4]!;
          await insertWithId(a1Id, teamId, 'Default group 1');
          await insertWithId(a2Id, teamId, 'Default group 2');
          await insertWithId(dId, teamId, DefaultGroupName);
          await insertWithId(bId, teamId, 'Default group 3');
          await insertWithId(cId, teamId, 'Default group 4');

          return {
            searchKey: 'Default group',
            offset: 2,
            limit: 2,
            triggerMatch: (sqlLower) =>
              sqlLower.includes('count(*)') &&
              (sqlLower.includes(' or ') || sqlLower.includes('`_id` <')),
            runRename: async () => {
              await repo.updateNonDefaultById({
                id: a2Id,
                teamId,
                data: { name: 'unrelated' }
              });
            },
            assertResult: (page) => {
              const ids = page.list.map((item) => item._id);
              expect(
                [
                  [dId, bId],
                  [bId, cId]
                ],
                `unexpected page ids for skip-row-${variant.label}: ${JSON.stringify(ids)}`
              ).toContainEqual(ids);
            }
          };
        }
      });

      // 场景 2：精确名并发改名反例——查询窗口中将 'OldName' 改为 'NewName'，绝不能按旧 ID 回表返回已改名为 'NewName' 的行。
      await runWithRenameInterleave({
        testName: `stale-exact-${variant.label}`,
        includeExactNames: ['OldName', ...variant.extras],
        setupAndQuery: async ({ teamId }) => {
          const oldGroup = await repo.create({ data: { teamId, name: 'OldName' } });
          return {
            searchKey: 'needle',
            offset: 0,
            limit: 10,
            triggerMatch: (sqlLower) => sqlLower.includes('count(*)') || sqlLower.includes('not ('),
            runRename: async () => {
              await repo.updateNonDefaultById({
                id: oldGroup._id,
                teamId,
                data: { name: 'NewName' }
              });
            },
            assertResult: (page) => {
              expect(
                page.list.some((item) => item.name === 'NewName'),
                `returned stale renamed row for stale-exact-${variant.label}`
              ).toBe(false);
              expect(
                page.list.length === 0 ||
                  (page.list.length === 1 &&
                    page.list[0]?._id === oldGroup._id &&
                    page.list[0]?.name === 'OldName')
              ).toBe(true);
            }
          };
        }
      });
    }
  }, 60_000);
});

describe('MemberGroupRepository MongoDB-specific indexes, explain, transaction conflict, and Phase 1A guards', () => {
  it('preserves legacy unique index in-place, registers in coreMongoCollections, serializes concurrent empty-group member replacement, and hits indexes without COLLSCAN', async () => {
    const harness = await createMongoTestHarness({
      collections: [memberGroupMongoCollection, groupMemberMongoCollection]
    });
    try {
      const model = harness.getModel(memberGroupMongoCollection);
      const repo = injectRepo(MemberGroupRepoToken);
      const groupMemberRepo = injectRepo(GroupMemberRepoToken);

      await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: memberGroupMongoCollection,
        legacyIndexes: [
          {
            key: { teamId: 1, name: 1 },
            options: { unique: true }
          }
        ]
      });

      const fullSyncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: coreMongoCollections,
        datasource: 'main'
      });
      expect(fullSyncReport.errors).toEqual([]);
      expect(fullSyncReport.optionDriftWarnings).toEqual([]);
      expect(
        fullSyncReport.created.filter((entry) => entry.collection === MemberGroupCollectionName)
      ).toEqual([]);

      const teamId = createEntityId();
      const group = await repo.create({ data: { teamId, name: 'ExplainGroup' } });

      const byTeamName = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findIdByTeamAndName({ teamId, name: 'ExplainGroup' })
      });
      expect(byTeamName.explain.hasCollscan).toBe(false);
      expect(byTeamName.explain.usesIndex('teamId_1_name_1')).toBe(true);

      const displayById = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findDisplayById({ id: group._id, teamId })
      });
      expect(displayById.explain.hasCollscan).toBe(false);

      const summaryById = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findSummaryById({ id: group._id, teamId })
      });
      expect(summaryById.explain.hasCollscan).toBe(false);

      const displaysByIds = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listDisplaysByIds({ teamId, groupIds: [group._id] })
      });
      expect(displaysByIds.explain.hasCollscan).toBe(false);

      const summariesByIds = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listSummariesByIds({ teamId, groupIds: [group._id] })
      });
      expect(summariesByIds.explain.hasCollscan).toBe(false);

      const idsByTeam = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listIdsByTeam({ teamId })
      });
      expect(idsByTeam.explain.hasCollscan).toBe(false);
      expect(idsByTeam.explain.usesIndex('teamId_1_name_1')).toBe(true);

      const summariesByTeam = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listSummariesByTeam({ teamId })
      });
      expect(summariesByTeam.explain.hasCollscan).toBe(false);
      expect(summariesByTeam.explain.usesIndex('teamId_1_name_1')).toBe(true);

      const byTeam = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listByTeam({ teamId })
      });
      expect(byTeam.explain.hasCollscan).toBe(false);
      expect(byTeam.explain.usesIndex('teamId_1_name_1')).toBe(true);

      const byTeamDisplayPage = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.findDisplayPageByTeam({ teamId, offset: 0, limit: 10 })
      });
      expect(byTeamDisplayPage.explain.hasCollscan).toBe(false);

      // WriteSchema 严进校验：拒绝运行时 ObjectId 等非字符串实体 ID
      expect(
        CreateMemberGroupWriteSchema.safeParse({
          teamId: new Types.ObjectId(),
          name: 'RejectObjectId'
        }).success
      ).toBe(false);

      // 回归验证：空成员组并发全量替换成员时，仅传 data: {} 的 updateNonDefaultById 在事务内写入父群组，
      // 通过 WiredTiger 写冲突串行化两次事务（触发重试），最终成员列表严禁合并。
      const emptyGroup = await repo.create({ data: { teamId, name: 'ConcurrentEmptyGroup' } });
      const memberA = createEntityId();
      const memberB = createEntityId();
      let arrived = 0;
      let releaseBarrier!: () => void;
      const bothSnapshotReady = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });
      let totalAttempts = 0;

      const runConcurrentReplace = async (memberId: string) => {
        let localAttempt = 0;
        await runInTransaction(
          async (tx) => {
            localAttempt += 1;
            totalAttempts += 1;
            // 先在事务内执行一次读操作建立同一时间点快照，再在首轮同步放行，稳定复现空组并发竞态。
            await groupMemberRepo.listByGroupIds({ groupIds: [emptyGroup._id], tx });
            if (localAttempt === 1) {
              arrived += 1;
              if (arrived === 2) {
                releaseBarrier();
              }
              await bothSnapshotReady;
            }
            const locked = await repo.updateNonDefaultById({
              id: emptyGroup._id,
              teamId,
              data: {},
              tx
            });
            expect(locked?._id).toBe(emptyGroup._id);
            await groupMemberRepo.replaceByGroup({
              groupId: emptyGroup._id,
              members: [{ tmbId: memberId, role: GroupMemberRole.owner }],
              tx
            });
          },
          { repos: [MemberGroupRepoToken, GroupMemberRepoToken] }
        );
      };

      await Promise.all([runConcurrentReplace(memberA), runConcurrentReplace(memberB)]);
      expect(totalAttempts).toBeGreaterThanOrEqual(3);
      const finalMembers = await groupMemberRepo.listByGroupIds({ groupIds: [emptyGroup._id] });
      expect(finalMembers).toHaveLength(1);
      expect([memberA, memberB]).toContain(finalMembers[0]?.tmbId);
      const afterConcurrentGroup = (await repo.listByTeam({ teamId })).find(
        (item) => item._id === emptyGroup._id
      );
      expect(afterConcurrentGroup!.updateTime.getTime()).toBeGreaterThan(
        emptyGroup.updateTime.getTime()
      );

      // 活跃事务内模拟默认组初始化竞态（事务内先读为空，随后事务外抢先写入，再在事务内触发 E11000）：
      // 必须转抛 DbTransactionConflictError（而非 251 NoSuchTransaction），由外层 runInTransaction 重试收敛。
      const raceTeamId = createEntityId();
      let attempts = 0;
      const ensured = await runInTransaction(
        async (tx) => {
          attempts += 1;
          if (attempts === 1) {
            // 事务内先读为空建立快照，随后在事务外并发创建默认组
            expect(
              await repo.findIdByTeamAndName({ teamId: raceTeamId, name: DefaultGroupName, tx })
            ).toBeNull();
            await repo.create({
              data: { teamId: raceTeamId, name: DefaultGroupName, avatar: '/winner.png' }
            });
          }
          return repo.ensureDefaultGroup({ teamId: raceTeamId, tx });
        },
        { repos: [MemberGroupRepoToken] }
      );
      expect(attempts).toBe(2);
      const displayEnsured = await repo.findDisplayById({ id: ensured._id, teamId: raceTeamId });
      expect(displayEnsured?.avatar).toBe('/winner.png');

      // 非事务普通 ClientSession（未开启活跃事务）应走非事务收敛路径并透传 session
      const normalSession = await harness.client.startSession();
      const managedNormal = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: normalSession
      });
      try {
        const normalTeamId = createEntityId();
        const ensuredWithNormalSession = await repo.ensureDefaultGroup({
          teamId: normalTeamId,
          tx: managedNormal.session
        });
        expect(ensuredWithNormalSession.teamId).toBe(normalTeamId);
        expect(ensuredWithNormalSession.name).toBe(DefaultGroupName);
      } finally {
        managedNormal.dispose('committed');
        await normalSession.endSession();
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('declares native OceanBase utf8mb4_bin DDL with fg_ index naming and registers both backends', () => {
    expect(MEMBER_GROUP_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `team_member_groups`');
    expect(MEMBER_GROUP_OCEANBASE_DDL).toContain('`name` MEDIUMTEXT NOT NULL');
    expect(MEMBER_GROUP_OCEANBASE_DDL).toContain('`avatar` MEDIUMTEXT NULL');
    expect(MEMBER_GROUP_OCEANBASE_DDL).toContain(
      '`name_sha256` CHAR(64) GENERATED ALWAYS AS (SHA2(`name`, 256)) STORED NOT NULL'
    );
    expect(MEMBER_GROUP_OCEANBASE_DDL).toContain('`update_time` DATETIME(3) NOT NULL');
    expect(MEMBER_GROUP_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_tmg_team_name` (`team_id`, `name_sha256`)'
    );
    expect(MEMBER_GROUP_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');

    const dualBackends = createContractBackends({
      mongoCollections: [memberGroupMongoCollection],
      oceanBaseTables: [MemberGroupTableName],
      oceanBaseDdls: coreOceanBaseDdls,
      env: {
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1',
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://127.0.0.1:2881/fastgpt_test'
      }
    });
    expect(dualBackends.map((backend) => backend.dialect)).toEqual(['mongo', 'oceanbase']);
  });
});
