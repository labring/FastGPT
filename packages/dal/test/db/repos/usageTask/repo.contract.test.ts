import { createHash } from 'node:crypto';
import type { CompiledQuery } from 'kysely';
import { sql, type Kysely } from 'kysely';
import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UsageItemTypeEnum, UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamSubscriptionRepoToken } from '@fastgpt/dal/db/repos/teamSubscription/repo';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import { UsageTaskRepoToken } from '@fastgpt/dal/db/repos/usageTask/repo';
import type { StoredUsage } from '@fastgpt/dal/db/repos/usageTask/repo.type';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  explainCapturedOceanBaseQueries,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import {
  usageTaskMongoCollection,
  type UsageTaskDoc
} from '../../../../db/repos/usageTask/mongo/schema';
import {
  USAGE_TASK_OCEANBASE_DDL,
  UsageTaskTableName,
  type UsageTaskDatabase
} from '../../../../db/repos/usageTask/oceanbase/table';

const buildCanonicalHash = (value: unknown): string => {
  const stringifySorted = (node: unknown): string => {
    if (node instanceof Date) {
      return JSON.stringify(node.toISOString());
    }
    if (node === null || typeof node !== 'object') {
      return JSON.stringify(node);
    }
    if (Array.isArray(node)) {
      return `[${node.map((item) => (item === undefined ? 'null' : stringifySorted(item))).join(',')}]`;
    }
    const entries: string[] = [];
    for (const key of Object.keys(node).sort()) {
      const prop = Reflect.get(node, key);
      if (prop !== undefined) {
        entries.push(`${JSON.stringify(key)}:${stringifySorted(prop)}`);
      }
    }
    return `{${entries.join(',')}}`;
  };
  return createHash('sha256').update(stringifySorted(value)).digest('hex');
};

const makeAppendEvent = (overrides: Partial<StoredUsage> = {}): StoredUsage =>
  ({
    eventId: createEntityId(),
    teamId: createEntityId(),
    usageId: createEntityId(),
    occurredAt: new Date('2026-12-10T08:00:00.000Z'),
    detailMode: 'append',
    items: [{ moduleName: 'Chat', amount: 1.5, inputTokens: 100 }],
    ...overrides
  }) as StoredUsage;

