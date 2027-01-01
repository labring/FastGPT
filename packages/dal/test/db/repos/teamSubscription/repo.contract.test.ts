import { sql, type Kysely } from 'kysely';
import { Schema, Types, type Model } from 'mongoose';
import { ZodError } from 'zod';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError,
  hasDbErrorCode
} from '@fastgpt/dal/db/errors';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '../../../../db/mongo/query';
import {
  TeamSubscriptionCollectionName,
  teamSubscriptionMongoCollection,
  type TeamSubscriptionMongoDoc
} from '../../../../db/repos/teamSubscription/mongo/schema';
import {
  TEAM_SUBSCRIPTION_OCEANBASE_DDL,
  TeamSubscriptionTableName,
  type TeamSubscriptionDatabase
} from '../../../../db/repos/teamSubscription/oceanbase/table';
import { TeamSubscriptionRepoToken } from '@fastgpt/dal/db/repos/teamSubscription/repo';
import {
  type TeamPointDeduction,
  CreateTeamSubscriptionWriteSchema,
  TeamSubscriptionReadSchema,
  UpdateTeamSubscriptionWriteSchema
} from '@fastgpt/dal/db/repos/teamSubscription/repo.type';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertOceanBaseExplainEntries,
  createOceanBaseExplainCapture,
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  inspectMongoExplainResult,
  parseOceanBaseExplainPlan,
  type ContractBackendContext,
  type MongoTestHarness
} from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  StandardSubLevelEnum,
  SubModeEnum,
  SubTypeEnum
} from '@fastgpt/global/support/wallet/sub/constants';

const legacyTeamSubscriptionIndexes = [
  { key: { expiredTime: -1 as const, currentSubLevel: 1 as const } },
  { key: { startTime: -1 as const, _id: -1 as const } },
  { key: { teamId: 1 as const, type: 1 as const, expiredTime: -1 as const } },
  { key: { type: 1 as const, expiredTime: -1 as const, currentSubLevel: 1 as const } },
  {
    key: { teamId: 1 as const, type: 1 as const, currentSubLevel: 1 as const },
    options: {
      unique: true,
      partialFilterExpression: { type: SubTypeEnum.standard }
    }
  }
] as const;

it.each(['maxUploadFileSize', 'maxUploadFileCount'] as const)(
  'rejects fractional %s on subscription reads, creation and updates',
  (field) => {
    const data = { [field]: 1.5 };
    expect(() =>
      TeamSubscriptionReadSchema.parse({
        _id: createEntityId(),
        teamId: createEntityId(),
        type: SubTypeEnum.standard,
        ...data
      })
    ).toThrow(field);
    expect(() => UpdateTeamSubscriptionWriteSchema.parse(data)).toThrow(field);
    expect(() =>
      CreateTeamSubscriptionWriteSchema.parse({
        teamId: createEntityId(),
        type: SubTypeEnum.standard,
        expiredTime: new Date(),
        ...data
      })
    ).toThrow(field);
  }
);

