import { sql, type Kysely } from 'kysely';
import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import {
  TeamDiscountCouponCollectionName,
  teamDiscountCouponMongoCollection,
  type TeamDiscountCouponMongoDoc
} from '../../../../db/repos/teamDiscountCoupon/mongo/schema';
import {
  TEAM_DISCOUNT_COUPON_OCEANBASE_DDL,
  TeamDiscountCouponTableName,
  type TeamDiscountCouponDatabase
} from '../../../../db/repos/teamDiscountCoupon/oceanbase/table';
import { TeamDiscountCouponRepoToken } from '@fastgpt/dal/db/repos/teamDiscountCoupon/repo';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  createOceanBaseExplainCapture,
  assertOceanBaseExplainEntries,
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  getCurrentMongoServerTime,
  type ContractBackendContext,
  type MongoTestHarness
} from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { DiscountCouponTypeEnum } from '@fastgpt/global/support/wallet/sub/discountCoupon/constants';

const legacyDiscountCouponIndexes = [
  { key: { status: 1 as const, type: 1 as const } },
  { key: { teamId: 1 as const, status: 1 as const } }
] as const;

describe.each(
  createContractBackends({
    mongoCollections: [teamDiscountCouponMongoCollection],
    oceanBaseTables: [TeamDiscountCouponTableName],
    oceanBaseDdls: [TEAM_DISCOUNT_COUPON_OCEANBASE_DDL]
  })
)('TeamDiscountCouponRepository contract (%s backend)', (backend) => {
  const repo = injectRepo(TeamDiscountCouponRepoToken);
  let ctx: ContractBackendContext;

  const getServerNow = async (): Promise<Date> => {
    if (ctx.dialect === 'mongo') {
      return getCurrentMongoServerTime(teamDiscountCouponMongoCollection);
    }
    const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
      datasource: 'main',
      useReadReplica: false
    }) as Kysely<TeamDiscountCouponDatabase>;
    const res = await sql<{ server_now: Date }>`SELECT UTC_TIMESTAMP(3) AS server_now`.execute(
      obDb
    );
    return res.rows[0]!.server_now;
  };

  beforeAll(async () => {
    ctx = await backend.setup();
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  }, 60_000);

  beforeEach(async () => {
    await ctx.clearAll();
  });

  const seedCoupon = async ({
    id = createEntityId(),
    teamId,
    type,
    startTime,
    expiredTime,
    usedAt,
    createTime = new Date()
  }: {
    id?: string;
    teamId: string;
    type: DiscountCouponTypeEnum;
    startTime?: Date | null;
    expiredTime: Date;
    usedAt?: Date | null;
    createTime?: Date | null;
  }) => {
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamDiscountCouponCollectionName,
            row: {
              _id: new Types.ObjectId(id),
              teamId: new Types.ObjectId(teamId),
              type,
              ...(startTime !== undefined ? { startTime } : {}),
              expiredTime,
              ...(usedAt !== undefined ? { usedAt } : {}),
              ...(createTime !== undefined ? { createTime } : {})
            }
          }
        : {
            table: TeamDiscountCouponTableName,
            row: {
              _id: id,
              team_id: teamId,
              type,
              start_time: startTime ?? null,
              expired_time: expiredTime,
              used_at: usedAt ?? null,
              create_time: createTime ?? null
            }
          }
    );
    return { _id: id, teamId, type, startTime, expiredTime, usedAt, createTime };
  };

  it('finds with tenant scope, lists sorted deterministically, redeems atomically with required teamId, releases, and deletes by team', async () => {
    const teamA = createEntityId();
    const teamB = createEntityId();
    const now = await getServerNow();
    const future = new Date(now.getTime() + 7 * 24 * 3600 * 1000);
    const past = new Date(now.getTime() - 24 * 3600 * 1000);
    const sameCreateTime = new Date(now.getTime() - 60_000);
    const newerCreateTime = new Date(now.getTime() - 10_000);

    const coupon1 = await seedCoupon({
      teamId: teamA,
      type: DiscountCouponTypeEnum.monthStandardDiscount70,
      startTime: past,
      expiredTime: future,
      createTime: sameCreateTime
    });
    const coupon2 = await seedCoupon({
      teamId: teamA,
      type: DiscountCouponTypeEnum.yearStandardDiscount90,
      expiredTime: future,
      createTime: sameCreateTime
    });
    const coupon3 = await seedCoupon({
      teamId: teamA,
      type: DiscountCouponTypeEnum.monthStandardDiscount70,
      expiredTime: future,
      createTime: newerCreateTime
    });
    const otherTeamCoupon = await seedCoupon({
      teamId: teamB,
      type: DiscountCouponTypeEnum.yearStandardDiscount90,
      expiredTime: future,
      createTime: newerCreateTime
    });

    const readCoupon1 = await repo.findById({
      id: coupon1._id.toUpperCase(),
      useReadReplica: true
    });
    expect(readCoupon1).toEqual({
      _id: coupon1._id,
      teamId: teamA,
      type: DiscountCouponTypeEnum.monthStandardDiscount70,
      startTime: past,
      expiredTime: future,
      createTime: sameCreateTime
    });
    expect(await repo.findById({ id: coupon1._id, teamId: teamA.toUpperCase() })).toEqual(
      readCoupon1
    );
    expect(await repo.findById({ id: coupon1._id, teamId: teamB })).toBeNull();
    expect(await repo.findById({ id: 'bad-id' })).toBeNull();
    expect(await repo.findById({ id: coupon1._id, teamId: 'bad-team' })).toBeNull();

    // listByTeam 仅返回当前团队，并按 (createTime DESC, _id DESC) 确定性排序
    const listA = await repo.listByTeam({ teamId: teamA.toUpperCase(), useReadReplica: true });
    const sameTimeExpected = [coupon1._id, coupon2._id].sort((a, b) => (a < b ? 1 : -1));
    expect(listA.map((item) => item._id)).toEqual([coupon3._id, ...sameTimeExpected]);
    expect(await repo.listByTeam({ teamId: 'bad-team' })).toEqual([]);

    // 跨租户与非法 ID 核销均返回 not_found；正确租户核销成功，重复核销返回 unavailable
    expect(await repo.redeemIfActive({ id: coupon1._id, teamId: teamB })).toBe('not_found');
    expect(await repo.redeemIfActive({ id: 'bad-id', teamId: teamA })).toBe('not_found');
    expect(await repo.redeemIfActive({ id: coupon1._id, teamId: 'bad-team' })).toBe('not_found');
    expect(await repo.redeemIfActive({ id: createEntityId(), teamId: teamA })).toBe('not_found');

    expect(await repo.redeemIfActive({ id: coupon1._id, teamId: teamA.toUpperCase() })).toBe(
      'redeemed'
    );
    const afterRedeem = await repo.findById({ id: coupon1._id });
    expect(afterRedeem?.usedAt).toBeInstanceOf(Date);
    expect(await repo.redeemIfActive({ id: coupon1._id, teamId: teamA })).toBe('unavailable');

    // 并发双花 CAS：同一活跃券并发核销仅允许 1 次成功
    const concurrentResults = await Promise.all([
      repo.redeemIfActive({ id: coupon2._id, teamId: teamA }),
      repo.redeemIfActive({ id: coupon2._id, teamId: teamA }),
      repo.redeemIfActive({ id: coupon2._id, teamId: teamA })
    ]);
    expect(concurrentResults.filter((r) => r === 'redeemed')).toHaveLength(1);
    expect(concurrentResults.filter((r) => r === 'unavailable')).toHaveLength(2);

    // 返还核销状态（$unset usedAt）：错租户不生效，正确租户首次返回 true、二次幂等返回 false
    expect(await repo.releaseUsedById({ id: coupon1._id, teamId: teamB })).toBe(false);
    expect(await repo.releaseUsedById({ id: 'bad-id', teamId: teamA })).toBe(false);
    expect(await repo.releaseUsedById({ id: coupon1._id, teamId: 'bad-team' })).toBe(false);
    expect(await repo.releaseUsedById({ id: coupon1._id, teamId: teamA.toUpperCase() })).toBe(true);
    expect(await repo.releaseUsedById({ id: coupon1._id, teamId: teamA })).toBe(false);
    expect((await repo.findById({ id: coupon1._id }))?.usedAt).toBeUndefined();
    // 返还后可再次核销
    expect(await repo.redeemIfActive({ id: coupon1._id, teamId: teamA })).toBe('redeemed');

    // deleteByTeam 仅删除目标团队数据
    expect(await repo.deleteByTeam({ teamId: 'bad-team' })).toBe(0);
    expect(await repo.deleteByTeam({ teamId: teamA })).toBe(3);
    expect(await repo.listByTeam({ teamId: teamA })).toEqual([]);
    expect((await repo.findById({ id: otherTeamCoupon._id }))?._id).toBe(otherTeamCoupon._id);
  });

  it('enforces server-time boundaries and ReadSchema/CAS symmetry on legacy null & corrupted documents', async () => {
    const teamId = createEntityId();
    const now = await getServerNow();
    const future = new Date(now.getTime() + 7 * 24 * 3600 * 1000);
    const past = new Date(now.getTime() - 24 * 3600 * 1000);

    // 1. 历史文档含显式 null 的 startTime / usedAt / createTime：读出口与原子 CAS 核销保持对称
    const legacyNull = await seedCoupon({
      teamId,
      type: DiscountCouponTypeEnum.monthStandardDiscount70,
      startTime: null,
      expiredTime: future,
      usedAt: null,
      createTime: null
    });

    const legacyRead = await repo.findById({ id: legacyNull._id });
    expect(legacyRead).toMatchObject({
      _id: legacyNull._id,
      teamId,
      type: DiscountCouponTypeEnum.monthStandardDiscount70,
      expiredTime: future,
      createTime: new Date(0)
    });
    expect(legacyRead?.startTime).toBeUndefined();
    expect(legacyRead?.usedAt).toBeUndefined();
    // usedAt: null 时 releaseUsedById 视为未使用（返回 false），而 redeemIfActive 必须能原子核销
    expect(await repo.releaseUsedById({ id: legacyNull._id, teamId })).toBe(false);
    expect(await repo.redeemIfActive({ id: legacyNull._id, teamId })).toBe('redeemed');

    // 2. 已过期与未生效券必须被服务端 $$NOW 原子拒绝
    const expired = await seedCoupon({
      teamId,
      type: DiscountCouponTypeEnum.monthStandardDiscount70,
      startTime: new Date(now.getTime() - 48 * 3600 * 1000),
      expiredTime: past
    });
    const notStarted = await seedCoupon({
      teamId,
      type: DiscountCouponTypeEnum.yearStandardDiscount90,
      startTime: new Date(now.getTime() + 3600 * 1000),
      expiredTime: future
    });
    expect(await repo.redeemIfActive({ id: expired._id, teamId })).toBe('unavailable');
    expect(await repo.redeemIfActive({ id: notStarted._id, teamId })).toBe('unavailable');

    // 3. 日期损坏行：CAS 核销必须 fail-closed 返回 unavailable；findById 抛 DbRecordCorruptedError；listByTeam Warn & Skip
    const corruptedId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamDiscountCouponCollectionName,
            row: {
              _id: new Types.ObjectId(corruptedId),
              teamId: new Types.ObjectId(teamId),
              type: DiscountCouponTypeEnum.monthStandardDiscount70,
              expiredTime: '2099-01-01T00:00:00.000Z',
              createTime: now
            }
          }
        : {
            table: TeamDiscountCouponTableName,
            row: {
              _id: corruptedId,
              team_id: teamId,
              type: DiscountCouponTypeEnum.monthStandardDiscount70,
              expired_time: null,
              create_time: now
            }
          }
    );
    expect(await repo.redeemIfActive({ id: corruptedId, teamId })).toBe('unavailable');
    await expect(repo.findById({ id: corruptedId })).rejects.toThrow(DbRecordCorruptedError);

    const listed = await repo.listByTeam({ teamId });
    expect(listed.map((item) => item._id)).not.toContain(corruptedId);
    expect(listed.map((item) => item._id)).toContain(legacyNull._id);
    expect(listed.map((item) => item._id)).toContain(expired._id);
    expect(listed.map((item) => item._id)).toContain(notStarted._id);

    // 4. 未知/已退役券类型：读路径降级为 'unknown' 不阻断读取，原子核销 fail-closed 返回 unavailable 且不写 usedAt
    const unknownTypeId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamDiscountCouponCollectionName,
            row: {
              _id: new Types.ObjectId(unknownTypeId),
              teamId: new Types.ObjectId(teamId),
              type: 'future_discount_v9',
              startTime: past,
              expiredTime: future,
              createTime: now
            }
          }
        : {
            table: TeamDiscountCouponTableName,
            row: {
              _id: unknownTypeId,
              team_id: teamId,
              type: 'future_discount_v9',
              start_time: past,
              expired_time: future,
              create_time: now
            }
          }
    );
    const unknownRead = await repo.findById({ id: unknownTypeId, teamId });
    expect(unknownRead).toMatchObject({
      _id: unknownTypeId,
      teamId,
      type: UNKNOWN_ENUM_VALUE
    });
    expect(unknownRead?.usedAt).toBeUndefined();

    const listedWithUnknown = await repo.listByTeam({ teamId });
    expect(listedWithUnknown.find((item) => item._id === unknownTypeId)?.type).toBe(
      UNKNOWN_ENUM_VALUE
    );

    expect(await repo.redeemIfActive({ id: unknownTypeId, teamId })).toBe('unavailable');
    expect((await repo.findById({ id: unknownTypeId, teamId }))?.usedAt).toBeUndefined();

    // 5. 异常标量/数组型脏 type：读出口降级为 'unknown'，核销同样 fail-closed 拒绝
    const dirtyTypeId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamDiscountCouponCollectionName,
            row: {
              _id: new Types.ObjectId(dirtyTypeId),
              teamId: new Types.ObjectId(teamId),
              type: [DiscountCouponTypeEnum.monthStandardDiscount70],
              startTime: past,
              expiredTime: future,
              createTime: now
            }
          }
        : {
            table: TeamDiscountCouponTableName,
            row: {
              _id: dirtyTypeId,
              team_id: teamId,
              type: '',
              start_time: past,
              expired_time: future,
              create_time: now
            }
          }
    );
    const dirtyTypeRead = await repo.findById({ id: dirtyTypeId, teamId });
    expect(dirtyTypeRead).toMatchObject({
      _id: dirtyTypeId,
      teamId,
      type: UNKNOWN_ENUM_VALUE
    });
    expect(await repo.redeemIfActive({ id: dirtyTypeId, teamId })).toBe('unavailable');
    expect((await repo.findById({ id: dirtyTypeId, teamId }))?.usedAt).toBeUndefined();
  });

  it('commits and rolls back atomically in runInTransaction and enforces line-1 session validation', async () => {
    const teamId = createEntityId();
    const now = await getServerNow();
    const future = new Date(now.getTime() + 7 * 24 * 3600 * 1000);

    const seeded = await seedCoupon({
      teamId,
      type: DiscountCouponTypeEnum.monthStandardDiscount70,
      expiredTime: future
    });

    // 事务内 redeem 后抛错必须回滚 usedAt
    await expect(
      runInTransaction(
        async (tx) => {
          expect(await repo.redeemIfActive({ id: seeded._id, teamId, tx })).toBe('redeemed');
          throw new Error('simulated bill write failure');
        },
        { repos: [TeamDiscountCouponRepoToken] }
      )
    ).rejects.toThrow('simulated bill write failure');
    expect((await repo.findById({ id: seeded._id }))?.usedAt).toBeUndefined();

    // 事务内正常核销后提交可见
    await runInTransaction(
      async (tx) => {
        expect(await repo.redeemIfActive({ id: seeded._id, teamId, tx })).toBe('redeemed');
      },
      { repos: [TeamDiscountCouponRepoToken] }
    );
    expect((await repo.findById({ id: seeded._id }))?.usedAt).toBeInstanceOf(Date);

    // 即使遇非法 ID 早退，首行 readOpts/txOpts / readDb/db 也必须同步拒绝错误方言/数据源/已销毁会话
    const wrongDatasourceManaged = createManagedDbSession({
      dialect: ctx.dialect,
      datasource: 'log',
      nativeTx: undefined
    });
    const wrongDialectManaged = createManagedDbSession({
      dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
      datasource: 'main',
      nativeTx:
        ctx.dialect === 'mongo' ? createMockOceanBaseKysely(() => ({ rows: [] })).db : undefined
    });
    try {
      await expect(
        repo.findById({ id: 'bad', tx: wrongDatasourceManaged.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.listByTeam({ teamId: 'bad', tx: wrongDialectManaged.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.redeemIfActive({ id: 'bad', teamId: 'bad', tx: wrongDialectManaged.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.releaseUsedById({ id: 'bad', teamId: 'bad', tx: wrongDatasourceManaged.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.deleteByTeam({ teamId: 'bad', tx: wrongDialectManaged.session })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      wrongDatasourceManaged.dispose('aborted');
      wrongDialectManaged.dispose('aborted');
    }

    await expect(repo.findById({ id: 'bad', tx: wrongDatasourceManaged.session })).rejects.toThrow(
      DbConfigurationError
    );

    if (ctx.dialect === 'oceanbase') {
      const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
        datasource: 'main',
        useReadReplica: false
      }) as Kysely<TeamDiscountCouponDatabase>;
      const targetTeam = createEntityId();
      const targetId = createEntityId();
      const future = new Date(Date.now() + 7 * 24 * 3600 * 1000);
      await ctx.insertRawRow({
        table: TeamDiscountCouponTableName,
        row: {
          _id: targetId,
          team_id: targetTeam,
          type: DiscountCouponTypeEnum.monthStandardDiscount70,
          expired_time: future,
          create_time: new Date()
        }
      });
      await Promise.all(
        Array.from({ length: 25 }, () =>
          ctx.insertRawRow({
            table: TeamDiscountCouponTableName,
            row: {
              _id: createEntityId(),
              team_id: createEntityId(),
              type: DiscountCouponTypeEnum.monthStandardDiscount70,
              expired_time: future,
              create_time: new Date()
            }
          })
        )
      );
      await sql.raw(`ANALYZE TABLE \`${TeamDiscountCouponTableName}\``).execute(obDb);

      const { captureNonTx, captureRolledBackTx, explainQueries } =
        createOceanBaseExplainCapture<TeamDiscountCouponDatabase>({
          executor: obDb,
          repoToken: TeamDiscountCouponRepoToken
        });

      const explainTeams = (
        captured: Awaited<ReturnType<typeof captureNonTx>>,
        rules: Array<{
          sqlPrefix: 'select' | 'update' | 'delete';
          label: string;
          scans: Array<{ table: string; index: string | readonly string[] }>;
        }>,
        label: string
      ) =>
        assertOceanBaseExplainEntries({
          captured,
          explainQueries,
          rules,
          label
        });

      await explainTeams(
        await captureNonTx(() => repo.findById({ id: targetId, teamId: targetTeam })),
        [
          {
            sqlPrefix: 'select',
            label: 'teamDiscountCoupon.findById',
            scans: [{ table: TeamDiscountCouponTableName, index: 'PRIMARY' }]
          }
        ],
        'teamDiscountCoupon.findById'
      );
      await explainTeams(
        await captureNonTx(() => repo.listByTeam({ teamId: targetTeam })),
        [
          {
            sqlPrefix: 'select',
            label: 'teamDiscountCoupon.listByTeam',
            scans: [{ table: TeamDiscountCouponTableName, index: 'fg_tdc_team_create_id' }]
          }
        ],
        'teamDiscountCoupon.listByTeam'
      );
      await explainTeams(
        await captureRolledBackTx((tx) =>
          repo.redeemIfActive({ id: targetId, teamId: targetTeam, tx })
        ),
        [
          {
            sqlPrefix: 'update',
            label: 'teamDiscountCoupon.redeemIfActive',
            scans: [{ table: TeamDiscountCouponTableName, index: 'PRIMARY' }]
          }
        ],
        'teamDiscountCoupon.redeemIfActive'
      );
      // 真实核销后再验证释放：预置已使用状态使 releaseUsedById 命中更新（不再因夹具回滚退化为 0 行）
      expect(await repo.redeemIfActive({ id: targetId, teamId: targetTeam })).toBe('redeemed');
      expect((await repo.findById({ id: targetId, teamId: targetTeam }))?.usedAt).toBeInstanceOf(
        Date
      );
      await explainTeams(
        await captureRolledBackTx((tx) =>
          repo.releaseUsedById({ id: targetId, teamId: targetTeam, tx })
        ),
        [
          {
            sqlPrefix: 'update',
            label: 'teamDiscountCoupon.releaseUsedById',
            scans: [{ table: TeamDiscountCouponTableName, index: 'PRIMARY' }]
          }
        ],
        'teamDiscountCoupon.releaseUsedById'
      );
      expect(await repo.releaseUsedById({ id: targetId, teamId: targetTeam })).toBe(true);
      expect((await repo.findById({ id: targetId, teamId: targetTeam }))?.usedAt).toBeUndefined();

      // 已使用券核销未命中：捕获 UPDATE 0 行后的主键回查 SELECT
      const usedMissId = createEntityId();
      await ctx.insertRawRow({
        table: TeamDiscountCouponTableName,
        row: {
          _id: usedMissId,
          team_id: targetTeam,
          type: DiscountCouponTypeEnum.monthStandardDiscount70,
          expired_time: future,
          used_at: new Date(),
          create_time: new Date()
        }
      });
      const redeemMissCaptured = await captureRolledBackTx((tx) =>
        repo.redeemIfActive({ id: usedMissId, teamId: targetTeam, tx })
      );
      expect(redeemMissCaptured).toHaveLength(2);
      await explainTeams(
        redeemMissCaptured,
        [
          {
            sqlPrefix: 'update',
            label: 'teamDiscountCoupon.redeemIfActive miss update',
            scans: [{ table: TeamDiscountCouponTableName, index: 'PRIMARY' }]
          },
          {
            sqlPrefix: 'select',
            label: 'teamDiscountCoupon.redeemIfActive miss refetch',
            scans: [{ table: TeamDiscountCouponTableName, index: 'PRIMARY' }]
          }
        ],
        'teamDiscountCoupon.redeemIfActive miss'
      );
      expect(await repo.redeemIfActive({ id: usedMissId, teamId: targetTeam })).toBe('unavailable');

      await explainTeams(
        await captureRolledBackTx((tx) => repo.deleteByTeam({ teamId: targetTeam, tx })),
        [
          {
            sqlPrefix: 'delete',
            label: 'teamDiscountCoupon.deleteByTeam',
            scans: [{ table: TeamDiscountCouponTableName, index: 'fg_tdc_team_create_id' }]
          }
        ],
        'teamDiscountCoupon.deleteByTeam'
      );
    }
  });
});

describe('TeamDiscountCouponRepository Mongo-specific behavior, legacy Expand-Contract upgrade, hybrid mode, and IXSCAN', () => {
  afterEach(async () => {
    await closeDbRuntime();
    vi.restoreAllMocks();
  });

  it('upgrades a legacy 2-arg mongoose "team_discount_coupons" collection additively without dropping legacy status indexes', async () => {
    const harness: MongoTestHarness = await createMongoTestHarness({ collections: [] });
    try {
      const legacySchema = new Schema(
        {
          teamId: { type: Schema.Types.ObjectId, required: true },
          type: { type: String, required: true },
          expiredTime: { type: Date, required: true }
        },
        { versionKey: false }
      );
      const legacyModel = harness.client.connection.model(
        TeamDiscountCouponCollectionName,
        legacySchema
      );
      expect(legacyModel.collection.name).toBe(TeamDiscountCouponCollectionName);

      // Expand-Contract N 版：移除旧 status 脏索引声明后，启动期只增同步不得删除旧库已有索引，并自动补建托管索引 fg_tdc_team_create_id
      const { liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: teamDiscountCouponMongoCollection,
        legacyIndexes: legacyDiscountCouponIndexes,
        expectedCreatedIndexNames: ['fg_tdc_team_create_id']
      });

      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual([
        '_id_',
        'fg_tdc_team_create_id',
        'status_1_type_1',
        'teamId_1_status_1'
      ]);
    } finally {
      await harness.close();
    }
  });

  it('uses IXSCAN on fg_tdc_team_create_id without COLLSCAN or in-memory SORT', async () => {
    const harness = await createMongoTestHarness({
      collections: [teamDiscountCouponMongoCollection]
    });
    try {
      const repo = injectRepo(TeamDiscountCouponRepoToken);
      const model = getDbRuntime('mongo').bindMongoModel<
        TeamDiscountCouponMongoDoc,
        Model<TeamDiscountCouponMongoDoc>
      >(teamDiscountCouponMongoCollection);
      const teamId = createEntityId();
      const future = new Date(Date.now() + 7 * 24 * 3600 * 1000);

      await harness.client.connection.db!.collection(TeamDiscountCouponCollectionName).insertOne({
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        type: DiscountCouponTypeEnum.monthStandardDiscount70,
        expiredTime: future,
        createTime: new Date()
      });

      const listExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listByTeam({ teamId })
      });
      expect(listExplain.explain.usesIndex('fg_tdc_team_create_id')).toBe(true);
      expect(listExplain.explain.hasCollscan).toBe(false);
      expect(listExplain.explain.hasSort).toBe(false);

      const deleteExplain = await captureAndExplainMongoQuery({
        model,
        method: 'deleteMany',
        run: () => repo.deleteByTeam({ teamId })
      });
      expect(deleteExplain.explain.usesIndex('fg_tdc_team_create_id')).toBe(true);
      expect(deleteExplain.explain.hasCollscan).toBe(false);
    } finally {
      await harness.close();
    }
  });

  it('supports bridged Mongo ClientSessions (co-transactional pays rollback) and OceanBase L0 DDL + closed-runtime guards', async () => {
    const harness = await createMongoTestHarness({
      collections: [teamDiscountCouponMongoCollection]
    });
    try {
      const repo = injectRepo(TeamDiscountCouponRepoToken);
      const teamId = createEntityId();
      const couponId = createEntityId();
      const future = new Date(Date.now() + 7 * 24 * 3600 * 1000);

      await harness.client.connection.db!.collection(TeamDiscountCouponCollectionName).insertOne({
        _id: new Types.ObjectId(couponId),
        teamId: new Types.ObjectId(teamId),
        type: DiscountCouponTypeEnum.yearStandardDiscount90,
        expiredTime: future,
        createTime: new Date()
      });

      const paysCollection = harness.client.connection.db!.collection('pays');
      await paysCollection.insertOne({ _id: new Types.ObjectId(), marker: 'init' });
      const activeSession = await harness.client.startSession();
      const billId = new Types.ObjectId();
      try {
        await expect(
          activeSession.withTransaction(async () => {
            const managed = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: activeSession
            });
            try {
              expect(
                await repo.redeemIfActive({
                  id: couponId,
                  teamId,
                  tx: managed.session
                })
              ).toBe('redeemed');
              await paysCollection.insertOne(
                { _id: billId, couponId: new Types.ObjectId(couponId) },
                { session: activeSession }
              );
              throw new Error('abort co-transactional pays write');
            } finally {
              managed.dispose('aborted');
            }
          })
        ).rejects.toThrow('abort co-transactional pays write');

        expect((await repo.findById({ id: couponId }))?.usedAt).toBeUndefined();
        expect(await paysCollection.findOne({ _id: billId })).toBeNull();
      } finally {
        await activeSession.endSession();
      }
    } finally {
      await harness.close();
    }

    expect(TEAM_DISCOUNT_COUPON_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `team_discount_coupons`'
    );
    expect(TEAM_DISCOUNT_COUPON_OCEANBASE_DDL).toContain(
      'KEY `fg_tdc_team_create_id` (`team_id`, `create_time`, `_id`)'
    );
    expect(TEAM_DISCOUNT_COUPON_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );

    const { db, queries } = createMockOceanBaseKysely(() => ({ rows: [] }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });
    const obRepo = injectRepo(TeamDiscountCouponRepoToken);
    const boundFindById = obRepo.findById.bind(obRepo);
    const boundListByTeam = obRepo.listByTeam.bind(obRepo);
    const boundRedeemIfActive = obRepo.redeemIfActive.bind(obRepo);
    const boundReleaseUsedById = obRepo.releaseUsedById.bind(obRepo);
    const boundDeleteByTeam = obRepo.deleteByTeam.bind(obRepo);
    const sampleId = createEntityId();
    expect(await boundFindById({ id: sampleId })).toBeNull();
    expect(queries[0]?.sql).toContain('from `team_discount_coupons`');

    await closeDbRuntime();
    await expect(boundFindById({ id: 'bad' })).rejects.toThrow(DbConfigurationError);
    await expect(boundListByTeam({ teamId: 'bad' })).rejects.toThrow(DbConfigurationError);
    await expect(boundRedeemIfActive({ id: 'bad', teamId: 'bad' })).rejects.toThrow(
      DbConfigurationError
    );
    await expect(boundReleaseUsedById({ id: 'bad', teamId: 'bad' })).rejects.toThrow(
      DbConfigurationError
    );
    await expect(boundDeleteByTeam({ teamId: 'bad' })).rejects.toThrow(DbConfigurationError);
  });
});