describe('UsageTaskRepository OceanBase DDL, L0 SQL & runtime boundaries', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDL with fg_ pending/expiry indexes', () => {
    expect(USAGE_TASK_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `usage_tasks`');
    expect(USAGE_TASK_OCEANBASE_DDL).toContain('`team_id` VARCHAR(64) NOT NULL');
    expect(USAGE_TASK_OCEANBASE_DDL).toContain(
      'KEY `fg_usage_task_team_status_ctime` (`team_id`, `status`, `created_at`, `_id`)'
    );
    expect(USAGE_TASK_OCEANBASE_DDL).toContain(
      'KEY `fg_usage_task_status_team` (`status`, `team_id`)'
    );
    expect(USAGE_TASK_OCEANBASE_DDL).toContain('KEY `fg_usage_task_expiry` (`expires_at`, `_id`)');
    expect(USAGE_TASK_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');
  });

  it('enforces line-1 runtime and foreign-dialect DbSession guards on OceanBase and Mongo', async () => {
    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.startsWith('insert ignore into')) {
        return { rows: [], numAffectedRows: 1n };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(UsageTaskRepoToken);
    const event = makeAppendEvent();
    expect(await repo.register(event)).toBe(true);
    expect(queries[0]?.sql).toContain('insert ignore into `usage_tasks`');

    const foreignMongo = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: undefined
    });
    const wrongDatasourceOb = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'log',
      nativeTx: db
    });
    try {
      for (const badTx of [foreignMongo.session, wrongDatasourceOb.session]) {
        await expect(repo.register(event, badTx)).rejects.toThrow(DbConfigurationError);
        await expect(repo.hasPending(event.teamId, badTx)).rejects.toThrow(DbConfigurationError);
        await expect(repo.readBatch(event.teamId, 10, badTx)).rejects.toThrow(DbConfigurationError);
        await expect(repo.settle(event.teamId, [], badTx)).rejects.toThrow(DbConfigurationError);
        await expect(repo.block(event.teamId, [], 'reason', badTx)).rejects.toThrow(
          DbConfigurationError
        );
      }
    } finally {
      foreignMongo.dispose('aborted');
      wrongDatasourceOb.dispose('aborted');
    }

    const harness = await createMongoTestHarness({ collections: [usageTaskMongoCollection] });
    try {
      const mongoRepo = injectRepo(UsageTaskRepoToken);
      const register = mongoRepo.register.bind(mongoRepo);
      const pendingTeams = mongoRepo.pendingTeams.bind(mongoRepo);
      await register(event);
      const iterator = pendingTeams()[Symbol.asyncIterator]();
      await closeDbRuntime();
      await expect(iterator.next()).rejects.toThrow(DbConfigurationError);
      await expect(register({ ...event, teamId: '' })).rejects.toThrow(DbConfigurationError);
    } finally {
      await harness.close();
    }
  });

  it('fails closed before entering callback for mixed OB+Mongo transaction token sets in hybrid mode', async () => {
    const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      fallbackMongo: {
        mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt'
      },
      oceanBaseExecutorResolver: () => db
    });

    const mixedTokenSets = [
      // Pro settlement.ts:233-239
      [
        UsageTaskRepoToken,
        UsageRepoToken,
        UsageItemRepoToken,
        TeamSubscriptionRepoToken,
        TeamRepoToken
      ],
      // Main delete/processor.ts:155
      [UsageTaskRepoToken, TeamSubscriptionRepoToken, TeamRepoToken],
      // Main reTrainingCollection.ts:110
      [DatasetCollectionRepoToken, UsageRepoToken, UsageItemRepoToken, S3TtlRepoToken]
    ] as const;

    for (const repos of mixedTokenSets) {
      const callback = vi.fn(async () => 'should-not-run');
      await expect(runInTransaction(callback, { repos: [...repos] })).rejects.toThrow(
        DbConfigurationError
      );
      expect(callback).not.toHaveBeenCalled();
    }
  });
});