describe.each(
  createContractBackends({
    mongoCollections: [teamSubscriptionMongoCollection],
    oceanBaseTables: [TeamSubscriptionTableName],
    oceanBaseDdls: [TEAM_SUBSCRIPTION_OCEANBASE_DDL]
  })
)('TeamSubscriptionRepository contract (%s backend)', (backend) => {
  const repo = injectRepo(TeamSubscriptionRepoToken);
  let ctx: ContractBackendContext;

  beforeAll(async () => {
    ctx = await backend.setup();
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  }, 60_000);

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('supports CRUD, partial unique index on standard plans, nullable/unset updates, and team reads', async () => {
    const teamA = createEntityId();
    const teamB = createEntityId();
    const now = Date.now();
    const startPast = new Date(now - 2 * 24 * 3600 * 1000);
    const expSoon = new Date(now + 5 * 24 * 3600 * 1000);
    const expLater = new Date(now + 30 * 24 * 3600 * 1000);
    const expPast = new Date(now - 24 * 3600 * 1000);

    // 1. 创建免费标准套餐 + 付费标准套餐 + 多个额外包（非 standard 不受部分唯一索引限制）
    const freePlan = await repo.create({
      data: {
        teamId: teamA,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.free,
        nextSubLevel: StandardSubLevelEnum.free,
        currentMode: SubModeEnum.month,
        nextMode: SubModeEnum.month,
        startTime: startPast,
        expiredTime: expLater,
        totalPoints: 100,
        surplusPoints: 100
      }
    });
    expect(freePlan.teamId).toBe(teamA);
    expect(freePlan.currentSubLevel).toBe(StandardSubLevelEnum.free);
    expect(await repo.hasPaidSubscription({ teamId: teamA })).toBe(false);

    // 同一团队重复创建同等级标准套餐必须触发 DbUniqueConflictError
    await expect(
      repo.create({
        data: {
          teamId: teamA,
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.free,
          expiredTime: expLater
        }
      })
    ).rejects.toThrow(DbUniqueConflictError);

    // 同一团队两条缺失 currentSubLevel 的 standard 套餐同样必须触发唯一冲突
    const noLevelTeam = createEntityId();
    await repo.create({
      data: {
        teamId: noLevelTeam,
        type: SubTypeEnum.standard,
        expiredTime: expLater
      }
    });
    await expect(
      repo.create({
        data: {
          teamId: noLevelTeam,
          type: SubTypeEnum.standard,
          expiredTime: expLater
        }
      })
    ).rejects.toThrow(DbUniqueConflictError);

    const basicPlan = await repo.create({
      data: {
        teamId: teamA,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.basic,
        startTime: startPast,
        expiredTime: expSoon,
        totalPoints: 2000,
        surplusPoints: 1500,
        maxTeamMember: 10,
        canHideShareBrandOverride: true,
        enableSandbox: true
      }
    });
    const extraPoints1 = await repo.create({
      data: {
        teamId: teamA,
        type: SubTypeEnum.extraPoints,
        startTime: startPast,
        expiredTime: expSoon,
        totalPoints: 500,
        surplusPoints: 500
      }
    });
    const extraPoints2 = await repo.create({
      data: {
        teamId: teamA,
        type: SubTypeEnum.extraPoints,
        startTime: startPast,
        expiredTime: expLater,
        totalPoints: 800,
        surplusPoints: 800
      }
    });
    const extraDataset = await repo.create({
      data: {
        teamId: teamA,
        type: SubTypeEnum.extraDatasetSize,
        startTime: startPast,
        expiredTime: expPast,
        currentExtraDatasetSize: 1000
      }
    });

    expect(await repo.hasPaidSubscription({ teamId: teamA })).toBe(true);
    expect(await repo.hasPaidSubscription({ teamId: teamB })).toBe(false);
    expect(await repo.hasPaidSubscription({ teamId: 'invalid-id' })).toBe(false);

    // 2. findById / findByTeamAndStandardLevel（含 excludeId）/ listByTeam
    expect(await repo.findById({ id: 'invalid-id' })).toBeNull();
    expect((await repo.findById({ id: basicPlan._id }))?._id).toBe(basicPlan._id);
    expect(
      (
        await repo.findByTeamAndStandardLevel({
          teamId: teamA,
          level: StandardSubLevelEnum.basic
        })
      )?._id
    ).toBe(basicPlan._id);
    expect(
      await repo.findByTeamAndStandardLevel({
        teamId: teamA,
        level: StandardSubLevelEnum.basic,
        excludeId: basicPlan._id
      })
    ).toBeNull();
    expect(
      await repo.findByTeamAndStandardLevel({
        teamId: 'invalid-id',
        level: StandardSubLevelEnum.basic
      })
    ).toBeNull();

    const ascPlans = await repo.listByTeam({ teamId: teamA, sortByExpiredTime: 'asc' });
    expect(ascPlans.map((p) => p._id)).toEqual([
      extraDataset._id,
      basicPlan._id,
      extraPoints1._id,
      freePlan._id,
      extraPoints2._id
    ]);

    const activeStandard = await repo.listByTeam({
      teamId: teamA,
      type: SubTypeEnum.standard,
      activeAfter: new Date(now + 10 * 24 * 3600 * 1000),
      useReadReplica: false
    });
    expect(activeStandard.map((p) => p._id)).toEqual([freePlan._id]);
    expect(await repo.listByTeam({ teamId: 'invalid-id' })).toEqual([]);

    // 3. updateById：数值覆盖显式写 null，布尔覆盖显式 $unset 移除键，未传字段保持原值
    expect(await repo.updateById({ id: 'invalid-id', data: { surplusPoints: 1 } })).toBe(false);
    expect(await repo.updateById({ id: basicPlan._id, data: {} })).toBe(false);

    const updated = await repo.updateById({
      id: basicPlan._id,
      data: {
        maxTeamMember: null,
        canHideShareBrandOverride: null,
        enableSandbox: false,
        surplusPoints: 1400.5
      }
    });
    expect(updated).toBe(true);

    const afterUpdate = await repo.findById({ id: basicPlan._id });
    if (ctx.dialect === 'mongo') {
      // 13 个数值配额覆盖字段在 MongoDB 保留显式 null 与原本缺失的区分
      expect(afterUpdate?.maxTeamMember).toBeNull();
      expect(Object.hasOwn(afterUpdate!, 'maxTeamMember')).toBe(true);
    } else {
      // OceanBase 方案 A 两态边界：显式写 null 落 SQL NULL，读侧统一归约为 undefined
      expect(afterUpdate?.maxTeamMember).toBeUndefined();
      expect(Object.hasOwn(afterUpdate!, 'maxTeamMember')).toBe(false);
    }
    expect(Object.hasOwn(afterUpdate!, 'maxApp')).toBe(false);
    expect(afterUpdate).not.toHaveProperty('canHideShareBrandOverride');
    expect(afterUpdate?.enableSandbox).toBe(false);
    expect(afterUpdate?.surplusPoints).toBe(1400.5);
    expect(afterUpdate?.totalPoints).toBe(2000);

    // 将 basic 改为与 free 冲突时抛出 DbUniqueConflictError
    await expect(
      repo.updateById({
        id: basicPlan._id,
        data: { currentSubLevel: StandardSubLevelEnum.free }
      })
    ).rejects.toThrow(DbUniqueConflictError);

    // 4. deleteByTeamAndStandardLevel & deleteByTeam
    expect(
      await repo.deleteByTeamAndStandardLevel({
        teamId: teamA,
        level: StandardSubLevelEnum.basic
      })
    ).toBe(1);
    expect(
      await repo.deleteByTeamAndStandardLevel({
        teamId: 'invalid',
        level: StandardSubLevelEnum.free
      })
    ).toBe(0);
    expect(await repo.deleteByTeam({ teamId: 'invalid' })).toBe(0);
    expect(await repo.deleteByTeam({ teamId: teamA })).toBe(4);
    expect(await repo.listByTeam({ teamId: teamA })).toEqual([]);
  });

  it('atomically deducts points from earliest-expiring available plan and falls back to standard level', async () => {
    const teamId = createEntityId();
    const now = Date.now();
    const t1 = new Date(now + 2 * 24 * 3600 * 1000);
    const t2 = new Date(now + 10 * 24 * 3600 * 1000);
    const t3 = new Date(now + 30 * 24 * 3600 * 1000);

    const extraDataset = await repo.create({
      data: {
        teamId,
        type: SubTypeEnum.extraDatasetSize,
        expiredTime: new Date(now + 1000),
        currentExtraDatasetSize: 500
      }
    });
    const earliestExtra = await repo.create({
      data: {
        teamId,
        type: SubTypeEnum.extraPoints,
        expiredTime: t1,
        totalPoints: 200,
        surplusPoints: 100
      }
    });
    const paidStandard = await repo.create({
      data: {
        teamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.basic,
        expiredTime: t2,
        totalPoints: 1000,
        surplusPoints: 50
      }
    });
    const freeStandard = await repo.create({
      data: {
        teamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.free,
        expiredTime: t3,
        totalPoints: 100,
        surplusPoints: -10
      }
    });

    const standardPlanIds = [paidStandard._id, freeStandard._id];
    // 1. 先扣最早到期的 extraPoints（忽略更早的 extraDatasetSize）
    expect(
      await repo.incrementEarliestAvailablePoints({ teamId, standardPlanIds, delta: -150 })
    ).toBe(true);
    expect((await repo.findById({ id: earliestExtra._id }))?.surplusPoints).toBe(-50);
    expect((await repo.findById({ id: paidStandard._id }))?.surplusPoints).toBe(50);
    expect((await repo.findById({ id: extraDataset._id }))?.surplusPoints).toBeUndefined();

    // 2. earliestExtra 已为负，自动命中下一个最早到期的 paidStandard（surplusPoints >= 0）
    expect(
      await repo.incrementEarliestAvailablePoints({ teamId, standardPlanIds, delta: -60 })
    ).toBe(true);
    expect((await repo.findById({ id: paidStandard._id }))?.surplusPoints).toBe(-10);

    // 3. 所有可用套餐均已为负，返回 false，调用方回退扣免费套餐
    expect(
      await repo.incrementEarliestAvailablePoints({ teamId, standardPlanIds, delta: -20 })
    ).toBe(false);
    expect(
      await repo.incrementStandardPlanPoints({
        teamId,
        id: freeStandard._id,
        delta: -20
      })
    ).toBe(true);
    expect((await repo.findById({ id: freeStandard._id }))?.surplusPoints).toBe(-30);

    // 4. 即使订阅 ID 有效，其他团队也不能用它兜底记账。
    expect(
      await repo.incrementStandardPlanPoints({
        teamId: createEntityId(),
        id: freeStandard._id,
        delta: -20
      })
    ).toBe(false);
    // 5. 非法 teamId 返回 false
    expect(
      await repo.incrementEarliestAvailablePoints({
        teamId: 'bad-id',
        standardPlanIds,
        delta: -10
      })
    ).toBe(false);
    expect(
      await repo.incrementStandardPlanPoints({
        teamId: 'bad-id',
        id: freeStandard._id,
        delta: -10
      })
    ).toBe(false);

    // 6. 真并发扣费无超扣：6 个并发 -40 请求争抢 [100, 50] 两条套餐，必恰好 5 次成功、1 次失败、零丢更新
    const concTeamId = createEntityId();
    const concExtra = await repo.create({
      data: {
        teamId: concTeamId,
        type: SubTypeEnum.extraPoints,
        expiredTime: new Date(now + 2 * 24 * 3600 * 1000),
        totalPoints: 100,
        surplusPoints: 100
      }
    });
    const concStandard = await repo.create({
      data: {
        teamId: concTeamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.basic,
        expiredTime: new Date(now + 10 * 24 * 3600 * 1000),
        totalPoints: 50,
        surplusPoints: 50
      }
    });

    const concResults = await Promise.all(
      Array.from({ length: 6 }, () =>
        repo.incrementEarliestAvailablePoints({
          teamId: concTeamId,
          standardPlanIds: [concStandard._id],
          delta: -40
        })
      )
    );
    expect(concResults.filter(Boolean)).toHaveLength(5);
    expect(concResults.filter((r) => !r)).toHaveLength(1);
    expect((await repo.findById({ id: concExtra._id }))?.surplusPoints).toBe(-20);
    expect((await repo.findById({ id: concStandard._id }))?.surplusPoints).toBe(-30);
  });

  it('supports admin pagination, cron queries/deletes, expire-soon, free-account, multi-active aggregate, and chunked retention queries', async () => {
    const team1 = createEntityId();
    const team2 = createEntityId();
    const team3 = createEntityId();
    const now = Date.now();
    const past10d = new Date(now - 10 * 24 * 3600 * 1000);
    const past2d = new Date(now - 2 * 24 * 3600 * 1000);
    const future2d = new Date(now + 2 * 24 * 3600 * 1000);
    const future5d = new Date(now + 5 * 24 * 3600 * 1000);
    const future20d = new Date(now + 20 * 24 * 3600 * 1000);

    // team1: expired paid standard + expired extraPoints + expired extraDatasetSize + active free
    const t1ExpiredBasic = await repo.create({
      data: {
        teamId: team1,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.basic,
        startTime: new Date(now - 30 * 24 * 3600 * 1000),
        expiredTime: past2d,
        totalPoints: 1000,
        surplusPoints: 200,
        auditLogStoreDuration: 180,
        chatHistoryStoreDuration: 90
      }
    });
    await repo.create({
      data: {
        teamId: team1,
        type: SubTypeEnum.extraPoints,
        startTime: new Date(now - 20 * 24 * 3600 * 1000),
        expiredTime: past2d,
        totalPoints: 500,
        surplusPoints: 100
      }
    });
    await repo.create({
      data: {
        teamId: team1,
        type: SubTypeEnum.extraDatasetSize,
        startTime: new Date(now - 15 * 24 * 3600 * 1000),
        expiredTime: past2d,
        currentExtraDatasetSize: 300
      }
    });
    await repo.create({
      data: {
        teamId: team1,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.free,
        startTime: past10d,
        expiredTime: past2d,
        totalPoints: 100,
        surplusPoints: 100
      }
    });

    // team2: two active plans (paid standard expiring in 2d + extraPoints expiring in 5d)
    const t2Advanced = await repo.create({
      data: {
        teamId: team2,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.advanced,
        startTime: past2d,
        expiredTime: future2d,
        totalPoints: 5000,
        surplusPoints: 4000,
        auditLogStoreDuration: 365
      }
    });
    const t2ExtraPoints = await repo.create({
      data: {
        teamId: team2,
        type: SubTypeEnum.extraPoints,
        startTime: new Date(now - 1 * 24 * 3600 * 1000),
        expiredTime: future5d,
        totalPoints: 1000,
        surplusPoints: 600
      }
    });

    // team3: only one active free plan expiring in 20d
    const latestStartTime = new Date(now);
    const team3Plan = await repo.create({
      data: {
        teamId: team3,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.free,
        startTime: latestStartTime,
        expiredTime: future20d,
        totalPoints: 100,
        surplusPoints: 100
      }
    });
    const tiedLatestPlan = await repo.create({
      data: {
        teamId: createEntityId(),
        type: SubTypeEnum.extraPoints,
        startTime: latestStartTime,
        expiredTime: future20d,
        totalPoints: 10,
        surplusPoints: 10
      }
    });
    const nullStartPlan = await repo.create({
      data: {
        teamId: createEntityId(),
        type: SubTypeEnum.extraPoints,
        startTime: null,
        expiredTime: future20d,
        totalPoints: 10,
        surplusPoints: 10
      }
    });

    // 1. findAdminPage（按 startTime desc, _id desc 稳定分页；含精确总数、同值 ID 决胜与 NULL 行）
    const page1 = await repo.findAdminPage({ offset: 0, limit: 2 });
    expect(page1.total).toBe(9);
    expect(page1.list).toHaveLength(2);
    expect(page1.list.map((item) => item._id)).toEqual(
      [team3Plan._id, tiedLatestPlan._id].sort().reverse()
    );
    const lastPage = await repo.findAdminPage({ offset: 7, limit: 10 });
    expect(lastPage.total).toBe(9);
    expect(lastPage.list.map((item) => item._id)).toEqual([t1ExpiredBasic._id, nullStartPlan._id]);
    const team2Page = await repo.findAdminPage({ teamId: team2, offset: 0, limit: 10 });
    expect(team2Page.total).toBe(2);
    expect(await repo.findAdminPage({ teamId: 'bad-id' })).toEqual({ total: 0, list: [] });

    // 2. listTeamIdsWithMultipleActivePlans（仅 team2 有 >= 2 个未过期套餐）
    const multiActiveTeams = await repo.listTeamIdsWithMultipleActivePlans({
      activeAfter: new Date(now)
    });
    expect(multiActiveTeams).toEqual([team2]);
    if (ctx.dialect === 'mongo') {
      const read = async () => {
        const teams: string[] = [];
        let afterTeamId: string | undefined;
        do {
          const page = await repo.listReminderTeams!({
            activeAfter: new Date(now),
            afterTeamId,
            limit: 2
          });
          for (const item of page.items) {
            expect(item.notifyDataset).toBe(item.teamId === team2);
            teams.push(item.teamId);
          }
          afterTeamId = page.nextCursor;
        } while (afterTeamId);
        return teams;
      };
      const ids = await read();
      expect(ids).toContain(tiedLatestPlan.teamId);
      expect(ids).not.toContain(team1);
      expect(ids).toEqual([...new Set(ids)].sort());
      expect(await read()).toEqual(ids);
    }

    // 3. listExpiringSoon（未来 0~8 天内的非免费套餐）
    const expiringSoon = await repo.listExpiringSoon({
      startTime: new Date(now),
      endTime: new Date(now + 8 * 24 * 3600 * 1000),
      useReadReplica: true
    });
    expect(expiringSoon.map((item) => item._id).sort()).toEqual(
      [t2Advanced._id, t2ExtraPoints._id].sort()
    );

    // 4. listFreePlansExpiringBetween（仅命中 team1 的过期免费套餐）
    const freeExpiring = await repo.listFreePlansExpiringBetween({
      minExpiredTime: new Date(now - 5 * 24 * 3600 * 1000),
      maxExpiredTime: new Date(now),
      useReadReplica: true
    });
    expect(freeExpiring).toHaveLength(1);
    expect(freeExpiring[0].teamId).toBe(team1);

    // 5. listStandardPlanCandidates（验证 sort({ _id: -1 }) 与跨分片 CHUNK_SIZE + 1）
    const fillerTeamIds = Array.from({ length: DEFAULT_MONGO_INSERT_CHUNK_SIZE }, () =>
      createEntityId()
    );
    const auditRetention = await repo.listStandardPlanCandidates({
      teamIds: [team1, ...fillerTeamIds, team2, 'invalid-id'],
      durationField: 'auditLogStoreDuration'
    });
    const team1RetentionRows = auditRetention.filter((r) => r.teamId === team1);
    expect(team1RetentionRows).toHaveLength(2);
    // 同一团队按 _id 降序：后创建的 free 在前，先创建的 basic 在后（Map 构建时后者胜出，1:1 对齐旧逻辑）
    expect(team1RetentionRows[0].currentSubLevel).toBe(StandardSubLevelEnum.free);
    expect(team1RetentionRows[1].currentSubLevel).toBe(StandardSubLevelEnum.basic);
    expect(team1RetentionRows[1].duration).toBe(180);

    const chatRetention = await repo.listStandardPlanCandidates({
      teamIds: [team1],
      durationField: 'chatHistoryStoreDuration'
    });
    expect(chatRetention.find((r) => r._id === t1ExpiredBasic._id)?.duration).toBe(90);
    expect(
      await repo.listStandardPlanCandidates({
        teamIds: ['bad-id'],
        durationField: 'auditLogStoreDuration'
      })
    ).toEqual([]);

    // 6. listExpiredNonFreeStandardPlans & updateFirstStandardPlanByTeam
    const expiredNonFree = await repo.listExpiredNonFreeStandardPlans({ before: new Date(now) });
    expect(expiredNonFree.map((p) => p._id)).toEqual([t1ExpiredBasic._id]);
    expect(
      await repo.updateFirstStandardPlanByTeam({
        teamId: team2,
        data: { currentMode: SubModeEnum.year }
      })
    ).toBe(true);
    expect((await repo.findById({ id: t2Advanced._id }))?.currentMode).toBe(SubModeEnum.year);
    expect(
      await repo.updateFirstStandardPlanByTeam({
        teamId: 'bad-id',
        data: { currentMode: SubModeEnum.year }
      })
    ).toBe(false);
    expect(await repo.updateFirstStandardPlanByTeam({ teamId: team2, data: {} })).toBe(false);

    // 6b. resetExpiredFreePlanById 并发条件更新：仅匹配 expectedExpiredTime 的首个调用生效，避免覆盖扣费
    // （OceanBase 适配拆分至独立 PR，此处按能力探测执行）
    if (repo.resetExpiredFreePlanById) {
      const resetFreePlan = repo.resetExpiredFreePlanById.bind(repo);
      const concurrentTeam = createEntityId();
      const oldExpired = new Date('2026-10-01T00:00:00.000Z');
      const nextExpired = new Date('2026-12-01T00:00:00.000Z');
      const freeSub = await repo.create({
        data: {
          teamId: concurrentTeam,
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.free,
          startTime: new Date('2026-09-01T00:00:00.000Z'),
          expiredTime: oldExpired,
          totalPoints: 500,
          surplusPoints: 20
        }
      });
      // 空补丁必须返回 false，不能在同一周期反复发放积分
      expect(
        await resetFreePlan({
          id: freeSub._id,
          expectedExpiredTime: oldExpired,
          grantPoints: 500,
          data: {}
        })
      ).toBe(false);
      expect(
        await resetFreePlan({
          id: freeSub._id,
          expectedExpiredTime: oldExpired,
          grantPoints: 500,
          data: {}
        })
      ).toBe(false);
      const afterEmpty = await repo.findById({ id: freeSub._id });
      expect(afterEmpty?.surplusPoints).toBe(20);
      expect(afterEmpty?.expiredTime?.getTime()).toBe(oldExpired.getTime());

      expect(
        await resetFreePlan({
          id: freeSub._id,
          expectedExpiredTime: oldExpired,
          grantPoints: 500,
          data: { expiredTime: nextExpired, totalPoints: 500 }
        })
      ).toBe(true);
      // 同值写入与 updateById 保持双引擎一致（Mongo matchedCount / OceanBase matched-or-updated），均返回 true
      expect(
        await resetFreePlan({
          id: freeSub._id,
          expectedExpiredTime: nextExpired,
          grantPoints: 500,
          data: { expiredTime: nextExpired, totalPoints: 500 }
        })
      ).toBe(true);
      // 模拟正常重置后用户消费了 30 分，此时并发旧读再次尝试重置必须返回 false，不能把 470 改回 500
      await repo.updateById({ id: freeSub._id, data: { surplusPoints: 470 } });
      expect(
        await resetFreePlan({
          id: freeSub._id,
          expectedExpiredTime: oldExpired,
          grantPoints: 500,
          data: { expiredTime: nextExpired, totalPoints: 500 }
        })
      ).toBe(false);
      expect((await repo.findById({ id: freeSub._id }))?.surplusPoints).toBe(470);

      // 缺失 surplusPoints 的旧记录在重置前若发生透支扣费（-30），新周期不追扣上期超额
      const missingSurplusTeam = createEntityId();
      const missingSurplusSub = await repo.create({
        data: {
          teamId: missingSurplusTeam,
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.free,
          startTime: new Date('2026-09-01T00:00:00.000Z'),
          expiredTime: oldExpired,
          totalPoints: 500
        }
      });
      expect(
        await repo.incrementStandardPlanPoints({
          teamId: missingSurplusTeam,
          id: missingSurplusSub._id,
          delta: -30
        })
      ).toBe(true);
      expect(
        await resetFreePlan({
          id: missingSurplusSub._id,
          expectedExpiredTime: oldExpired,
          grantPoints: 500,
          data: { expiredTime: nextExpired, totalPoints: 500 }
        })
      ).toBe(true);
      expect((await repo.findById({ id: missingSurplusSub._id }))?.surplusPoints).toBe(500);

      // Mongo 历史 Decimal128('0.1') 与 Decimal128('-30') 余量均重置为新周期额度，不因 JS 浮点归一化失配
      if (ctx.dialect === 'mongo') {
        const decPosId = createEntityId();
        const decNegId = createEntityId();
        await ctx.insertRawRow({
          table: TeamSubscriptionCollectionName,
          row: {
            _id: new Types.ObjectId(decPosId),
            teamId: new Types.ObjectId(createEntityId()),
            type: SubTypeEnum.standard,
            currentSubLevel: StandardSubLevelEnum.free,
            startTime: new Date('2026-09-01T00:00:00.000Z'),
            expiredTime: oldExpired,
            totalPoints: 500,
            surplusPoints: Types.Decimal128.fromString('0.1')
          }
        });
        await ctx.insertRawRow({
          table: TeamSubscriptionCollectionName,
          row: {
            _id: new Types.ObjectId(decNegId),
            teamId: new Types.ObjectId(createEntityId()),
            type: SubTypeEnum.standard,
            currentSubLevel: StandardSubLevelEnum.free,
            startTime: new Date('2026-09-01T00:00:00.000Z'),
            expiredTime: oldExpired,
            totalPoints: 500,
            surplusPoints: Types.Decimal128.fromString('-30')
          }
        });
        expect(
          await resetFreePlan({
            id: decPosId,
            expectedExpiredTime: oldExpired,
            grantPoints: 500,
            data: { expiredTime: nextExpired, totalPoints: 500 }
          })
        ).toBe(true);
        expect((await repo.findById({ id: decPosId }))?.surplusPoints).toBe(500);

        expect(
          await resetFreePlan({
            id: decNegId,
            expectedExpiredTime: oldExpired,
            grantPoints: 500,
            data: { expiredTime: nextExpired, totalPoints: 500 }
          })
        ).toBe(true);
        expect((await repo.findById({ id: decNegId }))?.surplusPoints).toBe(500);
      }

      expect(
        await resetFreePlan({
          id: 'bad-id',
          expectedExpiredTime: oldExpired,
          grantPoints: 500,
          data: { expiredTime: nextExpired }
        })
      ).toBe(false);
    }

    // 7. listExpiredForTrack & deleteExpiredByTypes & deleteExpiredStandardByLevels
    const paidLevels = [
      StandardSubLevelEnum.experience,
      StandardSubLevelEnum.team,
      StandardSubLevelEnum.enterprise,
      StandardSubLevelEnum.custom,
      StandardSubLevelEnum.basic,
      StandardSubLevelEnum.advanced
    ] as const;
    const trackRows = await repo.listExpiredForTrack({
      before: new Date(now),
      standardLevels: paidLevels
    });
    // 包含 expired extraPoints 与 expired basic，不包含 extraDatasetSize 与 free
    expect(trackRows).toHaveLength(2);
    expect(trackRows.map((r) => r.type).sort()).toEqual([
      SubTypeEnum.extraPoints,
      SubTypeEnum.standard
    ]);

    expect(await repo.deleteExpiredByTypes({ types: [], before: new Date(now) })).toBe(0);
    expect(await repo.deleteExpiredStandardByLevels({ levels: [], before: new Date(now) })).toBe(0);
    expect(
      await repo.deleteExpiredByTypes({
        types: [SubTypeEnum.extraDatasetSize, SubTypeEnum.extraPoints],
        before: new Date(now)
      })
    ).toBe(2);
    expect(
      await repo.deleteExpiredStandardByLevels({
        levels: paidLevels,
        before: new Date(now)
      })
    ).toBe(1);

    // 免费套餐保留未删除
    expect(
      await repo.findByTeamAndStandardLevel({
        teamId: team1,
        level: StandardSubLevelEnum.free
      })
    ).not.toBeNull();
  });

  it('preserves legacy Infinity/fractional/Decimal128/unknown-mode rows and isolates corrupted rows across wide and narrow views', async () => {
    const teamId = createEntityId();
    const now = Date.now();
    const startTime = new Date(now - 3600 * 1000);
    const future = new Date(now + 10 * 24 * 3600 * 1000);
    const past = new Date(now - 3600 * 1000);

    const legacyInfinityId = new Types.ObjectId();
    const legacyDecimalId = new Types.ObjectId();
    const corruptedRowId = new Types.ObjectId();
    const dirtyUnrelatedFieldId = new Types.ObjectId();

    if (ctx.dialect === 'mongo') {
      // 1. 历史无限值 + 整数上传限额 + 未知枚举 currentMode/nextSubLevel + null 可选字段
      await ctx.insertRawRow({
        table: TeamSubscriptionCollectionName,
        row: {
          _id: legacyInfinityId,
          teamId: new Types.ObjectId(teamId),
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.basic,
          currentMode: 'legacy-quarter',
          nextMode: null,
          nextSubLevel: 'removed-tier',
          startTime,
          expiredTime: future,
          totalPoints: Infinity,
          surplusPoints: Infinity,
          maxDatasetSize: Infinity,
          maxUploadFileSize: 2,
          maxUploadFileCount: 3,
          maxTeamMember: null,
          canHideShareBrandOverride: null
        }
      });

      // 2. BSON Decimal128 数值字段
      await ctx.insertRawRow({
        table: TeamSubscriptionCollectionName,
        row: {
          _id: legacyDecimalId,
          teamId: new Types.ObjectId(teamId),
          type: SubTypeEnum.extraPoints,
          startTime,
          expiredTime: future,
          totalPoints: Types.Decimal128.fromString('1000.25'),
          surplusPoints: Types.Decimal128.fromString('750.125')
        }
      });

      // 3. 损坏文档：expiredTime 为字符串（非 BSON Date）
      await ctx.insertRawRow({
        table: TeamSubscriptionCollectionName,
        row: {
          _id: corruptedRowId,
          teamId: new Types.ObjectId(teamId),
          type: SubTypeEnum.extraPoints,
          startTime,
          expiredTime: '2099-01-01T00:00:00.000Z',
          totalPoints: 500,
          surplusPoints: 500
        }
      });

      // 4. 窄投影隔离：无关字段 chatHistoryStoreDuration 损坏为字符串时，
      //    auditLogStoreDuration 窄查询与过期埋点窄查询、原子积分扣减均不得受阻断。
      await ctx.insertRawRow({
        table: TeamSubscriptionCollectionName,
        row: {
          _id: dirtyUnrelatedFieldId,
          teamId: new Types.ObjectId(teamId),
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.advanced,
          startTime,
          expiredTime: past,
          totalPoints: 200,
          surplusPoints: 100,
          auditLogStoreDuration: 360,
          chatHistoryStoreDuration: 'corrupted-string'
        }
      });

      const infinityDoc = await repo.findById({ id: legacyInfinityId.toHexString() });
      expect(infinityDoc).toMatchObject({
        _id: legacyInfinityId.toHexString(),
        totalPoints: Infinity,
        surplusPoints: Infinity,
        maxDatasetSize: Infinity,
        maxUploadFileSize: 2,
        maxUploadFileCount: 3,
        maxTeamMember: null
      });
      expect(infinityDoc).not.toHaveProperty('currentMode');
      expect(infinityDoc).not.toHaveProperty('nextMode');
      expect(infinityDoc?.nextSubLevel).toBe('unknown');
      expect(Object.hasOwn(infinityDoc!, 'maxTeamMember')).toBe(true);
      expect(Object.hasOwn(infinityDoc!, 'maxApp')).toBe(false);
      expect(infinityDoc).not.toHaveProperty('canHideShareBrandOverride');
    } else {
      // OceanBase: 整数上传限额 + 未知枚举 currentMode/nextSubLevel + SQL NULL 读侧统一输出 undefined
      await ctx.insertRawRow({
        table: TeamSubscriptionTableName,
        row: {
          _id: legacyInfinityId.toHexString(),
          team_id: teamId,
          type: SubTypeEnum.standard,
          current_sub_level: StandardSubLevelEnum.basic,
          standard_sub_level: StandardSubLevelEnum.basic,
          current_mode: 'legacy-quarter',
          next_mode: null,
          next_sub_level: 'removed-tier',
          start_time: startTime,
          expired_time: future,
          max_upload_file_size: 2,
          max_upload_file_count: 3,
          max_team_member: null
        }
      });
      await ctx.insertRawRow({
        table: TeamSubscriptionTableName,
        row: {
          _id: legacyDecimalId.toHexString(),
          team_id: teamId,
          type: SubTypeEnum.extraPoints,
          start_time: startTime,
          expired_time: future,
          total_points: 1000.25,
          surplus_points: 750.125
        }
      });
      await ctx.insertRawRow({
        table: TeamSubscriptionTableName,
        row: {
          _id: corruptedRowId.toHexString(),
          team_id: teamId,
          type: 'corrupted-sub-type',
          start_time: startTime,
          expired_time: future,
          total_points: 500,
          surplus_points: 500
        }
      });
      await ctx.insertRawRow({
        table: TeamSubscriptionTableName,
        row: {
          _id: dirtyUnrelatedFieldId.toHexString(),
          team_id: teamId,
          type: SubTypeEnum.standard,
          current_sub_level: StandardSubLevelEnum.advanced,
          standard_sub_level: StandardSubLevelEnum.advanced,
          start_time: startTime,
          expired_time: past,
          total_points: 200,
          surplus_points: 100,
          audit_log_store_duration: 360,
          chat_history_store_duration: -1
        }
      });

      const standardDoc = await repo.findById({ id: legacyInfinityId.toHexString() });
      expect(standardDoc).toMatchObject({
        _id: legacyInfinityId.toHexString(),
        maxUploadFileSize: 2,
        maxUploadFileCount: 3
      });
      expect(standardDoc?.maxTeamMember).toBeUndefined();
      expect(Object.hasOwn(standardDoc!, 'maxTeamMember')).toBe(false);
      expect(standardDoc).not.toHaveProperty('currentMode');
      expect(standardDoc).not.toHaveProperty('nextMode');
      expect(standardDoc?.nextSubLevel).toBe('unknown');
      expect(Object.hasOwn(standardDoc!, 'maxApp')).toBe(false);
      expect(standardDoc).not.toHaveProperty('canHideShareBrandOverride');
    }

    const decimalDoc = await repo.findById({ id: legacyDecimalId.toHexString() });
    expect(decimalDoc?.totalPoints).toBe(1000.25);
    expect(decimalDoc?.surplusPoints).toBe(750.125);

    // findById 对损坏记录走 Fail-Fast 抛 DbRecordCorruptedError
    await expect(repo.findById({ id: corruptedRowId.toHexString() })).rejects.toThrow(
      DbRecordCorruptedError
    );

    // 权益计算不能把不完整的列表当作真实套餐集合；管理端分页仍隔离损坏记录。
    await expect(repo.listByTeam({ teamId })).rejects.toThrow(DbRecordCorruptedError);
    const page = await repo.findAdminPage({ teamId });
    const expectedAdminIds =
      ctx.dialect === 'mongo'
        ? [legacyInfinityId.toHexString(), legacyDecimalId.toHexString()].sort()
        : [
            legacyInfinityId.toHexString(),
            legacyDecimalId.toHexString(),
            dirtyUnrelatedFieldId.toHexString()
          ].sort();
    expect(page.list.map((r) => r._id).sort()).toEqual(expectedAdminIds);

    const futureTeamId = createEntityId();
    const futurePlan = {
      teamId: futureTeamId,
      type: SubTypeEnum.standard,
      currentSubLevel: 'future-tier',
      startTime,
      expiredTime: future
    };
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamSubscriptionCollectionName,
            row: {
              ...futurePlan,
              teamId: new Types.ObjectId(futureTeamId),
              maxApp: '0',
              maxDataset: '12'
            }
          }
        : {
            table: TeamSubscriptionTableName,
            row: {
              _id: createEntityId(),
              team_id: futureTeamId,
              type: SubTypeEnum.standard,
              current_sub_level: 'future-tier',
              standard_sub_level: 'future-tier',
              start_time: startTime,
              expired_time: future,
              max_app: 0,
              max_dataset: 12
            }
          }
    );
    expect(await repo.listByTeam({ teamId: futureTeamId })).toMatchObject([
      { currentSubLevel: 'unknown', maxApp: 0, maxDataset: 12 }
    ]);
    expect(CreateTeamSubscriptionWriteSchema.safeParse(futurePlan).success).toBe(false);
    expect(
      CreateTeamSubscriptionWriteSchema.safeParse({ ...futurePlan, currentSubLevel: 'unknown' })
        .success
    ).toBe(false);

    // 5. 存量缺省 currentSubLevel 但携带自定义保留天数的标准订阅，保留期窄投影不得丢行
    const missingLevelTeamId = createEntityId();
    const missingLevelSubId = new Types.ObjectId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamSubscriptionCollectionName,
            row: {
              _id: missingLevelSubId,
              teamId: new Types.ObjectId(missingLevelTeamId),
              type: SubTypeEnum.standard,
              startTime,
              expiredTime: future,
              chatHistoryStoreDuration: 365,
              auditLogStoreDuration: 180
            }
          }
        : {
            table: TeamSubscriptionTableName,
            row: {
              _id: missingLevelSubId.toHexString(),
              team_id: missingLevelTeamId,
              type: SubTypeEnum.standard,
              standard_sub_level: '',
              start_time: startTime,
              expired_time: future,
              chat_history_store_duration: 365,
              audit_log_store_duration: 180
            }
          }
    );

    const missingLevelChatRows = await repo.listStandardPlanCandidates({
      teamIds: [missingLevelTeamId],
      durationField: 'chatHistoryStoreDuration'
    });
    expect(missingLevelChatRows).toEqual([
      {
        _id: missingLevelSubId.toHexString(),
        teamId: missingLevelTeamId,
        type: SubTypeEnum.standard,
        startTime,
        expiredTime: future,
        duration: 365
      }
    ]);
    expect(Object.hasOwn(missingLevelChatRows[0]!, 'currentSubLevel')).toBe(false);

    const missingLevelAuditRows = await repo.listStandardPlanCandidates({
      teamIds: [missingLevelTeamId],
      durationField: 'auditLogStoreDuration'
    });
    expect(missingLevelAuditRows).toEqual([
      {
        _id: missingLevelSubId.toHexString(),
        teamId: missingLevelTeamId,
        type: SubTypeEnum.standard,
        startTime,
        expiredTime: future,
        duration: 180
      }
    ]);

    // 窄投影查询与写后窄视图扣费不受无关损坏字段影响
    const auditRows = await repo.listStandardPlanCandidates({
      teamIds: [teamId],
      durationField: 'auditLogStoreDuration'
    });
    expect(auditRows.find((r) => r._id === dirtyUnrelatedFieldId.toHexString())?.duration).toBe(
      360
    );

    const invalidChatCandidates = await repo.listStandardPlanCandidates({
      teamIds: [teamId],
      durationField: 'chatHistoryStoreDuration'
    });
    expect(
      invalidChatCandidates.find((r) => r._id === dirtyUnrelatedFieldId.toHexString())
        ?.invalidRetention
    ).toBe(true);

    const trackRows = await repo.listExpiredForTrack({
      before: new Date(now),
      standardLevels: [StandardSubLevelEnum.advanced]
    });
    expect(trackRows.map((r) => r._id)).toEqual([dirtyUnrelatedFieldId.toHexString()]);

    // 原子扣减最早到期成功且不被坏字段阻断
    expect(
      await repo.incrementEarliestAvailablePoints({
        teamId,
        standardPlanIds: [dirtyUnrelatedFieldId.toHexString()],
        delta: -25
      })
    ).toBe(true);

    // 6. 存量可空 startTime（null 与缺失）及积分三态（null / 缺失 undefined / 0）在全量与窄投影中均 1:1 保留且不丢行
    const nullableCompatTeamId = createEntityId();
    const nullStartCreated = await repo.create({
      data: {
        teamId: nullableCompatTeamId,
        type: SubTypeEnum.extraPoints,
        startTime: null,
        expiredTime: future,
        totalPoints: 100,
        surplusPoints: 100
      }
    });
    expect(nullStartCreated.startTime).toBeNull();
    expect(Object.hasOwn(nullStartCreated, 'startTime')).toBe(true);

    const defaultStartCreated = await repo.create({
      data: {
        teamId: nullableCompatTeamId,
        type: SubTypeEnum.extraPoints,
        expiredTime: future,
        totalPoints: 20,
        surplusPoints: 20
      }
    });
    expect(defaultStartCreated.startTime).toBeInstanceOf(Date);
    expect(
      await repo.updateById({
        id: defaultStartCreated._id,
        data: { startTime: null }
      })
    ).toBe(true);
    const updatedNullStart = await repo.findById({ id: defaultStartCreated._id });
    expect(updatedNullStart?.startTime).toBeNull();
    expect(Object.hasOwn(updatedNullStart!, 'startTime')).toBe(true);

    const missingStartExpiredId = new Types.ObjectId();
    const nullPointsPlanId = new Types.ObjectId();
    const missingPointsPlanId = new Types.ObjectId();
    const zeroPointsPlanId = new Types.ObjectId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamSubscriptionCollectionName,
            row: {
              _id: missingStartExpiredId,
              teamId: new Types.ObjectId(nullableCompatTeamId),
              type: SubTypeEnum.extraPoints,
              expiredTime: past,
              totalPoints: 50,
              surplusPoints: 10
            }
          }
        : {
            table: TeamSubscriptionTableName,
            row: {
              _id: missingStartExpiredId.toHexString(),
              team_id: nullableCompatTeamId,
              type: SubTypeEnum.extraPoints,
              expired_time: past,
              total_points: 50,
              surplus_points: 10
            }
          }
    );
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamSubscriptionCollectionName,
            row: {
              _id: nullPointsPlanId,
              teamId: new Types.ObjectId(nullableCompatTeamId),
              type: SubTypeEnum.standard,
              currentSubLevel: StandardSubLevelEnum.basic,
              startTime: null,
              expiredTime: future,
              totalPoints: null,
              surplusPoints: null
            }
          }
        : {
            table: TeamSubscriptionTableName,
            row: {
              _id: nullPointsPlanId.toHexString(),
              team_id: nullableCompatTeamId,
              type: SubTypeEnum.standard,
              current_sub_level: StandardSubLevelEnum.basic,
              standard_sub_level: StandardSubLevelEnum.basic,
              start_time: null,
              expired_time: future,
              total_points: null,
              surplus_points: null
            }
          }
    );
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamSubscriptionCollectionName,
            row: {
              _id: missingPointsPlanId,
              teamId: new Types.ObjectId(nullableCompatTeamId),
              type: SubTypeEnum.standard,
              currentSubLevel: StandardSubLevelEnum.advanced,
              startTime,
              expiredTime: future
            }
          }
        : {
            table: TeamSubscriptionTableName,
            row: {
              _id: missingPointsPlanId.toHexString(),
              team_id: nullableCompatTeamId,
              type: SubTypeEnum.standard,
              current_sub_level: StandardSubLevelEnum.advanced,
              standard_sub_level: StandardSubLevelEnum.advanced,
              start_time: startTime,
              expired_time: future
            }
          }
    );
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamSubscriptionCollectionName,
            row: {
              _id: zeroPointsPlanId,
              teamId: new Types.ObjectId(nullableCompatTeamId),
              type: SubTypeEnum.standard,
              currentSubLevel: StandardSubLevelEnum.free,
              startTime,
              expiredTime: future,
              totalPoints: 0,
              surplusPoints: 0
            }
          }
        : {
            table: TeamSubscriptionTableName,
            row: {
              _id: zeroPointsPlanId.toHexString(),
              team_id: nullableCompatTeamId,
              type: SubTypeEnum.standard,
              current_sub_level: StandardSubLevelEnum.free,
              standard_sub_level: StandardSubLevelEnum.free,
              start_time: startTime,
              expired_time: future,
              total_points: 0,
              surplus_points: 0
            }
          }
    );

    const compatList = await repo.listByTeam({ teamId: nullableCompatTeamId });
    expect(compatList).toHaveLength(6);

    const missingStartRow = compatList.find((r) => r._id === missingStartExpiredId.toHexString());
    expect(missingStartRow).toBeDefined();
    if (ctx.dialect === 'mongo') {
      expect(Object.hasOwn(missingStartRow!, 'startTime')).toBe(false);
    } else {
      // OceanBase 两态边界（Date | null）：物理 NULL 统一读为 null，保留清空语义。
      expect(missingStartRow?.startTime).toBeNull();
      expect(Object.hasOwn(missingStartRow!, 'startTime')).toBe(true);
    }

    const nullPointsRow = await repo.findById({ id: nullPointsPlanId.toHexString() });
    expect(nullPointsRow?.startTime).toBeNull();
    expect(Object.hasOwn(nullPointsRow!, 'startTime')).toBe(true);
    if (ctx.dialect === 'mongo') {
      expect(nullPointsRow?.totalPoints).toBeNull();
      expect(Object.hasOwn(nullPointsRow!, 'totalPoints')).toBe(true);
      expect(nullPointsRow?.surplusPoints).toBeNull();
      expect(Object.hasOwn(nullPointsRow!, 'surplusPoints')).toBe(true);
    } else {
      expect(nullPointsRow?.totalPoints).toBeUndefined();
      expect(Object.hasOwn(nullPointsRow!, 'totalPoints')).toBe(false);
      expect(nullPointsRow?.surplusPoints).toBeUndefined();
      expect(Object.hasOwn(nullPointsRow!, 'surplusPoints')).toBe(false);
    }

    const missingPointsRow = await repo.findById({ id: missingPointsPlanId.toHexString() });
    expect(Object.hasOwn(missingPointsRow!, 'totalPoints')).toBe(false);
    expect(Object.hasOwn(missingPointsRow!, 'surplusPoints')).toBe(false);

    const zeroPointsRow = await repo.findById({ id: zeroPointsPlanId.toHexString() });
    expect(zeroPointsRow?.totalPoints).toBe(0);
    expect(zeroPointsRow?.surplusPoints).toBe(0);

    // 过期埋点窄投影同样保留无 startTime / startTime: null 的历史积分包
    const expiredNullStartTracks = await repo.listExpiredForTrack({
      before: new Date(now),
      standardLevels: [StandardSubLevelEnum.basic]
    });
    const trackedMissingStart = expiredNullStartTracks.find(
      (r) => r._id === missingStartExpiredId.toHexString()
    );
    expect(trackedMissingStart).toBeDefined();
    if (ctx.dialect === 'mongo') {
      expect(Object.hasOwn(trackedMissingStart!, 'startTime')).toBe(false);
    } else {
      expect(trackedMissingStart?.startTime).toBeNull();
      expect(Object.hasOwn(trackedMissingStart!, 'startTime')).toBe(true);
    }

    // 标准套餐候选窄投影（含/不含 durationField 两条分支）同样保留 startTime: null
    const nullStartCandidates = await repo.listStandardPlanCandidates({
      teamIds: [nullableCompatTeamId]
    });
    const nullStartCandidate = nullStartCandidates.find(
      (r) => r._id === nullPointsPlanId.toHexString()
    );
    expect(nullStartCandidate?.startTime).toBeNull();
    expect(Object.hasOwn(nullStartCandidate!, 'startTime')).toBe(true);

    const nullStartRetentionCandidates = await repo.listStandardPlanCandidates({
      teamIds: [nullableCompatTeamId],
      durationField: 'auditLogStoreDuration'
    });
    const nullStartRetentionCandidate = nullStartRetentionCandidates.find(
      (r) => r._id === nullPointsPlanId.toHexString()
    );
    expect(nullStartRetentionCandidate?.startTime).toBeNull();
    expect(Object.hasOwn(nullStartRetentionCandidate!, 'startTime')).toBe(true);

    // 7. 存量可空/缺失 expiredTime
    expect(
      CreateTeamSubscriptionWriteSchema.safeParse({
        teamId: nullableCompatTeamId,
        type: SubTypeEnum.extraPoints,
        expiredTime: null,
        totalPoints: 100,
        surplusPoints: 100
      }).success
    ).toBe(false);
    expect(
      CreateTeamSubscriptionWriteSchema.safeParse({
        teamId: nullableCompatTeamId,
        type: SubTypeEnum.extraPoints,
        totalPoints: 100,
        surplusPoints: 100
      }).success
    ).toBe(false);
    await expect(
      repo.create({
        data: JSON.parse(
          JSON.stringify({
            teamId: nullableCompatTeamId,
            type: SubTypeEnum.extraPoints,
            expiredTime: null,
            totalPoints: 100,
            surplusPoints: 100
          })
        )
      })
    ).rejects.toThrow(ZodError);

    expect(
      await repo.updateById({
        id: defaultStartCreated._id,
        data: { expiredTime: null }
      })
    ).toBe(true);
    const nullExpiredRow = await repo.findById({ id: defaultStartCreated._id });
    if (ctx.dialect === 'mongo') {
      expect(nullExpiredRow?.expiredTime).toBeNull();
      expect(Object.hasOwn(nullExpiredRow!, 'expiredTime')).toBe(true);
    } else {
      expect(nullExpiredRow?.expiredTime).toBeUndefined();
      expect(Object.hasOwn(nullExpiredRow!, 'expiredTime')).toBe(false);
    }

    const missingExpiredId = new Types.ObjectId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: TeamSubscriptionCollectionName,
            row: {
              _id: missingExpiredId,
              teamId: new Types.ObjectId(nullableCompatTeamId),
              type: SubTypeEnum.extraPoints,
              startTime,
              totalPoints: 30,
              surplusPoints: 30
            }
          }
        : {
            table: TeamSubscriptionTableName,
            row: {
              _id: missingExpiredId.toHexString(),
              team_id: nullableCompatTeamId,
              type: SubTypeEnum.extraPoints,
              start_time: startTime,
              total_points: 30,
              surplus_points: 30
            }
          }
    );

    const listWithNullableExpired = await repo.listByTeam({ teamId: nullableCompatTeamId });
    expect(listWithNullableExpired).toHaveLength(7);
    const listedNullExpired = listWithNullableExpired.find(
      (r) => r._id === defaultStartCreated._id
    );
    if (ctx.dialect === 'mongo') {
      expect(listedNullExpired?.expiredTime).toBeNull();
      expect(Object.hasOwn(listedNullExpired!, 'expiredTime')).toBe(true);
    } else {
      expect(listedNullExpired?.expiredTime).toBeUndefined();
      expect(Object.hasOwn(listedNullExpired!, 'expiredTime')).toBe(false);
    }
    const listedMissingExpired = listWithNullableExpired.find(
      (r) => r._id === missingExpiredId.toHexString()
    );
    expect(listedMissingExpired).toBeDefined();
    expect(Object.hasOwn(listedMissingExpired!, 'expiredTime')).toBe(false);

    const adminPageWithNullableExpired = await repo.findAdminPage({
      teamId: nullableCompatTeamId,
      offset: 0,
      limit: 20
    });
    expect(adminPageWithNullableExpired.total).toBe(7);
    expect(adminPageWithNullableExpired.list).toHaveLength(7);

    const farFuture = new Date(now + 365 * 24 * 3600 * 1000);
    const trackedAfterNullExpired = await repo.listExpiredForTrack({
      before: farFuture,
      standardLevels: [StandardSubLevelEnum.basic]
    });
    expect(trackedAfterNullExpired.some((r) => r._id === defaultStartCreated._id)).toBe(false);
    expect(trackedAfterNullExpired.some((r) => r._id === missingExpiredId.toHexString())).toBe(
      false
    );

    // 管理员后续为同一条 expiredTime: null 记录重新写入合法到期日，读写均恢复正常
    const repairedExpiredTime = new Date(now + 10 * 24 * 3600 * 1000);
    expect(
      await repo.updateById({
        id: defaultStartCreated._id,
        data: { expiredTime: repairedExpiredTime }
      })
    ).toBe(true);
    const repairedRow = await repo.findById({ id: defaultStartCreated._id });
    expect(repairedRow?.expiredTime).toEqual(repairedExpiredTime);

    // OceanBase 方案 A 两态边界：SQL NULL surplus_points 统一按 0 累加（不抛手写 code 14）
    if (ctx.dialect === 'oceanbase') {
      const incNullTeamId = createEntityId();
      const nullPointsPlanId = createEntityId();
      await ctx.insertRawRow({
        table: TeamSubscriptionTableName,
        row: {
          _id: nullPointsPlanId,
          team_id: incNullTeamId,
          type: SubTypeEnum.standard,
          current_sub_level: StandardSubLevelEnum.custom,
          standard_sub_level: StandardSubLevelEnum.custom,
          start_time: startTime,
          expired_time: repairedExpiredTime,
          surplus_points: null
        }
      });
      expect(
        await repo.incrementStandardPlanPoints({
          teamId: incNullTeamId,
          id: nullPointsPlanId,
          delta: 7
        })
      ).toBe(true);
      expect((await repo.findById({ id: nullPointsPlanId }))?.surplusPoints).toBe(7);

      // 有界分批清理（>500 条到期记录触发多批 DELETE ... LIMIT 500）
      const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
        datasource: 'main',
        useReadReplica: false
      }) as Kysely<TeamSubscriptionDatabase>;
      const pastExpire = new Date(now - 2 * 24 * 3600 * 1000);
      const batchRows = Array.from({ length: 505 }, () => ({
        _id: createEntityId(),
        team_id: createEntityId(),
        type: SubTypeEnum.extraPoints,
        start_time: startTime,
        expired_time: pastExpire
      }));
      for (let i = 0; i < batchRows.length; i += 200) {
        await obDb
          .insertInto(TeamSubscriptionTableName)
          .values(batchRows.slice(i, i + 200))
          .execute();
      }
      // 真实 SeekDB EXPLAIN 验证：在删除 505 条过期样本前完成 ANALYZE TABLE，
      // 并补充过期标准版与即将到期免费版样本，确保清理与免费到期分支真实命中数据。
      const explainTeam = createEntityId();
      const explainId = createEntityId();
      const freeExplainTeam = createEntityId();
      const futureExp = new Date(now + 10 * 24 * 3600 * 1000);
      const expiredCutoff = new Date(now - 60_000);
      await repo.create({
        data: {
          _id: explainId,
          teamId: explainTeam,
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.basic,
          startTime,
          expiredTime: futureExp,
          totalPoints: 100,
          surplusPoints: 100
        }
      });
      await repo.create({
        data: {
          teamId: freeExplainTeam,
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.free,
          startTime,
          expiredTime: new Date(now + 2 * 24 * 3600 * 1000),
          totalPoints: 50,
          surplusPoints: 50
        }
      });
      const expiredStandardIds = Array.from({ length: 15 }, () => createEntityId());
      await obDb
        .insertInto(TeamSubscriptionTableName)
        .values(
          expiredStandardIds.map((id) => ({
            _id: id,
            team_id: createEntityId(),
            type: SubTypeEnum.standard,
            current_sub_level: StandardSubLevelEnum.basic,
            start_time: startTime,
            expired_time: pastExpire
          }))
        )
        .execute();
      // 覆盖付费判断、即将到期、多活团队聚合与多片扣减 EXPLAIN 的真实命中数据
      const soonPaidTeam = createEntityId();
      const soonPaidId = createEntityId();
      await repo.create({
        data: {
          _id: soonPaidId,
          teamId: soonPaidTeam,
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.advanced,
          startTime,
          expiredTime: new Date(now + 3 * 24 * 3600 * 1000),
          totalPoints: 100,
          surplusPoints: 100
        }
      });
      const multiTeam = createEntityId();
      await repo.create({
        data: {
          teamId: multiTeam,
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.advanced,
          startTime,
          expiredTime: new Date(now + 15 * 24 * 3600 * 1000),
          totalPoints: 100,
          surplusPoints: 100
        }
      });
      await repo.create({
        data: {
          teamId: multiTeam,
          type: SubTypeEnum.extraPoints,
          startTime,
          expiredTime: new Date(now + 20 * 24 * 3600 * 1000),
          totalPoints: 50,
          surplusPoints: 50
        }
      });
      const chunkTeam = createEntityId();
      const chunkEarlyId = createEntityId();
      const chunkLaterId = createEntityId();
      await repo.create({
        data: {
          _id: chunkEarlyId,
          teamId: chunkTeam,
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.basic,
          startTime,
          expiredTime: new Date(now + 1 * 24 * 3600 * 1000),
          totalPoints: 100,
          surplusPoints: 100
        }
      });
      await repo.create({
        data: {
          _id: chunkLaterId,
          teamId: chunkTeam,
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.advanced,
          startTime,
          expiredTime: new Date(now + 2 * 24 * 3600 * 1000),
          totalPoints: 100,
          surplusPoints: 100
        }
      });
      const chunkPlanIds = [
        chunkEarlyId,
        ...Array.from({ length: 499 }, () => createEntityId()),
        chunkLaterId
      ];
      expect(chunkPlanIds).toHaveLength(501);
      const nullStartPlanIds = Array.from({ length: 5 }, () => createEntityId());
      await obDb
        .insertInto(TeamSubscriptionTableName)
        .values(
          nullStartPlanIds.map((id) => ({
            _id: id,
            team_id: createEntityId(),
            type: SubTypeEnum.extraPoints,
            start_time: null,
            expired_time: pastExpire
          }))
        )
        .execute();
      await sql.raw(`ANALYZE TABLE \`${TeamSubscriptionTableName}\``).execute(obDb);

      const { captureNonTx, captureRolledBackTx, explainQueries } =
        createOceanBaseExplainCapture<TeamSubscriptionDatabase>({
          executor: obDb,
          repoToken: TeamSubscriptionRepoToken
        });

      const subExplainRule = (
        sqlPrefix: 'select' | 'update' | 'delete',
        index: string | readonly string[],
        label: string,
        count = 1
      ) =>
        Array.from({ length: count }, (_, idx) => ({
          sqlPrefix,
          label: `${label}${count > 1 ? ` #${idx + 1}` : ''}`,
          scans: [{ table: TeamSubscriptionTableName, index }]
        }));
      const teamLeadingIndexes = ['fg_tsub_team_type_exp', 'fg_tsub_team_std_level'] as const;
      const assertSubExplain = (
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

      await assertSubExplain(
        await captureNonTx(() => repo.findById({ id: explainId })),
        subExplainRule('select', 'PRIMARY', 'teamSubscription.findById'),
        'teamSubscription.findById'
      );
      await assertSubExplain(
        await captureNonTx(() =>
          repo.findByTeamAndStandardLevel({
            teamId: explainTeam,
            level: StandardSubLevelEnum.basic
          })
        ),
        subExplainRule('select', teamLeadingIndexes, 'teamSubscription.findByTeamAndStandardLevel'),
        'teamSubscription.findByTeamAndStandardLevel'
      );
      await assertSubExplain(
        await captureNonTx(() => repo.listByTeam({ teamId: explainTeam })),
        subExplainRule('select', teamLeadingIndexes, 'teamSubscription.listByTeam'),
        'teamSubscription.listByTeam'
      );
      await assertSubExplain(
        await captureNonTx(() => repo.findAdminPage({ teamId: explainTeam, offset: 0, limit: 10 })),
        subExplainRule('select', teamLeadingIndexes, 'teamSubscription.findAdminPage(team)', 2),
        'teamSubscription.findAdminPage(team)'
      );

      // 无 teamId 过滤的管理分页（首页、次页与末尾 NULL 行页）：按最新 §5.2 仅启用两类无筛选窄例外；
      // COUNT(*) 仅允许覆盖索引下推聚合，单表逆序列表仅允许 fg_tsub_start_id 倒扫并下推 limit。
      const unfilteredNullTailPage = await repo.findAdminPage({ offset: 536, limit: 10 });
      expect(unfilteredNullTailPage.total).toBe(546);
      expect(unfilteredNullTailPage.list).toHaveLength(10);
      const tailPageIds = new Set(unfilteredNullTailPage.list.map((item) => item._id));
      for (const nullStartPlanId of nullStartPlanIds) {
        expect(tailPageIds.has(nullStartPlanId), nullStartPlanId).toBe(true);
      }

      const allowedUnfilteredFullScans = {
        exactCount: [
          {
            table: TeamSubscriptionTableName,
            indexNames: ['fg_tsub_team_std_level', 'fg_tsub_start_id']
          }
        ],
        reversePagination: [
          {
            table: TeamSubscriptionTableName,
            indexNames: ['fg_tsub_start_id']
          }
        ]
      };
      for (const [label, offset] of [
        ['admin page 1', 0],
        ['admin page 2', 10],
        ['admin null tail page', 536]
      ] as const) {
        const pageCaptured = await captureNonTx(() => repo.findAdminPage({ offset, limit: 10 }));
        const pagePlans = await explainQueries(pageCaptured, { allowedUnfilteredFullScans });
        expect(pagePlans).toHaveLength(2);
        const countEntry = pagePlans.find((entry) => /^\s*select\s+count\(\*\)/i.test(entry.sql));
        const listEntry = pagePlans.find((entry) => !/^\s*select\s+count\(\*\)/i.test(entry.sql));
        expect(countEntry, label).toBeDefined();
        expect(listEntry, label).toBeDefined();
        expect(countEntry!.plan, countEntry!.sql).toMatch(
          /team_subscriptions\((?:fg_tsub_team_std_level|fg_tsub_start_id)\)/i
        );
        expect(countEntry!.plan, countEntry!.sql).toContain('is_index_back=false');
        expect(countEntry!.plan, countEntry!.sql).toContain(
          'pushdown_aggregation([T_FUN_COUNT(*)])'
        );
        expect(listEntry!.plan, listEntry!.sql).toMatch(
          /team_subscriptions\(fg_tsub_start_id,Reverse\)/i
        );
        expect(listEntry!.plan, listEntry!.sql).toContain('is_index_back=true');
        expect(listEntry!.plan, listEntry!.sql).toContain('limit(10)');
        expect(listEntry!.plan, listEntry!.sql).not.toMatch(/\bSORT\b/i);
        expect(listEntry!.plan, listEntry!.sql).not.toMatch(/\bJOIN\b/i);
        expect(listEntry!.sql, label).toContain('offset');
      }

      await assertSubExplain(
        await captureNonTx(() => repo.hasPaidSubscription({ teamId: explainTeam })),
        subExplainRule('select', teamLeadingIndexes, 'teamSubscription.hasPaidSubscription'),
        'teamSubscription.hasPaidSubscription'
      );
      await assertSubExplain(
        await captureNonTx(() =>
          repo.listExpiredForTrack({
            before: expiredCutoff,
            standardLevels: [StandardSubLevelEnum.basic]
          })
        ),
        subExplainRule('select', 'fg_tsub_type_exp_lvl', 'teamSubscription.listExpiredForTrack'),
        'teamSubscription.listExpiredForTrack'
      );
      await assertSubExplain(
        await captureNonTx(() => repo.listExpiredNonFreeStandardPlans({ before: expiredCutoff })),
        subExplainRule(
          'select',
          'fg_tsub_type_exp_lvl',
          'teamSubscription.listExpiredNonFreeStandardPlans'
        ),
        'teamSubscription.listExpiredNonFreeStandardPlans'
      );
      await assertSubExplain(
        await captureNonTx(() =>
          repo.listStandardPlanCandidates({
            teamIds: [explainTeam, freeExplainTeam, soonPaidTeam],
            durationField: 'auditLogStoreDuration'
          })
        ),
        subExplainRule(
          'select',
          teamLeadingIndexes,
          'teamSubscription.listStandardPlanCandidates(auditLogStoreDuration)'
        ),
        'teamSubscription.listStandardPlanCandidates(auditLogStoreDuration)'
      );
      await assertSubExplain(
        await captureNonTx(() =>
          repo.listStandardPlanCandidates({
            teamIds: [explainTeam, freeExplainTeam, soonPaidTeam]
          })
        ),
        subExplainRule(
          'select',
          teamLeadingIndexes,
          'teamSubscription.listStandardPlanCandidates(default)'
        ),
        'teamSubscription.listStandardPlanCandidates(default)'
      );
      await assertSubExplain(
        await captureNonTx(() =>
          repo.listExpiringSoon({
            startTime: new Date(now),
            endTime: new Date(now + 8 * 24 * 3600 * 1000)
          })
        ),
        subExplainRule(
          'select',
          ['fg_tsub_type_exp_lvl', 'fg_tsub_exp_lvl'],
          'teamSubscription.listExpiringSoon'
        ),
        'teamSubscription.listExpiringSoon'
      );
      await assertSubExplain(
        await captureNonTx(() =>
          repo.listFreePlansExpiringBetween({
            minExpiredTime: new Date(now),
            maxExpiredTime: futureExp
          })
        ),
        subExplainRule(
          'select',
          'fg_tsub_type_exp_lvl',
          'teamSubscription.listFreePlansExpiringBetween'
        ),
        'teamSubscription.listFreePlansExpiringBetween'
      );
      await assertSubExplain(
        await captureNonTx(() =>
          repo.listTeamIdsWithMultipleActivePlans({ activeAfter: new Date(now) })
        ),
        subExplainRule(
          'select',
          ['fg_tsub_exp_lvl', 'fg_tsub_start_id'],
          'teamSubscription.listTeamIdsWithMultipleActivePlans'
        ),
        'teamSubscription.listTeamIdsWithMultipleActivePlans'
      );

      await assertSubExplain(
        await captureRolledBackTx((tx) =>
          repo.updateById({
            id: explainId,
            data: { currentMode: SubModeEnum.year },
            tx
          })
        ),
        subExplainRule('update', 'PRIMARY', 'teamSubscription.updateById'),
        'teamSubscription.updateById'
      );
      await assertSubExplain(
        await captureRolledBackTx((tx) =>
          repo.updateFirstStandardPlanByTeam({
            teamId: explainTeam,
            data: { currentMode: SubModeEnum.year },
            tx
          })
        ),
        subExplainRule(
          'update',
          teamLeadingIndexes,
          'teamSubscription.updateFirstStandardPlanByTeam'
        ),
        'teamSubscription.updateFirstStandardPlanByTeam'
      );
      await assertSubExplain(
        await captureRolledBackTx((tx) =>
          repo.incrementStandardPlanPoints({
            teamId: explainTeam,
            id: explainId,
            delta: -1,
            tx
          })
        ),
        subExplainRule(
          'update',
          ['PRIMARY', 'fg_tsub_team_type_exp', 'fg_tsub_team_std_level'],
          'teamSubscription.incrementStandardPlanPoints'
        ),
        'teamSubscription.incrementStandardPlanPoints'
      );

      // 多片扣减：501 个 standardPlanIds 触发 2 个 ID 分片，捕获额外积分候选查询 + 2 个分片候选查询 + 单行原子 CAS 扣减
      const chunkDeductCaptured = await captureRolledBackTx((tx) =>
        repo.incrementEarliestAvailablePoints({
          teamId: chunkTeam,
          standardPlanIds: chunkPlanIds,
          delta: -1,
          tx
        })
      );
      expect(chunkDeductCaptured).toHaveLength(4);
      await assertSubExplain(
        chunkDeductCaptured,
        [
          {
            sqlPrefix: 'select',
            label: 'teamSubscription.incrementEarliestAvailablePoints multi-chunk extraPoints',
            scans: [{ table: TeamSubscriptionTableName, index: 'fg_tsub_team_type_exp' }]
          },
          {
            sqlPrefix: 'select',
            label: 'teamSubscription.incrementEarliestAvailablePoints multi-chunk standard #1',
            scans: [
              { table: TeamSubscriptionTableName, index: ['PRIMARY', 'fg_tsub_team_type_exp'] }
            ]
          },
          {
            sqlPrefix: 'select',
            label: 'teamSubscription.incrementEarliestAvailablePoints multi-chunk standard #2',
            scans: [
              { table: TeamSubscriptionTableName, index: ['PRIMARY', 'fg_tsub_team_type_exp'] }
            ]
          },
          {
            sqlPrefix: 'update',
            label: 'teamSubscription.incrementEarliestAvailablePoints multi-chunk update',
            scans: [{ table: TeamSubscriptionTableName, index: 'PRIMARY' }]
          }
        ],
        'teamSubscription.incrementEarliestAvailablePoints multi-chunk'
      );
      expect(
        await repo.incrementEarliestAvailablePoints({
          teamId: chunkTeam,
          standardPlanIds: chunkPlanIds,
          delta: -1
        })
      ).toBe(true);
      expect((await repo.findById({ id: chunkEarlyId }))?.surplusPoints).toBe(99);
      expect((await repo.findById({ id: chunkLaterId }))?.surplusPoints).toBe(100);

      const singleDeductCaptured = await captureRolledBackTx((tx) =>
        repo.incrementEarliestAvailablePoints({
          teamId: explainTeam,
          standardPlanIds: [explainId],
          delta: -1,
          tx
        })
      );
      const singleDeductPlans = await explainQueries(singleDeductCaptured);
      expect(singleDeductPlans).toHaveLength(1);
      const singleDeductEntry = singleDeductPlans[0]!;
      expect(singleDeductEntry.sql.trimStart().toLowerCase()).toMatch(/^update\b/);
      // 共享 explainQueries 默认已拒绝任何 TABLE FULL SCAN；此处复用同一解析结果显式核验扫描算子。
      const parsedSingleDeduct = parseOceanBaseExplainPlan(singleDeductEntry.plan);
      expect(parsedSingleDeduct.hasUnparseableFullScan).toBe(false);
      expect(parsedSingleDeduct.fullScanOperators).toEqual([]);
      expect(singleDeductEntry.plan).not.toMatch(/TABLE FULL SCAN/i);

      const singleDeductIndexes = parsedSingleDeduct.scans.map((scan) => {
        expect(scan.table).toBe(TeamSubscriptionTableName);
        return scan.index;
      });
      const sortedSingleDeductIndexes = [...singleDeductIndexes].sort();
      const isSingleIndexPlan =
        sortedSingleDeductIndexes.length === 1 &&
        sortedSingleDeductIndexes[0] === 'fg_tsub_team_type_exp';
      const isDualIndexPlan =
        sortedSingleDeductIndexes.length === 2 &&
        sortedSingleDeductIndexes[0] === 'PRIMARY' &&
        sortedSingleDeductIndexes[1] === 'fg_tsub_team_type_exp';
      expect(isSingleIndexPlan || isDualIndexPlan, singleDeductEntry.plan).toBe(true);

      if (isSingleIndexPlan) {
        // 单索引范围扫描方案：仅一次 TABLE RANGE SCAN 命中 fg_tsub_team_type_exp，
        // 精确核对同团队 extraPoints/standard 两段范围、标准套餐 ID 过滤、到期+ID 升序及 topn(1) 单行限制。
        const compactPlan = singleDeductEntry.plan.replace(/\s+/g, '');
        // 兼容不同 OceanBase/SeekDB 版本在 EXPLAIN 中省略或保留 cast(...)、引号与 VARCHAR 长度的展示差异。
        const normalizedPlan = compactPlan
          .replace(/cast\(('[^']*'|"[^"]*"),VARCHAR\(\d+\)\)/gi, '$1')
          .replace(/cast\(('[^']*'|"[^"]*")asvarchar(?:\(\d+\))?\)/gi, '$1')
          .replace(/'([A-Za-z0-9_$-]+)'/g, '$1');
        expect(normalizedPlan).toContain(
          'range_key([team_subscriptions.team_id],[team_subscriptions.type],[team_subscriptions.expired_time],[team_subscriptions._id])'
        );
        expect(normalizedPlan).toContain(
          `range(${explainTeam},extraPoints,MIN,MIN;${explainTeam},extraPoints,MAX,MAX),(${explainTeam},standard,MIN,MIN;${explainTeam},standard,MAX,MAX)`
        );
        expect(normalizedPlan).toMatch(
          new RegExp(
            `range_cond\\(\\[(?:\\(?team_subscriptions\\.team_id=${explainTeam}ANDteam_subscriptions\\.type=extraPoints\\)?)OR(?:\\(?team_subscriptions\\.team_id=${explainTeam}ANDteam_subscriptions\\.type=standard\\)?)\\]\\)`
          )
        );
        expect(normalizedPlan).toMatch(
          new RegExp(
            `team_subscriptions\\.type=standard\\)?ANDteam_subscriptions\\._id=${explainId}`
          )
        );
        expect(normalizedPlan).toContain(
          'sort_keys([team_subscriptions.expired_time,ASC],[team_subscriptions._id,ASC]),topn(1)'
        );
      }

      // 覆盖两条 LIMIT 清理写路径 EXPLAIN（回滚事务中真实命中已存在过期行）
      // 505 条过期 extraPoints 触发两批 DELETE ... ORDER BY expired_time, _id LIMIT ?
      const deleteExpiredCaptured = await captureRolledBackTx((tx) =>
        repo.deleteExpiredByTypes({
          types: [SubTypeEnum.extraPoints],
          before: expiredCutoff,
          tx
        })
      );
      expect(deleteExpiredCaptured).toHaveLength(2);
      expect(deleteExpiredCaptured.every((query) => /limit\s+\?/i.test(query.sql))).toBe(true);
      await assertSubExplain(
        deleteExpiredCaptured,
        subExplainRule(
          'delete',
          'fg_tsub_type_exp_lvl',
          'teamSubscription.deleteExpiredByTypes',
          2
        ),
        'teamSubscription.deleteExpiredByTypes'
      );
      await assertSubExplain(
        await captureRolledBackTx((tx) =>
          repo.deleteExpiredStandardByLevels({
            levels: [StandardSubLevelEnum.basic],
            before: expiredCutoff,
            tx
          })
        ),
        subExplainRule(
          'delete',
          'fg_tsub_type_exp_lvl',
          'teamSubscription.deleteExpiredStandardByLevels'
        ),
        'teamSubscription.deleteExpiredStandardByLevels'
      );
      await assertSubExplain(
        await captureRolledBackTx((tx) => repo.deleteByTeam({ teamId: explainTeam, tx })),
        subExplainRule('delete', teamLeadingIndexes, 'teamSubscription.deleteByTeam'),
        'teamSubscription.deleteByTeam'
      );
      await assertSubExplain(
        await captureRolledBackTx((tx) =>
          repo.deleteByTeamAndStandardLevel({
            teamId: explainTeam,
            level: StandardSubLevelEnum.basic,
            tx
          })
        ),
        subExplainRule(
          'delete',
          teamLeadingIndexes,
          'teamSubscription.deleteByTeamAndStandardLevel'
        ),
        'teamSubscription.deleteByTeamAndStandardLevel'
      );

      // 最后实际执行多批 DELETE ... LIMIT 500 清理验证
      const deleteSpy = vi.spyOn(obDb.getExecutor(), 'executeQuery');
      let deletedTotal = 0;
      try {
        deletedTotal = await repo.deleteExpiredByTypes({
          types: [SubTypeEnum.extraPoints],
          before: new Date(now - 3600 * 1000)
        });
      } finally {
        const deleteSqls = deleteSpy.mock.calls
          .map((call) => call[0]?.sql ?? '')
          .filter((text) => text.toLowerCase().startsWith('delete from'));
        deleteSpy.mockRestore();
        expect(deleteSqls.length).toBeGreaterThanOrEqual(2);
        expect(deleteSqls.every((s) => /limit\s+\?/i.test(s))).toBe(true);
      }
      expect(deletedTotal).toBeGreaterThanOrEqual(505);

      // 5,001 个 standardPlanIds 按预算分片选择全局最早单行扣减（单语句绑定参数 <= 1,500，绝不每片扣一次）
      const largeTeam = createEntityId();
      const stdEarly = await repo.create({
        data: {
          teamId: largeTeam,
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.basic,
          startTime: new Date(now - 10_000),
          expiredTime: new Date(now + 1000 * 3600),
          totalPoints: 100,
          surplusPoints: 100
        }
      });
      const stdLater = await repo.create({
        data: {
          teamId: largeTeam,
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.advanced,
          startTime: new Date(now - 10_000),
          expiredTime: new Date(now + 2000 * 3600),
          totalPoints: 100,
          surplusPoints: 100
        }
      });
      const extraLater = await repo.create({
        data: {
          teamId: largeTeam,
          type: SubTypeEnum.extraPoints,
          startTime: new Date(now - 10_000),
          expiredTime: new Date(now + 3000 * 3600),
          totalPoints: 50,
          surplusPoints: 50
        }
      });
      const hugeIds = [
        ...Array.from({ length: 2_500 }, () => createEntityId()),
        stdLater._id,
        ...Array.from({ length: 2_499 }, () => createEntityId()),
        stdEarly._id
      ];
      expect(hugeIds).toHaveLength(5_001);

      const executor = obDb.getExecutor();
      const querySpy = vi.spyOn(executor, 'executeQuery');
      let maxBoundParams = 0;
      try {
        expect(
          await repo.incrementEarliestAvailablePoints({
            teamId: largeTeam,
            standardPlanIds: hugeIds,
            delta: -15
          })
        ).toBe(true);
        for (const call of querySpy.mock.calls) {
          const count = call[0]?.parameters.length ?? 0;
          if (count > maxBoundParams) maxBoundParams = count;
        }
      } finally {
        querySpy.mockRestore();
      }
      expect(maxBoundParams).toBeLessThanOrEqual(1_500);
      expect((await repo.findById({ id: stdEarly._id }))?.surplusPoints).toBe(85);
      expect((await repo.findById({ id: stdLater._id }))?.surplusPoints).toBe(100);
      expect((await repo.findById({ id: extraLater._id }))?.surplusPoints).toBe(50);

      // delta: 0 在大集合分片路径同样返回 true
      expect(
        await repo.incrementEarliestAvailablePoints({
          teamId: largeTeam,
          standardPlanIds: hugeIds,
          delta: 0
        })
      ).toBe(true);

      // 更早到期的 extraPoints 优先于全部 5,001 个 standardPlanIds
      const extraEarliest = await repo.create({
        data: {
          teamId: largeTeam,
          type: SubTypeEnum.extraPoints,
          startTime: new Date(now - 10_000),
          expiredTime: new Date(now + 100 * 3600),
          totalPoints: 30,
          surplusPoints: 30
        }
      });
      expect(
        await repo.incrementEarliestAvailablePoints({
          teamId: largeTeam,
          standardPlanIds: hugeIds,
          delta: -5
        })
      ).toBe(true);
      expect((await repo.findById({ id: extraEarliest._id }))?.surplusPoints).toBe(25);
      expect((await repo.findById({ id: stdEarly._id }))?.surplusPoints).toBe(85);
    }
  });

  it('rejects corrupted non-boolean TINYINT(1)/numeric values on enableSandbox and canHideShareBrandOverride with DbRecordCorruptedError', async () => {
    const teamId = createEntityId();
    const startTime = new Date(Date.now() - 3600 * 1000);
    const future = new Date(Date.now() + 7 * 24 * 3600 * 1000);
    const badSandboxId = createEntityId();
    const badBrandOverrideId = createEntityId();

    const insertCorrupted = (id: string, field: 'enableSandbox' | 'canHideShareBrandOverride') =>
      ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: TeamSubscriptionCollectionName,
              row: {
                _id: new Types.ObjectId(id),
                teamId: new Types.ObjectId(teamId),
                type: SubTypeEnum.extraPoints,
                startTime,
                expiredTime: future,
                totalPoints: 10,
                surplusPoints: 10,
                [field]: 2
              }
            }
          : {
              table: TeamSubscriptionTableName,
              row: {
                _id: id,
                team_id: teamId,
                type: SubTypeEnum.extraPoints,
                start_time: startTime,
                expired_time: future,
                total_points: 10,
                surplus_points: 10,
                [field === 'enableSandbox' ? 'enable_sandbox' : 'can_hide_share_brand_override']: 2
              }
            }
      );

    await insertCorrupted(badSandboxId, 'enableSandbox');
    await insertCorrupted(badBrandOverrideId, 'canHideShareBrandOverride');

    await expect(repo.findById({ id: badSandboxId })).rejects.toThrow(DbRecordCorruptedError);
    await expect(repo.findById({ id: badBrandOverrideId })).rejects.toThrow(DbRecordCorruptedError);
  });

  it('pages past an unknown subscription without suppressing the next team’s capacity reminder', async () => {
    if (ctx.dialect !== 'mongo') return;
    const [a, b, c] = [createEntityId(), createEntityId(), createEntityId()].sort();
    const activeAfter = new Date();
    const expiredTime = new Date(activeAfter.getTime() + 86400000);
    for (const [id, type] of [
      [a, SubTypeEnum.standard],
      [b, 'futurePlan'],
      [c, SubTypeEnum.standard],
      [c, SubTypeEnum.extraDatasetSize]
    ]) {
      await ctx.insertRawRow({
        table: TeamSubscriptionCollectionName,
        row: {
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(id),
          type,
          expiredTime,
          currentSubLevel: id === a ? StandardSubLevelEnum.basic : StandardSubLevelEnum.free
        }
      });
    }
    const list = repo.listReminderTeams!.bind(repo);
    await expect(list({ activeAfter, limit: 3, afterTeamId: 'bad' })).rejects.toThrow(ZodError);
    const last = { teamId: c, notifyDataset: true };
    expect((await list({ activeAfter, limit: 5 })).items).toEqual([
      { teamId: a, notifyDataset: false },
      { teamId: b, notifyDataset: false },
      last
    ]);
    const first = await list({ activeAfter, limit: 1, afterTeamId: a });
    expect(first.nextCursor).toBe(b);
    expect((await list({ activeAfter, limit: 1, afterTeamId: first.nextCursor })).items).toEqual([
      last
    ]);
    await expect(repo.listByTeam({ teamId: b })).rejects.toThrow(DbRecordCorruptedError);
  });

  it('deducts legacy decimal and double balances exactly, with rollback on a real shortfall', async () => {
    if (ctx.dialect !== 'mongo') return;
    const teamId = createEntityId();
    const ids = [createEntityId(), createEntityId(), createEntityId()];
    for (const [index, id] of ids.entries())
      await ctx.insertRawRow({
        table: TeamSubscriptionCollectionName,
        row: {
          _id: new Types.ObjectId(id),
          teamId: new Types.ObjectId(teamId),
          type: SubTypeEnum.extraPoints,
          expiredTime: null,
          surplusPoints: index === 2 ? 0.3 : Types.Decimal128.fromString('0.1')
        }
      });
    const charge = (deductions: TeamPointDeduction[]) =>
      runInTransaction((tx) => repo.deductPointSources!({ teamId, tx, deductions }), {
        repos: [TeamSubscriptionRepoToken]
      });
    await runInTransaction(
      async (tx) => {
        expect(await repo.listPointCandidates!({ teamId: 'bad', now: new Date(), tx })).toBeNull();
        const page = await repo.listPointCandidates!({ teamId, now: new Date(), tx });
        expect(page?.plans.map((plan) => plan.exactPoints)).toEqual(['0.1', '0.1', '0.3']);
        await repo.deductPointSources!({ teamId, tx, deductions: [] });
        await expect(
          repo.deductPointSources!({ teamId: 'bad', tx, deductions: [{ id: ids[1], amount: '1' }] })
        ).rejects.toThrow('Invalid team ID');
        await expect(
          repo.deductPointSources!({ teamId, tx, deductions: [{ id: 'bad', amount: '1' }] })
        ).rejects.toThrow('Invalid point deduction');
      },
      { repos: [TeamSubscriptionRepoToken] }
    );
    await charge([{ id: ids[0], amount: '0.1' }]);
    await expect(
      charge([
        { id: ids[2], amount: '0.2' },
        { id: ids[1], amount: '0.10000000000000002' }
      ])
    ).rejects.toThrow('Point deduction mismatch');
    expect((await repo.findById({ id: ids[2] }))?.surplusPoints).toBe(0.3);
    await charge([
      { id: ids[1], amount: '0.1' },
      { id: ids[2], amount: '0.2' }
    ]);
    expect(
      await Promise.all(ids.map(async (id) => (await repo.findById({ id }))?.surplusPoints))
    ).toEqual([0, 0, 0.1]);
    const last = { id: ids[2], amount: '150.1', overdraftFrom: '0.1' };
    await expect(charge([last, { id: ids[0], amount: '1' }])).rejects.toThrow(
      'Invalid point deduction'
    );
    await expect(charge([{ ...last, overdraftFrom: '0.09' }])).rejects.toThrow(
      'Point deduction mismatch'
    );
    await expect(charge([{ ...last, id: ids[0], overdraftFrom: '0' }])).rejects.toThrow(
      'Point deduction mismatch'
    );
    await charge([last]);
    expect((await repo.findById({ id: ids[2] }))?.surplusPoints).toBe(-150);
    await expect(charge([last])).rejects.toThrow('Point deduction mismatch');
  });

  it('rolls back the entire deduction if a later source is short or belongs to another team', async () => {
    if (!repo.deductPointSources || !repo.listPointCandidates) return;
    const teamId = createEntityId();
    const create = (id: string) =>
      repo.create({
        data: {
          teamId: id,
          type: SubTypeEnum.extraPoints,
          surplusPoints: 5,
          expiredTime: new Date(Date.now() + 86400_000)
        }
      });
    const first = await create(teamId);
    const second = await create(teamId);
    const other = await create(createEntityId());
    const deduct = repo.deductPointSources.bind(repo);
    const read = repo.listPointCandidates.bind(repo);
    for (const { id, amount } of [
      { id: second._id, amount: '6' },
      { id: other._id, amount: '1' }
    ]) {
      await expect(
        runInTransaction(
          async (tx) => {
            expect((await read({ teamId, now: new Date(), tx }))?.plans).toHaveLength(2);
            await deduct({
              teamId,
              tx,
              deductions: [
                { id: first._id, amount: '5' },
                { id, amount }
              ]
            });
          },
          { repos: [TeamSubscriptionRepoToken] }
        )
      ).rejects.toThrow('Point deduction mismatch');
      expect((await repo.findById({ id: first._id }))?.surplusPoints).toBe(5);
      expect((await repo.findById({ id }))?.surplusPoints).toBe(5);
    }
  });

  it('commits and rolls back atomically in runInTransaction and enforces line-1 session validation across all methods', async () => {
    const teamId = createEntityId();
    const now = new Date();
    const future = new Date(now.getTime() + 7 * 24 * 3600 * 1000);

    const created = await runInTransaction(
      async (tx) => {
        return repo.create({
          data: {
            teamId,
            type: SubTypeEnum.standard,
            currentSubLevel: StandardSubLevelEnum.free,
            startTime: now,
            expiredTime: future,
            totalPoints: 100,
            surplusPoints: 100
          },
          tx
        });
      },
      { repos: [TeamSubscriptionRepoToken] }
    );
    expect((await repo.findById({ id: created._id }))?.surplusPoints).toBe(100);

    await expect(
      runInTransaction(
        async (tx) => {
          expect(
            await repo.incrementEarliestAvailablePoints({
              teamId,
              standardPlanIds: [created._id],
              delta: -40,
              tx
            })
          ).toBe(true);
          throw new Error('simulated rollback');
        },
        { repos: [TeamSubscriptionRepoToken] }
      )
    ).rejects.toThrow('simulated rollback');
    expect((await repo.findById({ id: created._id }))?.surplusPoints).toBe(100);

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
      const badTxs = [wrongDatasourceManaged.session, wrongDialectManaged.session];
      for (const badTx of badTxs) {
        await expect(repo.findById({ id: 'bad', tx: badTx })).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.findByTeamAndStandardLevel({
            teamId: 'bad',
            level: StandardSubLevelEnum.free,
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repo.listByTeam({ teamId: 'bad', tx: badTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(repo.hasPaidSubscription({ teamId: 'bad', tx: badTx })).rejects.toThrow(
          DbConfigurationError
        );
        if (repo.listReminderTeams)
          await expect(
            repo.listReminderTeams({
              activeAfter: new Date(),
              afterTeamId: 'bad',
              limit: 1,
              tx: badTx
            })
          ).rejects.toThrow(DbConfigurationError);
        if (repo.listPointCandidates && repo.deductPointSources) {
          await expect(
            repo.listPointCandidates({ teamId: 'bad', now: new Date(), tx: badTx })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.deductPointSources({ teamId: 'bad', tx: badTx, deductions: [] })
          ).rejects.toThrow(DbConfigurationError);
        }
        if (repo.resetExpiredFreePlanById) {
          await expect(
            repo.resetExpiredFreePlanById({
              id: 'bad',
              expectedExpiredTime: new Date('2026-10-01T00:00:00.000Z'),
              grantPoints: 100,
              data: { totalPoints: 100 },
              tx: badTx
            })
          ).rejects.toThrow(DbConfigurationError);
        }
        await expect(repo.findAdminPage({ teamId: 'bad', tx: badTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repo.listExpiredForTrack({ before: now, standardLevels: [], tx: badTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.listExpiredNonFreeStandardPlans({ before: now, tx: badTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.listStandardPlanCandidates({
            teamIds: [],
            durationField: 'auditLogStoreDuration',
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.listExpiringSoon({ startTime: now, endTime: future, tx: badTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.listFreePlansExpiringBetween({
            minExpiredTime: now,
            maxExpiredTime: future,
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.listTeamIdsWithMultipleActivePlans({ activeAfter: now, tx: badTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.create({
            data: { teamId, type: SubTypeEnum.extraPoints, expiredTime: future },
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repo.updateById({ id: 'bad', data: {}, tx: badTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repo.updateFirstStandardPlanByTeam({ teamId: 'bad', data: {}, tx: badTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.incrementEarliestAvailablePoints({
            teamId: 'bad',
            standardPlanIds: [],
            delta: -1,
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.incrementStandardPlanPoints({
            teamId: 'bad',
            id: 'bad',
            delta: -1,
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repo.deleteByTeam({ teamId: 'bad', tx: badTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repo.deleteByTeamAndStandardLevel({
            teamId: 'bad',
            level: StandardSubLevelEnum.free,
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.deleteExpiredByTypes({ types: [], before: now, tx: badTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.deleteExpiredStandardByLevels({ levels: [], before: now, tx: badTx })
        ).rejects.toThrow(DbConfigurationError);
      }
    } finally {
      wrongDatasourceManaged.dispose('aborted');
      wrongDialectManaged.dispose('aborted');
    }
  });
});

describe('TeamSubscriptionRepository Mongo-specific upgrade, IXSCAN explain, hybrid mode, and fail-closed verification', () => {
  afterEach(async () => {
    await closeDbRuntime();
    vi.restoreAllMocks();
  });

  it('upgrades a legacy 2-arg mongoose "team_subscriptions" collection in place without index drift', async () => {
    const harness: MongoTestHarness = await createMongoTestHarness({ collections: [] });
    try {
      const legacySchema = new Schema(
        {
          teamId: { type: Schema.Types.ObjectId, required: true },
          type: { type: String, required: true },
          startTime: { type: Date, default: () => new Date() },
          expiredTime: { type: Date, required: true },
          currentSubLevel: { type: String }
        },
        { versionKey: false }
      );
      const legacyModel = harness.client.connection.model(
        TeamSubscriptionCollectionName,
        legacySchema
      );
      expect(legacyModel.collection.name).toBe(TeamSubscriptionCollectionName);

      const { liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: teamSubscriptionMongoCollection,
        legacyIndexes: legacyTeamSubscriptionIndexes,
        expectedCreatedIndexNames: ['fg_tsub_type_lvl_exp_v1']
      });

      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual([
        '_id_',
        'expiredTime_-1_currentSubLevel_1',
        'fg_tsub_type_lvl_exp_v1',
        'startTime_-1__id_-1',
        'teamId_1_type_1_currentSubLevel_1',
        'teamId_1_type_1_expiredTime_-1',
        'type_1_expiredTime_-1_currentSubLevel_1'
      ]);
    } finally {
      await harness.close();
    }
  });

  it('uses IXSCAN on frozen indexes for core queries without COLLSCAN or in-memory SORT on admin pagination', async () => {
    const harness = await createMongoTestHarness({
      collections: [teamSubscriptionMongoCollection]
    });
    try {
      const repo = injectRepo(TeamSubscriptionRepoToken);
      const model = getDbRuntime('mongo').bindMongoModel<
        TeamSubscriptionMongoDoc,
        Model<TeamSubscriptionMongoDoc>
      >(teamSubscriptionMongoCollection);
      const teamId = createEntityId();
      const now = Date.now();
      const future = new Date(now + 7 * 24 * 3600 * 1000);

      const standard = await repo.create({
        data: {
          teamId,
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.basic,
          startTime: new Date(now - 3600 * 1000),
          expiredTime: future,
          totalPoints: 1000,
          surplusPoints: 500
        }
      });

      for (const afterTeamId of [undefined, teamId]) {
        const page = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: () => repo.listReminderTeams!({ activeAfter: new Date(now), afterTeamId, limit: 2 })
        });
        expect(page.explain.usesIndex('teamId_1_type_1_expiredTime_-1')).toBe(true);
        expect(page.explain.hasCollscan).toBe(false);
      }
      const aggregate = vi.spyOn(model, 'aggregate');
      await runInTransaction(
        async (tx) => {
          await repo.listPointCandidates!({ teamId, now: new Date(now), tx });
        },
        { repos: [TeamSubscriptionRepoToken] }
      );
      const pipeline = aggregate.mock.lastCall?.[0];
      aggregate.mockRestore();
      if (!pipeline) throw new Error('Missing point source pipeline');
      const candidates = inspectMongoExplainResult(
        await model.aggregate(pipeline).explain('executionStats')
      );
      expect(candidates.hasCollscan).toBe(false);
      expect(candidates.hasStage('IXSCAN')).toBe(true);
      const empty = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () =>
          runInTransaction(
            async (tx) => {
              const result = await repo.listPointCandidates!({ teamId, now: future, tx });
              expect(result?.plans).toEqual([]);
            },
            { repos: [TeamSubscriptionRepoToken] }
          )
      });
      expect(empty.explain.usesIndex('teamId_1_type_1_expiredTime_-1')).toBe(true);
      expect(empty.explain.hasCollscan).toBe(false);
      const debit = await captureAndExplainMongoQuery({
        model,
        method: 'updateOne',
        run: () =>
          runInTransaction(
            (tx) =>
              repo.deductPointSources!({
                teamId,
                tx,
                deductions: [{ id: standard._id, amount: '0.1' }]
              }),
            { repos: [TeamSubscriptionRepoToken] }
          )
      });
      expect(debit.explain.hasCollscan).toBe(false);
      const byLevelExplain = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () =>
          repo.findByTeamAndStandardLevel({
            teamId,
            level: StandardSubLevelEnum.basic
          })
      });
      expect(byLevelExplain.explain.usesIndex('teamId_1_type_1_currentSubLevel_1')).toBe(true);
      expect(byLevelExplain.explain.hasCollscan).toBe(false);

      const listTeamExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listByTeam({
            teamId,
            type: SubTypeEnum.standard,
            activeAfter: new Date(now)
          })
      });
      expect(listTeamExplain.explain.usesIndex('teamId_1_type_1_expiredTime_-1')).toBe(true);
      expect(listTeamExplain.explain.hasCollscan).toBe(false);

      const adminPageExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.findAdminPage({ offset: 0, limit: 20 })
      });
      expect(adminPageExplain.explain.usesIndex('startTime_-1__id_-1')).toBe(true);
      expect(adminPageExplain.explain.hasCollscan).toBe(false);
      expect(adminPageExplain.explain.hasSort).toBe(false);

      const freeExpireExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listFreePlansExpiringBetween({
            minExpiredTime: new Date(now - 24 * 3600 * 1000),
            maxExpiredTime: future
          })
      });
      expect(
        freeExpireExplain.explain.usesIndex('fg_tsub_type_lvl_exp_v1') ||
          freeExpireExplain.explain.usesIndex('type_1_expiredTime_-1_currentSubLevel_1'),
        JSON.stringify(freeExpireExplain.explain.stages)
      ).toBe(true);
      expect(freeExpireExplain.explain.hasCollscan).toBe(false);

      const deductExplain = await captureAndExplainMongoQuery({
        model,
        method: 'findOneAndUpdate',
        run: () =>
          repo.incrementEarliestAvailablePoints({
            teamId,
            standardPlanIds: [standard._id],
            delta: -10
          })
      });
      expect(deductExplain.explain.usesIndex('teamId_1_type_1_expiredTime_-1')).toBe(true);
      expect(deductExplain.explain.hasCollscan).toBe(false);

      const freeExplainExpired = new Date(now - 24 * 3600 * 1000);
      const freeExplainPlan = await repo.create({
        data: {
          teamId: createEntityId(),
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.free,
          startTime: new Date(now - 31 * 24 * 3600 * 1000),
          expiredTime: freeExplainExpired,
          totalPoints: 500,
          surplusPoints: 50
        }
      });
      let resetOk = false;
      const resetExplain = await captureAndExplainMongoQuery({
        model,
        method: 'updateOne',
        run: async () => {
          resetOk = await repo.resetExpiredFreePlanById!({
            id: freeExplainPlan._id,
            expectedExpiredTime: freeExplainExpired,
            grantPoints: 500,
            data: { expiredTime: future, totalPoints: 500 }
          });
        }
      });
      expect(resetOk).toBe(true);
      expect(
        resetExplain.explain.usesIndex('_id_') ||
          resetExplain.explain.usesIndex('fg_tsub_type_lvl_exp_v1') ||
          resetExplain.explain.usesIndex('type_1_expiredTime_-1_currentSubLevel_1') ||
          resetExplain.explain.hasStage('IDHACK'),
        JSON.stringify(resetExplain.explain.stages)
      ).toBe(true);
      expect(resetExplain.explain.hasCollscan).toBe(false);

      const rawAggregateExplain = await model
        .aggregate([
          { $match: { expiredTime: { $gt: new Date(now) } } },
          { $group: { _id: '$teamId', subscriptionCount: { $sum: 1 } } },
          { $match: { subscriptionCount: { $gte: 2 } } },
          { $project: { _id: 1 } }
        ])
        .explain('executionStats');
      const aggregateExplain = inspectMongoExplainResult(rawAggregateExplain);
      expect(aggregateExplain.usesIndex('expiredTime_-1_currentSubLevel_1')).toBe(true);
      expect(aggregateExplain.hasCollscan).toBe(false);
    } finally {
      await harness.close();
    }
  });

  it('uses fg_tsub_type_lvl_exp_v1 for expired standard scans and deletes without scanning expired free plans', async () => {
    const harness = await createMongoTestHarness({
      collections: [teamSubscriptionMongoCollection]
    });
    try {
      const repo = injectRepo(TeamSubscriptionRepoToken);
      const model = getDbRuntime('mongo').bindMongoModel<
        TeamSubscriptionMongoDoc,
        Model<TeamSubscriptionMongoDoc>
      >(teamSubscriptionMongoCollection);
      const now = Date.now();
      const cutoff = new Date(now);
      const past = new Date(now - 24 * 3600 * 1000);
      const future = new Date(now + 15 * 24 * 3600 * 1000);
      const paidLevels = [
        StandardSubLevelEnum.experience,
        StandardSubLevelEnum.team,
        StandardSubLevelEnum.enterprise,
        StandardSubLevelEnum.custom,
        StandardSubLevelEnum.basic,
        StandardSubLevelEnum.advanced
      ] as const;

      const noiseDocs: Record<string, unknown>[] = [];
      // 250 条历史滞留的已过期免费标准套餐（模拟线上沉睡免费团队）
      for (let i = 0; i < 250; i += 1) {
        noiseDocs.push({
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(),
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.free,
          startTime: new Date(now - 45 * 24 * 3600 * 1000),
          expiredTime: new Date(now - (i + 1) * 3600 * 1000),
          totalPoints: 100,
          surplusPoints: 100
        });
      }
      // 40 条未过期免费与付费标准套餐、40 条未过期积分包（防止扫描未过期索引键）
      for (let i = 0; i < 40; i += 1) {
        noiseDocs.push({
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(),
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.free,
          startTime: past,
          expiredTime: new Date(now + (i + 1) * 3600 * 1000),
          totalPoints: 100,
          surplusPoints: 100
        });
        noiseDocs.push({
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(),
          type: SubTypeEnum.standard,
          currentSubLevel: paidLevels[i % paidLevels.length],
          startTime: past,
          expiredTime: new Date(now + (i + 1) * 3600 * 1000),
          totalPoints: 1000,
          surplusPoints: 500
        });
        noiseDocs.push({
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(),
          type: SubTypeEnum.extraPoints,
          startTime: past,
          expiredTime: new Date(now + (i + 1) * 3600 * 1000),
          totalPoints: 500,
          surplusPoints: 250
        });
      }
      // 2 条已过期付费标准套餐 + 2 条已过期额外积分包（真实目标命中行）
      const expiredBasicId = createEntityId();
      const expiredAdvancedId = createEntityId();
      const expiredExtraId1 = createEntityId();
      const expiredExtraId2 = createEntityId();
      noiseDocs.push(
        {
          _id: new Types.ObjectId(expiredBasicId),
          teamId: new Types.ObjectId(),
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.basic,
          startTime: new Date(now - 31 * 24 * 3600 * 1000),
          expiredTime: new Date(now - 2 * 3600 * 1000),
          totalPoints: 1000,
          surplusPoints: 200
        },
        {
          _id: new Types.ObjectId(expiredAdvancedId),
          teamId: new Types.ObjectId(),
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.advanced,
          startTime: new Date(now - 31 * 24 * 3600 * 1000),
          expiredTime: new Date(now - 3 * 3600 * 1000),
          totalPoints: 2000,
          surplusPoints: 400
        },
        {
          _id: new Types.ObjectId(expiredExtraId1),
          teamId: new Types.ObjectId(),
          type: SubTypeEnum.extraPoints,
          startTime: new Date(now - 31 * 24 * 3600 * 1000),
          expiredTime: new Date(now - 2 * 3600 * 1000),
          totalPoints: 500,
          surplusPoints: 100
        },
        {
          _id: new Types.ObjectId(expiredExtraId2),
          teamId: new Types.ObjectId(),
          type: SubTypeEnum.extraPoints,
          startTime: new Date(now - 31 * 24 * 3600 * 1000),
          expiredTime: new Date(now - 4 * 3600 * 1000),
          totalPoints: 500,
          surplusPoints: 50
        }
      );
      await model.collection.insertMany(noiseDocs);

      // 1. listExpiredForTrack（含 6 个付费等级）：standard 分支命中 fg_tsub_type_lvl_exp_v1，
      //    extraPoints 分支继续命中 type_1_expiredTime_-1_currentSubLevel_1，不扫描 250 条历史过期 free 键
      let trackedRows: Awaited<ReturnType<typeof repo.listExpiredForTrack>> = [];
      const trackExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: async () => {
          trackedRows = await repo.listExpiredForTrack({
            before: cutoff,
            standardLevels: paidLevels
          });
        }
      });
      expect(trackedRows.map((row) => row._id).sort()).toEqual(
        [expiredBasicId, expiredAdvancedId, expiredExtraId1, expiredExtraId2].sort()
      );
      expect(
        trackExplain.explain.usesIndex('fg_tsub_type_lvl_exp_v1'),
        JSON.stringify({
          stages: trackExplain.explain.stages,
          stats: trackExplain.explain.explain.executionStats
        })
      ).toBe(true);
      expect(
        trackExplain.explain.usesIndex('type_1_expiredTime_-1_currentSubLevel_1'),
        JSON.stringify({
          stages: trackExplain.explain.stages,
          stats: trackExplain.explain.explain.executionStats
        })
      ).toBe(true);
      expect(trackExplain.explain.hasCollscan).toBe(false);
      expect(trackExplain.explain.explain.executionStats.nReturned).toBe(4);
      expect(trackExplain.explain.explain.executionStats.totalKeysExamined).toBeLessThan(20);

      // 1b. listExpiredForTrack（standardLevels 为空）：仅走 extraPoints 分支命中原索引
      let extraOnlyRows: Awaited<ReturnType<typeof repo.listExpiredForTrack>> = [];
      const extraOnlyExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: async () => {
          extraOnlyRows = await repo.listExpiredForTrack({
            before: cutoff,
            standardLevels: []
          });
        }
      });
      expect(extraOnlyRows.map((row) => row._id).sort()).toEqual(
        [expiredExtraId1, expiredExtraId2].sort()
      );
      expect(
        extraOnlyExplain.explain.usesIndex('type_1_expiredTime_-1_currentSubLevel_1'),
        JSON.stringify({
          stages: extraOnlyExplain.explain.stages,
          stats: extraOnlyExplain.explain.explain.executionStats
        })
      ).toBe(true);
      expect(extraOnlyExplain.explain.hasCollscan).toBe(false);
      expect(extraOnlyExplain.explain.explain.executionStats.totalKeysExamined).toBeLessThan(10);

      // 2. listExpiredNonFreeStandardPlans：避开 250 条历史过期 free 键扫描
      let expiredNonFreeRows: Awaited<ReturnType<typeof repo.listExpiredNonFreeStandardPlans>> = [];
      const expiredNonFreeExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: async () => {
          expiredNonFreeRows = await repo.listExpiredNonFreeStandardPlans({
            before: cutoff
          });
        }
      });
      expect(expiredNonFreeRows.map((row) => row._id).sort()).toEqual(
        [expiredBasicId, expiredAdvancedId].sort()
      );
      expect(
        expiredNonFreeExplain.explain.usesIndex('fg_tsub_type_lvl_exp_v1'),
        JSON.stringify({
          stages: expiredNonFreeExplain.explain.stages,
          stats: expiredNonFreeExplain.explain.explain.executionStats
        })
      ).toBe(true);
      expect(expiredNonFreeExplain.explain.hasCollscan).toBe(false);
      expect(expiredNonFreeExplain.explain.explain.executionStats.nReturned).toBe(2);
      expect(expiredNonFreeExplain.explain.explain.executionStats.totalKeysExamined).toBeLessThan(
        60
      );

      // 3. deleteExpiredStandardByLevels：在回滚事务内捕获真实删除过滤，对仍存续的 2 条目标行执行 explain
      let rolledBackDeletedPaid = 0;
      const deleteStandardExplain = await captureAndExplainMongoQuery({
        model,
        method: 'deleteMany',
        run: async () => {
          await expect(
            runInTransaction(
              async (tx) => {
                rolledBackDeletedPaid = await repo.deleteExpiredStandardByLevels({
                  levels: paidLevels,
                  before: cutoff,
                  tx
                });
                throw new Error('rollback explain capture');
              },
              { repos: [TeamSubscriptionRepoToken] }
            )
          ).rejects.toThrow('rollback explain capture');
        }
      });
      expect(rolledBackDeletedPaid).toBe(2);
      expect(
        deleteStandardExplain.explain.usesIndex('fg_tsub_type_lvl_exp_v1'),
        JSON.stringify({
          stages: deleteStandardExplain.explain.stages,
          stats: deleteStandardExplain.explain.explain.executionStats
        })
      ).toBe(true);
      expect(deleteStandardExplain.explain.hasCollscan).toBe(false);
      expect(deleteStandardExplain.explain.explain.executionStats.nReturned).toBe(2);
      expect(deleteStandardExplain.explain.explain.executionStats.totalKeysExamined).toBeLessThan(
        20
      );

      // 4. listFreePlansExpiringBetween：窗口内含大量付费套餐噪声，仅扫免费套餐键
      const freeWindowStart = new Date(now + 10 * 24 * 3600 * 1000);
      const freeWindowEnd = new Date(now + 20 * 24 * 3600 * 1000);
      const windowNoise: Record<string, unknown>[] = [];
      for (let i = 0; i < 120; i += 1) {
        windowNoise.push({
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(),
          type: SubTypeEnum.standard,
          currentSubLevel: paidLevels[i % paidLevels.length],
          startTime: past,
          expiredTime: new Date(freeWindowStart.getTime() + (i + 1) * 60 * 1000),
          totalPoints: 1000,
          surplusPoints: 500
        });
      }
      const targetFreeId = createEntityId();
      windowNoise.push({
        _id: new Types.ObjectId(targetFreeId),
        teamId: new Types.ObjectId(),
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.free,
        startTime: past,
        expiredTime: future,
        totalPoints: 100,
        surplusPoints: 50
      });
      await model.collection.insertMany(windowNoise);

      let freeWindowRows: Awaited<ReturnType<typeof repo.listFreePlansExpiringBetween>> = [];
      const freeWindowExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: async () => {
          freeWindowRows = await repo.listFreePlansExpiringBetween({
            minExpiredTime: freeWindowStart,
            maxExpiredTime: freeWindowEnd
          });
        }
      });
      expect(freeWindowRows.map((row) => row._id)).toEqual([targetFreeId]);
      expect(
        freeWindowExplain.explain.usesIndex('fg_tsub_type_lvl_exp_v1'),
        JSON.stringify({
          stages: freeWindowExplain.explain.stages,
          stats: freeWindowExplain.explain.explain.executionStats
        })
      ).toBe(true);
      expect(freeWindowExplain.explain.hasCollscan).toBe(false);
      expect(freeWindowExplain.explain.explain.executionStats.nReturned).toBe(1);
      expect(freeWindowExplain.explain.explain.executionStats.totalKeysExamined).toBeLessThan(10);

      // 5. deleteExpiredByTypes：仍命中 type_1_expiredTime_-1_currentSubLevel_1，不扫描未过期积分包或过期免费套餐
      let rolledBackDeletedExtra = 0;
      const deleteExtraExplain = await captureAndExplainMongoQuery({
        model,
        method: 'deleteMany',
        run: async () => {
          await expect(
            runInTransaction(
              async (tx) => {
                rolledBackDeletedExtra = await repo.deleteExpiredByTypes({
                  types: [SubTypeEnum.extraPoints],
                  before: cutoff,
                  tx
                });
                throw new Error('rollback explain capture');
              },
              { repos: [TeamSubscriptionRepoToken] }
            )
          ).rejects.toThrow('rollback explain capture');
        }
      });
      expect(rolledBackDeletedExtra).toBe(2);
      expect(
        deleteExtraExplain.explain.usesIndex('type_1_expiredTime_-1_currentSubLevel_1'),
        JSON.stringify({
          stages: deleteExtraExplain.explain.stages,
          stats: deleteExtraExplain.explain.explain.executionStats
        })
      ).toBe(true);
      expect(deleteExtraExplain.explain.hasCollscan).toBe(false);
      expect(deleteExtraExplain.explain.explain.executionStats.nReturned).toBe(2);
      expect(deleteExtraExplain.explain.explain.executionStats.totalKeysExamined).toBeLessThan(10);

      // 5b. listExpiringSoon：仍按时间窗口命中原索引，不回扫 250 条历史过期免费套餐
      const expiringSoonExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: async () => {
          const rows = await repo.listExpiringSoon({
            startTime: new Date(now + 1),
            endTime: new Date(now + 2 * 3600 * 1000)
          });
          expect(rows.length).toBeGreaterThan(0);
        }
      });
      expect(
        expiringSoonExplain.explain.usesIndex('expiredTime_-1_currentSubLevel_1') ||
          expiringSoonExplain.explain.usesIndex('type_1_expiredTime_-1_currentSubLevel_1'),
        JSON.stringify({
          stages: expiringSoonExplain.explain.stages,
          stats: expiringSoonExplain.explain.explain.executionStats
        })
      ).toBe(true);
      expect(expiringSoonExplain.explain.hasCollscan).toBe(false);
      expect(expiringSoonExplain.explain.explain.executionStats.totalKeysExamined).toBeLessThan(20);

      // 6. 实际清理全部已过期付费与积分包后，仅剩 250 条历史过期免费套餐，常规空跑定时扫描仍命中 ESR 索引且零免费键扫描
      expect(
        await repo.deleteExpiredStandardByLevels({
          levels: paidLevels,
          before: cutoff
        })
      ).toBe(2);
      expect(
        await repo.deleteExpiredByTypes({
          types: [SubTypeEnum.extraPoints],
          before: cutoff
        })
      ).toBe(2);
      expect(
        await model.countDocuments({
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.free,
          expiredTime: { $lte: cutoff }
        })
      ).toBe(250);

      let emptyTrackRows: Awaited<ReturnType<typeof repo.listExpiredForTrack>> = [];
      const emptyTrackExplain = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: async () => {
          emptyTrackRows = await repo.listExpiredForTrack({
            before: cutoff,
            standardLevels: paidLevels
          });
        }
      });
      expect(emptyTrackRows).toEqual([]);
      expect(
        emptyTrackExplain.explain.usesIndex('fg_tsub_type_lvl_exp_v1'),
        JSON.stringify({
          stages: emptyTrackExplain.explain.stages,
          stats: emptyTrackExplain.explain.explain.executionStats
        })
      ).toBe(true);
      expect(
        emptyTrackExplain.explain.usesIndex('type_1_expiredTime_-1_currentSubLevel_1'),
        JSON.stringify({
          stages: emptyTrackExplain.explain.stages,
          stats: emptyTrackExplain.explain.explain.executionStats
        })
      ).toBe(true);
      expect(emptyTrackExplain.explain.hasCollscan).toBe(false);
      expect(emptyTrackExplain.explain.explain.executionStats.nReturned).toBe(0);
      expect(emptyTrackExplain.explain.explain.executionStats.totalKeysExamined).toBeLessThan(20);
    } finally {
      await harness.close();
    }
  });

  it('preserves all 5 readPreference modes on listByTeam and local readConcern on replica timer queries', async () => {
    const harness = await createMongoTestHarness({
      collections: [teamSubscriptionMongoCollection]
    });
    try {
      const repo = injectRepo(TeamSubscriptionRepoToken);
      const model = getDbRuntime('mongo').bindMongoModel<
        TeamSubscriptionMongoDoc,
        Model<TeamSubscriptionMongoDoc>
      >(teamSubscriptionMongoCollection);
      const teamId = createEntityId();
      const now = new Date();
      const future = new Date(now.getTime() + 3 * 24 * 3600 * 1000);

      await repo.create({
        data: {
          teamId,
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.basic,
          startTime: new Date(now.getTime() - 3600 * 1000),
          expiredTime: future,
          totalPoints: 1000,
          surplusPoints: 500
        }
      });

      const getReadPrefMode = (rp: unknown): unknown =>
        typeof rp === 'object' && rp !== null && 'mode' in rp ? rp.mode : rp;

      const originalCollectionFind = model.collection.find.bind(model.collection);
      const findSpy = vi.spyOn(model.collection, 'find');
      const findOneSpy = vi.spyOn(model.collection, 'findOne');
      try {
        // 1. listByTeam：保留五种显式 readPreference（单节点测试副本集下 secondary 仅拦截游标读取以验证驱动入参）
        for (const mode of [
          'primary',
          'primaryPreferred',
          'secondaryPreferred',
          'nearest'
        ] as const) {
          const rows = await repo.listByTeam({
            teamId,
            type: SubTypeEnum.standard,
            readPreference: mode
          });
          expect(rows).toHaveLength(1);
          const driverOpts = findSpy.mock.lastCall?.[1];
          expect(getReadPrefMode(driverOpts?.readPreference)).toBe(mode);
          expect(driverOpts?.readConcern).toBeUndefined();
        }

        findSpy.mockImplementationOnce((...args: Parameters<typeof model.collection.find>) => {
          const cursor = originalCollectionFind(...args);
          cursor.toArray = async () => [];
          return cursor;
        });
        await repo.listByTeam({
          teamId,
          type: SubTypeEnum.standard,
          readPreference: 'secondary'
        });
        expect(getReadPrefMode(findSpy.mock.lastCall?.[1]?.readPreference)).toBe('secondary');
        expect(findSpy.mock.lastCall?.[1]?.readConcern).toBeUndefined();

        // 事务内强制透传 session 并忽略 readPreference
        await runInTransaction(
          async (tx) => {
            await repo.listByTeam({
              teamId,
              type: SubTypeEnum.standard,
              readPreference: 'secondary',
              tx
            });
          },
          { repos: [TeamSubscriptionRepoToken] }
        );
        expect(findSpy.mock.lastCall?.[1]?.session).toBeDefined();
        expect(findSpy.mock.lastCall?.[1]?.readPreference).toBeUndefined();

        // 2. 定时任务副本查询：显式下发 readPreference=secondaryPreferred 与 readConcern={ level: 'local' }
        await repo.listExpiringSoon({
          startTime: now,
          endTime: new Date(now.getTime() + 8 * 24 * 3600 * 1000),
          useReadReplica: true
        });
        expect(getReadPrefMode(findSpy.mock.lastCall?.[1]?.readPreference)).toBe(
          'secondaryPreferred'
        );
        expect(findSpy.mock.lastCall?.[1]?.readConcern).toEqual({ level: 'local' });

        await repo.listFreePlansExpiringBetween({
          minExpiredTime: new Date(now.getTime() - 24 * 3600 * 1000),
          maxExpiredTime: future,
          useReadReplica: true
        });
        expect(getReadPrefMode(findSpy.mock.lastCall?.[1]?.readPreference)).toBe(
          'secondaryPreferred'
        );
        expect(findSpy.mock.lastCall?.[1]?.readConcern).toEqual({ level: 'local' });

        // hasPaidSubscription 默认强制读主库，且不注入 local readConcern
        await repo.hasPaidSubscription({ teamId });
        expect(getReadPrefMode(findOneSpy.mock.lastCall?.[1]?.readPreference)).toBe('primary');
        expect(findOneSpy.mock.lastCall?.[1]?.readConcern).toBeUndefined();

        await repo.hasPaidSubscription({ teamId, useReadReplica: false });
        expect(getReadPrefMode(findOneSpy.mock.lastCall?.[1]?.readPreference)).toBe('primary');
        expect(findOneSpy.mock.lastCall?.[1]?.readConcern).toBeUndefined();

        await repo.hasPaidSubscription({ teamId, useReadReplica: true });
        expect(getReadPrefMode(findOneSpy.mock.lastCall?.[1]?.readPreference)).toBe(
          'secondaryPreferred'
        );

        await runInTransaction(
          async (tx) => {
            await repo.hasPaidSubscription({ teamId, useReadReplica: true, tx });
            await repo.listExpiringSoon({
              startTime: now,
              endTime: new Date(now.getTime() + 8 * 24 * 3600 * 1000),
              useReadReplica: true,
              tx
            });
          },
          { repos: [TeamSubscriptionRepoToken] }
        );
        expect(findOneSpy.mock.lastCall?.[1]?.session).toBeDefined();
        expect(findOneSpy.mock.lastCall?.[1]?.readConcern).toBeUndefined();
        expect(findSpy.mock.lastCall?.[1]?.session).toBeDefined();
        expect(findSpy.mock.lastCall?.[1]?.readConcern).toBeUndefined();
      } finally {
        findSpy.mockRestore();
        findOneSpy.mockRestore();
      }
    } finally {
      await harness.close();
    }
  });

  it('supports bridged Mongo ClientSessions (co-transactional teams rollback) and OceanBase L0 DDL + closed-runtime guards', async () => {
    const harness: MongoTestHarness = await createMongoTestHarness({
      collections: [teamSubscriptionMongoCollection]
    });
    try {
      const repo = injectRepo(TeamSubscriptionRepoToken);
      const teamId = createEntityId();
      const future = new Date(Date.now() + 7 * 24 * 3600 * 1000);

      await runInTransaction(
        async (tx) => {
          await repo.create({
            data: {
              teamId,
              type: SubTypeEnum.standard,
              currentSubLevel: StandardSubLevelEnum.free,
              expiredTime: future,
              totalPoints: 100,
              surplusPoints: 100
            },
            tx
          });
        },
        { repos: [TeamSubscriptionRepoToken] }
      );

      // 验证桥接原生 ClientSession 与存量 teams 集合共享事务并原子回滚
      const teamsCollection = harness.client.connection.db!.collection('teams');
      const teamOid = new Types.ObjectId(teamId);
      await teamsCollection.insertOne({ _id: teamOid, balance: 1000 });
      const activeSession = await harness.client.startSession();
      try {
        await expect(
          activeSession.withTransaction(async () => {
            const managed = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: activeSession
            });
            try {
              await teamsCollection.updateOne(
                { _id: teamOid },
                { $set: { balance: 0 } },
                { session: activeSession }
              );
              await repo.create({
                data: {
                  teamId,
                  type: SubTypeEnum.extraPoints,
                  expiredTime: future,
                  totalPoints: 500,
                  surplusPoints: 500
                },
                tx: managed.session
              });
              throw new Error('abort co-transactional balance conversion');
            } finally {
              managed.dispose('aborted');
            }
          })
        ).rejects.toThrow('abort co-transactional balance conversion');

        expect((await teamsCollection.findOne({ _id: teamOid }))?.balance).toBe(1000);
        expect(await repo.hasPaidSubscription({ teamId })).toBe(false);
      } finally {
        await activeSession.endSession();
      }
    } finally {
      await harness.close();
    }

    expect(TEAM_SUBSCRIPTION_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `team_subscriptions`'
    );
    expect(TEAM_SUBSCRIPTION_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_tsub_team_std_level` (`team_id`, `standard_sub_level`)'
    );
    expect(TEAM_SUBSCRIPTION_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );
    expect(TEAM_SUBSCRIPTION_OCEANBASE_DDL).not.toContain('explicit_null_mask');

    const { db, queries } = createMockOceanBaseKysely(() => ({ rows: [] }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });
    const obRepo = injectRepo(TeamSubscriptionRepoToken);
    const id = createEntityId();
    const now = new Date();
    const future = new Date(now.getTime() + 7 * 24 * 3600 * 1000);

    const closedCalls = [
      obRepo.findById.bind(obRepo, { id }),
      obRepo.findByTeamAndStandardLevel.bind(obRepo, {
        teamId: id,
        level: StandardSubLevelEnum.free
      }),
      obRepo.listByTeam.bind(obRepo, { teamId: id }),
      obRepo.hasPaidSubscription.bind(obRepo, { teamId: id }),
      obRepo.findAdminPage.bind(obRepo, {}),
      obRepo.listExpiredForTrack.bind(obRepo, { before: now, standardLevels: [] }),
      obRepo.listExpiredNonFreeStandardPlans.bind(obRepo, { before: now }),
      obRepo.listStandardPlanCandidates.bind(obRepo, {
        teamIds: [id],
        durationField: 'auditLogStoreDuration'
      }),
      obRepo.listExpiringSoon.bind(obRepo, { startTime: now, endTime: future }),
      obRepo.listFreePlansExpiringBetween.bind(obRepo, {
        minExpiredTime: now,
        maxExpiredTime: future
      }),
      obRepo.listTeamIdsWithMultipleActivePlans.bind(obRepo, { activeAfter: now }),
      obRepo.create.bind(obRepo, {
        data: { teamId: id, type: SubTypeEnum.extraPoints, expiredTime: future }
      }),
      obRepo.updateById.bind(obRepo, { id, data: { surplusPoints: 10 } }),
      obRepo.updateFirstStandardPlanByTeam.bind(obRepo, {
        teamId: id,
        data: { surplusPoints: 10 }
      }),
      obRepo.incrementEarliestAvailablePoints.bind(obRepo, {
        teamId: id,
        standardPlanIds: [],
        delta: -10
      }),
      obRepo.incrementStandardPlanPoints.bind(obRepo, { teamId: id, id, delta: -10 }),
      obRepo.deleteByTeam.bind(obRepo, { teamId: id }),
      obRepo.deleteByTeamAndStandardLevel.bind(obRepo, {
        teamId: id,
        level: StandardSubLevelEnum.free
      }),
      obRepo.deleteExpiredByTypes.bind(obRepo, { types: [SubTypeEnum.extraPoints], before: now }),
      obRepo.deleteExpiredStandardByLevels.bind(obRepo, {
        levels: [StandardSubLevelEnum.basic],
        before: now
      })
    ];

    expect(await obRepo.findById({ id })).toBeNull();
    expect(queries[0]?.sql).toContain('from `team_subscriptions`');

    await closeDbRuntime();
    for (const call of closedCalls) {
      await expect(call()).rejects.toThrow(DbConfigurationError);
    }

    // 验证 listByTeam 显式 readPreference 路由优先级（无 tx 优先显式偏好，有 tx 固定主连接）
    const primaryMock = createMockOceanBaseKysely(() => ({ rows: [] }));
    const replicaMock = createMockOceanBaseKysely(() => ({ rows: [] }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: ({ useReadReplica }) =>
        useReadReplica ? replicaMock.db : primaryMock.db
    });
    const routedRepo = injectRepo(TeamSubscriptionRepoToken);
    await routedRepo.listByTeam({ teamId: id, readPreference: 'primary', useReadReplica: true });
    expect(primaryMock.queries).toHaveLength(1);
    expect(replicaMock.queries).toHaveLength(0);

    await routedRepo.listByTeam({ teamId: id, readPreference: 'secondary' });
    expect(primaryMock.queries).toHaveLength(1);
    expect(replicaMock.queries).toHaveLength(1);

    const obManaged = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: primaryMock.db
    });
    try {
      await routedRepo.listByTeam({
        teamId: id,
        readPreference: 'secondary',
        tx: obManaged.session
      });
      expect(primaryMock.queries).toHaveLength(2);
      expect(replicaMock.queries).toHaveLength(1);
    } finally {
      obManaged.dispose('committed');
    }
  });

  it('validates teamModelRequestsPerMinute write bounds and preserves undefined, 0, positive, and explicit null on Mongo', async () => {
    for (const invalidValue of [-1, 0.5, Number.POSITIVE_INFINITY, Number.NaN]) {
      const createRes = CreateTeamSubscriptionWriteSchema.safeParse({
        teamId: createEntityId(),
        type: SubTypeEnum.standard,
        expiredTime: new Date('2099-01-01T00:00:00.000Z'),
        teamModelRequestsPerMinute: invalidValue
      });
      expect(createRes.success).toBe(false);
      if (!createRes.success) {
        expect(createRes.error.issues[0]?.path).toEqual(['teamModelRequestsPerMinute']);
      }

      const updateRes = UpdateTeamSubscriptionWriteSchema.safeParse({
        teamModelRequestsPerMinute: invalidValue
      });
      expect(updateRes.success).toBe(false);
      if (!updateRes.success) {
        expect(updateRes.error.issues[0]?.path).toEqual(['teamModelRequestsPerMinute']);
      }
    }

    const harness = await createMongoTestHarness({
      collections: [teamSubscriptionMongoCollection]
    });
    try {
      const repo = injectRepo(TeamSubscriptionRepoToken);
      const teamId = createEntityId();
      const expiredTime = new Date('2099-01-01T00:00:00.000Z');

      const createdDefault = await repo.create({
        data: {
          teamId,
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.basic,
          expiredTime
        }
      });
      expect(createdDefault.teamModelRequestsPerMinute).toBeUndefined();
      expect(Object.hasOwn(createdDefault, 'teamModelRequestsPerMinute')).toBe(false);

      expect(
        await repo.updateById({
          id: createdDefault._id,
          data: { teamModelRequestsPerMinute: 0 }
        })
      ).toBe(true);
      expect((await repo.findById({ id: createdDefault._id }))?.teamModelRequestsPerMinute).toBe(0);

      expect(
        await repo.updateById({
          id: createdDefault._id,
          data: { maxApp: 50 }
        })
      ).toBe(true);
      const afterOtherUpdate = await repo.findById({ id: createdDefault._id });
      expect(afterOtherUpdate?.maxApp).toBe(50);
      expect(afterOtherUpdate?.teamModelRequestsPerMinute).toBe(0);

      expect(
        await repo.updateById({
          id: createdDefault._id,
          data: { teamModelRequestsPerMinute: 120 }
        })
      ).toBe(true);
      expect((await repo.findById({ id: createdDefault._id }))?.teamModelRequestsPerMinute).toBe(
        120
      );

      expect(
        await repo.updateById({
          id: createdDefault._id,
          data: { teamModelRequestsPerMinute: null }
        })
      ).toBe(true);
      const afterNull = await repo.findById({ id: createdDefault._id });
      expect(afterNull?.teamModelRequestsPerMinute).toBeNull();
      expect(Object.hasOwn(afterNull!, 'teamModelRequestsPerMinute')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('rejects MongoDB $inc on explicit null surplusPoints with code 14 while incrementing missing surplusPoints from 0', async () => {
    const harness = await createMongoTestHarness({
      collections: [teamSubscriptionMongoCollection]
    });
    try {
      const repo = injectRepo(TeamSubscriptionRepoToken);
      const teamId = createEntityId();
      const explicitNullPlanId = createEntityId();
      const missingPointsPlanId = createEntityId();
      const startTime = new Date('2026-10-01T00:00:00.000Z');
      const expiredTime = new Date('2099-01-01T00:00:00.000Z');
      const collection = harness.client.connection.db!.collection(TeamSubscriptionCollectionName);

      await collection.insertMany([
        {
          _id: new Types.ObjectId(explicitNullPlanId),
          teamId: new Types.ObjectId(teamId),
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.advanced,
          startTime,
          expiredTime,
          surplusPoints: null
        },
        {
          _id: new Types.ObjectId(missingPointsPlanId),
          teamId: new Types.ObjectId(teamId),
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.custom,
          startTime,
          expiredTime
        }
      ]);

      let nullPointsErr: unknown;
      try {
        await repo.incrementStandardPlanPoints({
          teamId,
          id: explicitNullPlanId,
          delta: -5
        });
      } catch (err) {
        nullPointsErr = err;
      }
      expect(hasDbErrorCode(nullPointsErr, 14)).toBe(true);
      expect((await repo.findById({ id: explicitNullPlanId }))?.surplusPoints).toBeNull();

      expect(
        await repo.incrementStandardPlanPoints({
          teamId,
          id: missingPointsPlanId,
          delta: 7
        })
      ).toBe(true);
      expect((await repo.findById({ id: missingPointsPlanId }))?.surplusPoints).toBe(7);
    } finally {
      await harness.close();
    }
  });
});