describe('UsageTaskRepository dual-engine contract suite', () => {
  const backends = createContractBackends({
    mongoCollections: [usageTaskMongoCollection],
    oceanBaseTables: [UsageTaskTableName],
    oceanBaseDdls: [USAGE_TASK_OCEANBASE_DDL]
  });

  const getOceanBaseDb = () =>
    getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
      datasource: 'main',
      useReadReplica: false
    }) as Kysely<UsageTaskDatabase>;

  describe.each(backends)('$name backend', (backend) => {
    let ctx!: ContractBackendContext;
    const repo = injectRepo(UsageTaskRepoToken);

    beforeAll(async () => {
      ctx = await backend.setup();
    }, 60_000);

    beforeEach(async () => {
      await ctx.clearAll();
    });

    afterAll(async () => {
      await backend.teardown();
    }, 60_000);

    it('registers idempotently regardless of key order, detects ID conflicts, and handles create/append/aggregate modes', async () => {
      const teamId = createEntityId();
      const createEventId = createEntityId();
      const appendEvent = makeAppendEvent({
        teamId,
        occurredAt: new Date('2026-12-10T08:05:00.000Z')
      });
      const createEvent: StoredUsage = {
        eventId: createEventId,
        teamId,
        occurredAt: new Date('2026-12-10T08:00:00.000Z'),
        detailMode: 'create',
        usage: {
          tmbId: createEntityId(),
          source: UsageSourceEnum.api,
          appName: 'Billing App',
          totalPoints: 5,
          list: [{ moduleName: 'LLM', amount: 5, inputTokens: 200 }]
        }
      };

      expect(await repo.register(createEvent)).toBe(true);
      expect(await repo.register(appendEvent)).toBe(true);

      // 重试传入不同对象属性顺序但语义相同的载荷，应幂等返回 true
      const reorderedAppend = {
        items: appendEvent.items,
        detailMode: appendEvent.detailMode,
        occurredAt: appendEvent.occurredAt,
        usageId: appendEvent.usageId,
        teamId: appendEvent.teamId,
        eventId: appendEvent.eventId
      } as StoredUsage;
      expect(await repo.register(reorderedAppend)).toBe(true);

      // 同 eventId 不同内容必须抛冲突异常
      await expect(
        repo.register(
          makeAppendEvent({
            eventId: appendEvent.eventId,
            teamId,
            items: [{ moduleName: 'Tampered', amount: 99 }]
          })
        )
      ).rejects.toThrow('Usage event ID conflict');

      await runInTransaction(
        async (tx) => {
          expect(await repo.hasPending(teamId, tx)).toBe(true);
          const batch1 = await repo.readBatch(teamId, 1, tx);
          expect(batch1.events).toHaveLength(1);
          expect(batch1.events[0]).toEqual(createEvent);
          expect(batch1.hasMore).toBe(true);

          const batchAll = await repo.readBatch(teamId, 10, tx);
          expect(batchAll.events).toEqual([createEvent, appendEvent]);
          expect(batchAll.invalid).toEqual([]);
          expect(batchAll.hasMore).toBe(false);

          await repo.settle(teamId, [createEvent], tx);
        },
        { repos: [UsageTaskRepoToken] }
      );

      // 已结算事件再次 register 返回 false（不再处于 pending），且可被同 team 重新读取剩余 pending
      expect(await repo.register(createEvent)).toBe(false);

      if (ctx.dialect === 'mongo') {
        const model = getDbRuntime('mongo').bindMongoModel<UsageTaskDoc, Model<UsageTaskDoc>>(
          usageTaskMongoCollection
        );
        const settledDoc = await model.collection.findOne({
          _id: new Types.ObjectId(createEventId)
        });
        expect(settledDoc?.status).toBe('settled');
        expect(settledDoc?.usageId).toBe(createEventId);
        expect(settledDoc?.payload).toBeUndefined();
        expect(settledDoc?.expiresAt?.getTime()).toBe(
          settledDoc!.settledAt!.getTime() + 24 * 3600_000
        );
      } else {
        const settledRow = await getOceanBaseDb()
          .selectFrom(UsageTaskTableName)
          .selectAll()
          .where('_id', '=', createEventId)
          .executeTakeFirstOrThrow();
        expect(settledRow.status).toBe('settled');
        expect(settledRow.usage_id).toBe(createEventId);
        expect(settledRow.payload_json).toBeNull();
        expect(settledRow.expires_at?.getTime()).toBe(
          settledRow.settled_at!.getTime() + 24 * 3600_000
        );
      }
    });

    it('isolates invalid payloads/hashes in readBatch, enforces detail/byte batch limits, and handles block/settle rollbacks', async () => {
      const teamA = createEntityId();
      const teamB = createEntityId();
      const validEvent = makeAppendEvent({
        teamId: teamA,
        occurredAt: new Date('2026-12-10T08:01:00.000Z')
      });
      const tamperedId = createEntityId();
      const badSchemaId = createEntityId();

      await repo.register(validEvent);

      const tamperedPayload = {
        eventId: tamperedId,
        teamId: teamA,
        usageId: createEntityId(),
        occurredAt: new Date('2026-12-10T08:02:00.000Z').toISOString(),
        detailMode: 'append',
        items: [{ moduleName: 'Modified', amount: 10 }]
      };
      const originalHash = buildCanonicalHash({
        ...tamperedPayload,
        items: [{ moduleName: 'Original', amount: 1 }]
      });

      const badSchemaPayload = {
        eventId: badSchemaId,
        teamId: teamA,
        usageId: createEntityId(),
        occurredAt: 'not-a-date',
        detailMode: 'append',
        items: [{ moduleName: 'BadDate', amount: 1 }]
      };
      const badSchemaHash = buildCanonicalHash(badSchemaPayload);

      await ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: 'usage_tasks',
              row: {
                _id: new Types.ObjectId(tamperedId),
                teamId: teamA,
                createdAt: new Date(Date.now() + 1000),
                payloadHash: originalHash,
                status: 'pending',
                payload: {
                  ...tamperedPayload,
                  occurredAt: new Date(tamperedPayload.occurredAt)
                }
              }
            }
          : {
              table: UsageTaskTableName,
              row: {
                _id: tamperedId,
                team_id: teamA,
                created_at: new Date(Date.now() + 1000),
                payload_hash: originalHash,
                status: 'pending',
                payload_json: JSON.stringify(tamperedPayload)
              }
            }
      );

      await ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: 'usage_tasks',
              row: {
                _id: new Types.ObjectId(badSchemaId),
                teamId: teamA,
                createdAt: new Date(Date.now() + 2000),
                payloadHash: badSchemaHash,
                status: 'pending',
                payload: badSchemaPayload
              }
            }
          : {
              table: UsageTaskTableName,
              row: {
                _id: badSchemaId,
                team_id: teamA,
                created_at: new Date(Date.now() + 2000),
                payload_hash: badSchemaHash,
                status: 'pending',
                payload_json: JSON.stringify(badSchemaPayload)
              }
            }
      );

      // 另一团队不应混入 teamA 的读批或结算操作
      const foreignEvent = makeAppendEvent({ teamId: teamB });
      await repo.register(foreignEvent);

      await expect(
        runInTransaction(
          async (tx) => {
            const batch = await repo.readBatch(teamA, 10, tx);
            expect(batch.events).toEqual([validEvent]);
            expect(batch.invalid.sort()).toEqual([badSchemaId, tamperedId].sort());
            expect(batch.hasMore).toBe(false);

            await repo.block(teamA, batch.invalid, 'hash_or_schema_invalid', tx);
            await repo.settle(teamA, batch.events, tx);

            // 跨租户与重复/不存在 ID 必须抛出 count mismatch 并回滚整笔事务
            await expect(repo.settle(teamA, [foreignEvent], tx)).rejects.toThrow(
              'Usage settlement count mismatch'
            );
            throw new Error('force rollback');
          },
          { repos: [UsageTaskRepoToken] }
        )
      ).rejects.toThrow('force rollback');

      await runInTransaction(
        async (tx) => {
          expect(await repo.hasPending(teamA, tx)).toBe(true);
          const afterRollback = await repo.readBatch(teamA, 10, tx);
          expect(afterRollback.events).toEqual([validEvent]);
          expect(afterRollback.invalid.sort()).toEqual([badSchemaId, tamperedId].sort());

          await expect(repo.block(teamA, [foreignEvent.eventId], 'bad', tx)).rejects.toThrow(
            'Usage block count mismatch'
          );
          await repo.block(teamA, afterRollback.invalid, 'bad_payload', tx);
          await repo.settle(teamA, afterRollback.events, tx);
          expect(await repo.hasPending(teamA, tx)).toBe(false);
        },
        { repos: [UsageTaskRepoToken] }
      );

      // 验证超过 1000 条明细上限的同批截断与 hasMore
      const limitTeam = createEntityId();
      const [firstA, ...restA] = Array.from({ length: 600 }, (_, i) => ({
        moduleName: `M${i}`,
        amount: 1
      }));
      const [firstB, ...restB] = Array.from({ length: 500 }, (_, i) => ({
        moduleName: `N${i}`,
        amount: 1
      }));
      const firstLarge = makeAppendEvent({
        teamId: limitTeam,
        items: [firstA!, ...restA]
      });
      const secondLarge = makeAppendEvent({
        teamId: limitTeam,
        items: [firstB!, ...restB]
      });
      await repo.register(firstLarge);
      await repo.register(secondLarge);

      await runInTransaction(
        async (tx) => {
          const capped = await repo.readBatch(limitTeam, 10, tx);
          expect(capped.events).toEqual([firstLarge]);
          expect(capped.hasMore).toBe(true);
        },
        { repos: [UsageTaskRepoToken] }
      );
    });

    it('paginates pendingTeams (>100 teams) deterministically and isolates expired credentials in OceanBase', async () => {
      const teamIds = Array.from({ length: 105 }, () => createEntityId()).sort();
      const settledTeam = createEntityId();
      const settledEvent = makeAppendEvent({ teamId: settledTeam });
      await repo.register(settledEvent);
      await runInTransaction(async (tx) => repo.settle(settledTeam, [settledEvent], tx), {
        repos: [UsageTaskRepoToken]
      });

      // 分批并发登记 105 个不同团队的 pending 任务，验证 pendingTeams 多页游标（batchSize=100）完整性
      await Promise.all(
        teamIds.map((teamId) =>
          repo.register({
            eventId: createEntityId(),
            teamId,
            occurredAt: new Date(),
            detailMode: 'aggregate',
            usageId: createEntityId(),
            items: [
              {
                itemType: UsageItemTypeEnum.training_vector,
                modelId: createEntityId(),
                amount: 1,
                inputTokens: 10
              }
            ]
          })
        )
      );

      const discoveredTeams: string[] = [];
      for await (const teamId of repo.pendingTeams()) {
        discoveredTeams.push(teamId);
      }
      expect(discoveredTeams).toHaveLength(teamIds.length);
      expect([...discoveredTeams].sort()).toEqual(teamIds);
      if (ctx.dialect === 'oceanbase') {
        expect(discoveredTeams).toEqual(teamIds);
      }
      expect(discoveredTeams).not.toContain(settledTeam);

      if (ctx.dialect === 'oceanbase') {
        const expiredId = createEntityId();
        const expiredTeam = createEntityId();
        const past = new Date(Date.now() - 60_000);
        await ctx.insertRawRow({
          table: UsageTaskTableName,
          row: {
            _id: expiredId,
            team_id: expiredTeam,
            created_at: past,
            payload_hash: buildCanonicalHash({ old: true }),
            status: 'settled',
            payload_json: null,
            usage_id: expiredId,
            settled_at: past,
            expires_at: past
          }
        });

        await runInTransaction(
          async (tx) => {
            expect(await repo.hasPending(expiredTeam, tx)).toBe(false);
            expect((await repo.readBatch(expiredTeam, 10, tx)).events).toEqual([]);
          },
          { repos: [UsageTaskRepoToken] }
        );

        // 已过期凭据被同一 eventId 重新登记时，可复位为 pending
        const reusedEvent = makeAppendEvent({ eventId: expiredId, teamId: expiredTeam });
        expect(await repo.register(reusedEvent)).toBe(true);
        await runInTransaction(
          async (tx) => {
            expect(await repo.hasPending(expiredTeam, tx)).toBe(true);
            expect((await repo.readBatch(expiredTeam, 10, tx)).events).toEqual([reusedEvent]);
          },
          { repos: [UsageTaskRepoToken] }
        );

        // 过期 pending 任务反例：即使尚未物理清理，所有读/抢占/阻塞/结算路径均不可见
        const expiredPendingEvent = makeAppendEvent({
          eventId: createEntityId(),
          teamId: createEntityId()
        });
        await ctx.insertRawRow({
          table: UsageTaskTableName,
          row: {
            _id: expiredPendingEvent.eventId,
            team_id: expiredPendingEvent.teamId,
            created_at: past,
            payload_hash: buildCanonicalHash(expiredPendingEvent),
            status: 'pending',
            payload_json: JSON.stringify(expiredPendingEvent),
            expires_at: past
          }
        });
        const activeTeamsAfterExpiredPending: string[] = [];
        for await (const tid of repo.pendingTeams()) {
          activeTeamsAfterExpiredPending.push(tid);
        }
        expect(activeTeamsAfterExpiredPending).not.toContain(expiredPendingEvent.teamId);
        await runInTransaction(
          async (tx) => {
            expect(await repo.hasPending(expiredPendingEvent.teamId, tx)).toBe(false);
            expect(await repo.readBatch(expiredPendingEvent.teamId, 10, tx)).toEqual({
              events: [],
              invalid: [],
              hasMore: false
            });
            await expect(
              repo.block(expiredPendingEvent.teamId, [expiredPendingEvent.eventId], 'late', tx)
            ).rejects.toThrow('Usage block count mismatch');
            await expect(
              repo.settle(expiredPendingEvent.teamId, [expiredPendingEvent], tx)
            ).rejects.toThrow('Usage settlement count mismatch');
          },
          { repos: [UsageTaskRepoToken] }
        );

        // settle 大小写 24-hex eventId 归一化命中 & block/settle 非法 ID 写前零 SQL 拒绝（ZodError）
        const upperTeamId = createEntityId();
        const upperEvent = makeAppendEvent({ teamId: upperTeamId });
        expect(await repo.register(upperEvent)).toBe(true);
        const obDb = getOceanBaseDb();
        await runInTransaction(
          async (tx) => {
            const executorProto = Object.getPrototypeOf(obDb.getExecutor()) as {
              executeQuery: (compiled: CompiledQuery) => Promise<unknown>;
            };
            const preWriteSpy = vi.spyOn(executorProto, 'executeQuery');
            try {
              await expect(repo.block(upperTeamId, ['invalid-id'], 'bad', tx)).rejects.toThrow(
                ZodError
              );
              await expect(
                repo.settle(upperTeamId, [{ ...upperEvent, eventId: 'invalid-id' }], tx)
              ).rejects.toThrow(ZodError);
              await expect(
                repo.settle(
                  upperTeamId,
                  [{ ...upperEvent, usageId: 'invalid-id' } as StoredUsage],
                  tx
                )
              ).rejects.toThrow(ZodError);
              expect(preWriteSpy).not.toHaveBeenCalled();
            } finally {
              preWriteSpy.mockRestore();
            }
            await repo.settle(
              upperTeamId,
              [{ ...upperEvent, eventId: upperEvent.eventId.toUpperCase() }],
              tx
            );
            expect(await repo.hasPending(upperTeamId, tx)).toBe(false);
          },
          { repos: [UsageTaskRepoToken] }
        );

        // 真实 SeekDB EXPLAIN 验证（含读写与过期复用）
        await sql.raw(`ANALYZE TABLE \`${UsageTaskTableName}\``).execute(obDb);
        const explain = (run: () => Promise<unknown>) =>
          explainCapturedOceanBaseQueries({ db: obDb, includeTransactions: true, run }).then(
            (res) => res.map((r) => r.plan)
          );

        const [pendingTeamsPlan] = await explain(async () => {
          for await (const _ of repo.pendingTeams()) {
            break;
          }
        });
        expect(pendingTeamsPlan).toContain('fg_usage_task_status_team');
        // 过期键复用 register（insert ignore -> update reset）先在事务外提交，避免池连接更新不可见
        const reusableEvent = makeAppendEvent({ teamId: expiredTeam });
        expect(await repo.register(reusableEvent)).toBe(true);
        await runInTransaction((tx) => repo.settle(expiredTeam, [reusableEvent], tx), {
          repos: [UsageTaskRepoToken]
        });
        await obDb
          .updateTable(UsageTaskTableName)
          .set({ expires_at: new Date(Date.now() - 60_000) })
          .where('_id', '=', reusableEvent.eventId)
          .execute();
        const blockEvent = makeAppendEvent({ teamId: expiredTeam });
        expect(await repo.register(blockEvent)).toBe(true);

        await runInTransaction(
          async (tx) => {
            const [hasPendingPlan] = await explain(() => repo.hasPending(expiredTeam, tx));
            expect(hasPendingPlan).toContain('fg_usage_task_team_status_ctime');
            const [readBatchPlan] = await explain(() => repo.readBatch(expiredTeam, 10, tx));
            expect(readBatchPlan).toContain('fg_usage_task_team_status_ctime');

            const registerReusePlans = await explain(() => repo.register(reusableEvent, tx));
            expect(registerReusePlans.length).toBeGreaterThanOrEqual(2);
            expect(registerReusePlans.every((p) => !p.includes('TABLE FULL SCAN'))).toBe(true);

            // block / settle 写路径 EXPLAIN（均走主键/范围定位）
            const settlePlans = await explain(() => repo.settle(expiredTeam, [reusableEvent], tx));
            expect(settlePlans.length).toBeGreaterThanOrEqual(1);
            expect(settlePlans.every((p) => !p.includes('TABLE FULL SCAN'))).toBe(true);

            const blockPlans = await explain(() =>
              repo.block(expiredTeam, [blockEvent.eventId], 'explain-reason', tx)
            );
            expect(blockPlans.length).toBeGreaterThanOrEqual(1);
            expect(blockPlans.every((p) => !p.includes('TABLE FULL SCAN'))).toBe(true);
          },
          { repos: [UsageTaskRepoToken] }
        );

        // 81,921 字节 reason 写后回读无截断
        const longReasonTeam = createEntityId();
        const longReasonEvent = makeAppendEvent({ teamId: longReasonTeam });
        const longReason = '因'.repeat(27_307);
        await runInTransaction(
          async (tx) => {
            await repo.register(longReasonEvent, tx);
            await repo.block(longReasonTeam, [longReasonEvent.eventId], longReason, tx);
          },
          { repos: [UsageTaskRepoToken] }
        );
        const blockedRow = await obDb
          .selectFrom(UsageTaskTableName)
          .select('reason')
          .where('_id', '=', longReasonEvent.eventId)
          .executeTakeFirstOrThrow();
        expect(blockedRow.reason).toBe(longReason);

        // 长文本结算回归：register → readBatch → settle 全链路无 ER_DATA_TOO_LONG
        const longPayloadTeam = createEntityId();
        const longPayloadEvent: StoredUsage = {
          eventId: createEntityId(),
          teamId: longPayloadTeam,
          occurredAt: new Date(),
          detailMode: 'create',
          usage: {
            tmbId: createEntityId(),
            source: UsageSourceEnum.fastgpt,
            appName: '用'.repeat(27_307),
            totalPoints: 2,
            list: [
              {
                moduleName: '明'.repeat(27_307),
                amount: 2,
                itemType: UsageItemTypeEnum.training_vector,
                modelId: `model-${'a'.repeat(250)}`,
                model: `display-${'b'.repeat(248)}`
              }
            ]
          }
        };
        await runInTransaction(
          async (tx) => {
            expect(await repo.register(longPayloadEvent, tx)).toBe(true);
            const batch = await repo.readBatch(longPayloadTeam, 10, tx);
            expect(batch.events).toHaveLength(1);
            expect(batch.invalid).toEqual([]);
            expect(batch.events[0]?.detailMode).toBe('create');
            if (batch.events[0]?.detailMode === 'create') {
              expect(batch.events[0].usage.appName.length).toBe(27_307);
              expect(batch.events[0].usage.list?.[0]?.moduleName.length).toBe(27_307);
            }
            await repo.settle(longPayloadTeam, batch.events, tx);
          },
          { repos: [UsageTaskRepoToken] }
        );
      }
    });
  });
});
