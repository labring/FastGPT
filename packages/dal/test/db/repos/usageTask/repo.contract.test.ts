import { createHash } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UsageItemTypeEnum, UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { defineRepoToken, injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamSubscriptionRepoToken } from '@fastgpt/dal/db/repos/teamSubscription/repo';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import { UsageTaskRepoToken } from '@fastgpt/dal/db/repos/usageTask/repo';
import type { StoredUsage } from '@fastgpt/dal/db/repos/usageTask/repo.type';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  createManagedDbSession,
  resolveTransactionDialect,
  runInTransaction
} from '@fastgpt/dal/db/transaction';
import {
  assertOceanBaseExplainEntries,
  createOceanBaseExplainCapture,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  withOceanBaseNoBackslashEscapesInTx,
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

const chat = { itemType: UsageItemTypeEnum.chat, modelId: 'model' } as const;
const application = (appId = createEntityId()) =>
  ({
    source: UsageSourceEnum.api,
    sourceChannel: 'api',
    usageCategory: 'appRun',
    usageScene: 'appUsage',
    appId,
    relatedObjectId: appId,
    relatedObjectType: 'app'
  }) as const;

const makeAppendEvent = (overrides: Partial<StoredUsage> = {}): StoredUsage =>
  ({
    eventId: createEntityId(),
    teamId: createEntityId(),
    usageId: createEntityId(),
    occurredAt: new Date('2026-12-10T08:00:00.000Z'),
    detailMode: 'append',
    items: [{ ...chat, moduleName: 'Chat', amount: 1.5, inputTokens: 100 }],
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
      if (q.sql.startsWith('insert into `usage_tasks`')) {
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
    expect(queries[0]?.sql).toContain('insert into `usage_tasks`');
    expect(queries[0]?.sql).not.toContain('insert ignore');
    expect(queries[0]?.sql).toContain('CAST(CONVERT(? USING utf8mb4) AS JSON)');

    // 仅捕获本表 PRIMARY 重复（含无表名前缀的原始 1062 错误）；其他键冲突与非重复写错误原样抛出
    const createMockWithInsertError = (err: unknown) => {
      const mock = createMockOceanBaseKysely((q) => {
        if (q.sql.startsWith('insert into `usage_tasks`')) {
          throw err;
        }
        if (q.sql.startsWith('update `usage_tasks`')) {
          return { rows: [], numAffectedRows: 0n };
        }
        if (q.sql.startsWith('select')) {
          return {
            rows: [
              {
                status: 'pending',
                payload_hash: buildCanonicalHash(event)
              }
            ]
          };
        }
        return { rows: [] };
      });
      return mock;
    };

    const switchOceanBaseExecutor = async (executor: typeof db) => {
      await closeDbRuntime();
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        oceanBaseExecutorResolver: () => executor
      });
    };

    const barePrimaryDup = Object.assign(
      new Error(`Duplicate entry '${event.eventId}' for key 'PRIMARY'`),
      { errno: 1062, code: 'ER_DUP_ENTRY' }
    );
    const bareDupMock = createMockWithInsertError(barePrimaryDup);
    await switchOceanBaseExecutor(bareDupMock.db);
    expect(await injectRepo(UsageTaskRepoToken).register(event)).toBe(true);
    expect(bareDupMock.queries.some((q) => q.sql.startsWith('update `usage_tasks`'))).toBe(true);
    expect(bareDupMock.queries.some((q) => q.sql.startsWith('select'))).toBe(true);

    const otherKeyDup = Object.assign(new Error("Duplicate entry 'x' for key 'fg_other'"), {
      errno: 1062,
      code: 'ER_DUP_ENTRY'
    });
    const otherKeyMock = createMockWithInsertError(otherKeyDup);
    await switchOceanBaseExecutor(otherKeyMock.db);
    await expect(injectRepo(UsageTaskRepoToken).register(event)).rejects.toMatchObject({
      name: 'DbUniqueConflictError',
      table: UsageTaskTableName,
      constraint: 'fg_other'
    });

    const nonDupErr = Object.assign(new Error("Data too long for column 'reason'"), {
      errno: 1406,
      code: 'ER_DATA_TOO_LONG'
    });
    const nonDupMock = createMockWithInsertError(nonDupErr);
    await switchOceanBaseExecutor(nonDupMock.db);
    await expect(injectRepo(UsageTaskRepoToken).register(event)).rejects.toBe(nonDupErr);

    // 恢复正常 mock 供后续会话守卫断言复用
    await switchOceanBaseExecutor(db);
    const guardedRepo = injectRepo(UsageTaskRepoToken);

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
        await expect(guardedRepo.register(event, badTx)).rejects.toThrow(DbConfigurationError);
        await expect(guardedRepo.hasPending(event.teamId, badTx)).rejects.toThrow(
          DbConfigurationError
        );
        await expect(guardedRepo.readBatch(event.teamId, 10, badTx)).rejects.toThrow(
          DbConfigurationError
        );
        await expect(guardedRepo.settle(event.teamId, [], badTx)).rejects.toThrow(
          DbConfigurationError
        );
        await expect(guardedRepo.block(event.teamId, [], 'reason', badTx)).rejects.toThrow(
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

  it('derives oceanbase for fully migrated transaction token sets and fails closed for mixed OB+Mongo sets in hybrid mode', async () => {
    const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      fallbackMongo: {
        mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt'
      },
      oceanBaseExecutorResolver: () => db
    });

    const mongoOnlyTestRepoToken = defineRepoToken('TestMongoOnlyRepo', { mongo: () => ({}) });
    const migratedTokenSets = [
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
      // Main reTrainingCollection.ts:114-120（OB-19 已完成 DatasetCollection 双引擎适配）
      [DatasetCollectionRepoToken, UsageRepoToken, UsageItemRepoToken, S3TtlRepoToken]
    ] as const;

    for (const repos of migratedTokenSets) {
      expect(resolveTransactionDialect(repos)).toBe('oceanbase');
    }

    // 纯路由反例：混用仅提供 Mongo 的测试 Token 与已迁 OceanBase 仓储必须在回调前 fail-closed。
    const mixedTokenSets = [
      [mongoOnlyTestRepoToken, UsageRepoToken, UsageItemRepoToken, S3TtlRepoToken]
    ] as const;

    for (const repos of mixedTokenSets) {
      expect(() => resolveTransactionDialect(repos)).toThrow(DbConfigurationError);
      expect(() => resolveTransactionDialect(repos)).toThrow(
        /Cannot mix oceanbase-capable and mongo-only/
      );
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

    it('rejects mixed training meters before registration and accepts both numbered media charges', async () => {
      const event: StoredUsage = {
        eventId: createEntityId(),
        teamId: createEntityId(),
        usageId: createEntityId(),
        occurredAt: new Date(),
        detailMode: 'aggregate',
        items: [
          {
            itemType: UsageItemTypeEnum.training_audioParse,
            modelId: 'audio',
            amount: 1,
            inputTokens: 3
          },
          {
            itemType: UsageItemTypeEnum.training_videoParse,
            modelId: 'video',
            amount: 4,
            inputTokens: 6
          }
        ]
      };
      await expect(
        repo.register({ ...event, items: [{ ...event.items[0], duration: 2 }] })
      ).rejects.toThrow();
      await repo.register(event);
      const batch = await runInTransaction((tx) => repo.readBatch(event.teamId, 1, tx), {
        repos: [UsageTaskRepoToken]
      });
      expect(batch.events).toEqual([event]);
    });

    it('recognizes an already settled #9231 append receipt without re-registering it', async () => {
      if (ctx.dialect !== 'mongo') return;
      const event: StoredUsage = {
        teamId: '6b34abeca201fb5c759d9cdb',
        usageId: '690000012345678901234567',
        eventId: '690000012345678901234572',
        occurredAt: new Date('2026-11-01T06:00:00Z'),
        detailMode: 'append',
        items: [
          {
            moduleName: 'next',
            itemType: UsageItemTypeEnum.chat,
            modelId: '690000012345678901234570',
            totalTokens: 20,
            amount: 2
          }
        ]
      };
      await ctx.insertRawRow({
        table: 'usage_tasks',
        row: {
          _id: new Types.ObjectId(event.eventId),
          teamId: event.teamId,
          createdAt: event.occurredAt,
          status: 'settled',
          usageId: event.usageId,
          settledAt: event.occurredAt,
          payloadHash: 'be0b46a43a8c3a29f6cbb768a5b64b313775c39bf093454f320938fff2c81777'
        }
      });
      expect(await repo.register(event)).toBe(false);
      await expect(
        repo.register({ ...event, items: [{ ...event.items[0], amount: 3 }] })
      ).rejects.toThrow('Usage event ID conflict');
    });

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
          ...application(),
          appName: 'Billing App',
          totalPoints: 5,
          list: [{ ...chat, moduleName: 'LLM', amount: 5, inputTokens: 200 }]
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
            items: [{ ...chat, moduleName: 'Tampered', amount: 99 }]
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
        items: [{ ...chat, moduleName: 'Modified', amount: 10 }]
      };
      const originalHash = buildCanonicalHash({
        ...tamperedPayload,
        items: [{ ...chat, moduleName: 'Original', amount: 1 }]
      });

      const badSchemaPayload = {
        eventId: badSchemaId,
        teamId: teamA,
        usageId: createEntityId(),
        occurredAt: 'not-a-date',
        detailMode: 'append',
        items: [{ ...chat, moduleName: 'BadDate', amount: 1 }]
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
        ...chat,
        moduleName: `M${i}`,
        amount: 1
      }));
      const [firstB, ...restB] = Array.from({ length: 500 }, (_, i) => ({
        ...chat,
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
            const txDb = getOceanBaseExecutor<UsageTaskDatabase>({ datasource: 'main', tx });
            const preWriteSpy = vi.spyOn(txDb.getExecutor(), 'executeQuery');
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

        // 真实 SeekDB EXPLAIN 验证（统一复用 createOceanBaseExplainCapture，覆盖 >100 团队次页、未过期重复登记回查与读写路径）
        await sql.raw(`ANALYZE TABLE \`${UsageTaskTableName}\``).execute(obDb);
        const { captureNonTx, captureRolledBackTx, explainQueries } =
          createOceanBaseExplainCapture<UsageTaskDatabase>({
            executor: obDb,
            repoToken: UsageTaskRepoToken
          });

        const usageTaskExplainRule = (
          sqlPrefix: 'select' | 'update' | 'delete',
          index: string | readonly string[],
          label: string,
          count = 1
        ) =>
          Array.from({ length: count }, (_, idx) => ({
            sqlPrefix,
            label: `${label}${count > 1 ? ` #${idx + 1}` : ''}`,
            scans: [{ table: UsageTaskTableName, index }]
          }));

        // 完整消费超过 100 个团队，确保第 2 页 cursor > ? 分支同样完成 EXPLAIN 核验
        const drainedTeams: string[] = [];
        const pendingTeamsCaptured = await captureNonTx(async () => {
          for await (const tid of repo.pendingTeams()) {
            drainedTeams.push(tid);
          }
        });
        expect(drainedTeams.length).toBeGreaterThanOrEqual(105);
        expect(pendingTeamsCaptured.length).toBeGreaterThanOrEqual(2);
        await assertOceanBaseExplainEntries({
          captured: pendingTeamsCaptured,
          explainQueries,
          rules: usageTaskExplainRule(
            'select',
            'fg_usage_task_status_team',
            'usageTask.pendingTeams',
            pendingTeamsCaptured.length
          ),
          label: 'usageTask.pendingTeams'
        });

        // 准备已过期凭据（验证 INSERT 1062 -> UPDATE 复位）、未过期重复凭据（验证 UPDATE 0 行 -> SELECT 回查）与 pending 阻塞样本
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

        const hasPendingCaptured = await captureRolledBackTx((tx) =>
          repo.hasPending(expiredTeam, tx)
        );
        await assertOceanBaseExplainEntries({
          captured: hasPendingCaptured,
          explainQueries,
          rules: usageTaskExplainRule(
            'select',
            'fg_usage_task_team_status_ctime',
            'usageTask.hasPending'
          ),
          label: 'usageTask.hasPending'
        });
        // 断言 indexed team_id 与精确二进制比较统一走 Buffer 绑定（禁止明文 '=' 与 Buffer 混绑）
        expect(hasPendingCaptured[0]?.sql).toContain(
          'CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin'
        );
        expect(hasPendingCaptured[0]?.sql).toContain('CAST(`team_id` AS BINARY) = ?');
        expect(hasPendingCaptured[0]?.parameters[0]).toEqual(Buffer.from(expiredTeam, 'utf8'));
        expect(hasPendingCaptured[0]?.parameters[1]).toEqual(Buffer.from(expiredTeam, 'utf8'));

        const readBatchCaptured = await captureRolledBackTx((tx) =>
          repo.readBatch(expiredTeam, 10, tx)
        );
        await assertOceanBaseExplainEntries({
          captured: readBatchCaptured,
          explainQueries,
          rules: usageTaskExplainRule(
            'select',
            'fg_usage_task_team_status_ctime',
            'usageTask.readBatch'
          ),
          label: 'usageTask.readBatch'
        });
        expect(readBatchCaptured[0]?.sql).toContain('CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin');
        expect(readBatchCaptured[0]?.sql).toContain('CAST(`team_id` AS BINARY) = ?');

        const registerReuseCaptured = await captureRolledBackTx((tx) =>
          repo.register(reusableEvent, tx)
        );
        await assertOceanBaseExplainEntries({
          captured: registerReuseCaptured,
          explainQueries,
          rules: usageTaskExplainRule('update', 'PRIMARY', 'usageTask.register reuse'),
          label: 'usageTask.register reuse'
        });

        // 未过期重复登记触发 INSERT 1062 -> UPDATE 0 行 -> SELECT PRIMARY 回查
        const registerDuplicateCaptured = await captureRolledBackTx((tx) =>
          repo.register(blockEvent, tx)
        );
        expect(registerDuplicateCaptured).toHaveLength(3);
        expect(registerDuplicateCaptured[0]?.sql.trimStart().toLowerCase()).toMatch(/^insert\b/);
        expect(registerDuplicateCaptured[1]?.sql.trimStart().toLowerCase()).toMatch(/^update\b/);
        expect(registerDuplicateCaptured[2]?.sql.trimStart().toLowerCase()).toMatch(/^select\b/);
        await assertOceanBaseExplainEntries({
          captured: registerDuplicateCaptured,
          explainQueries,
          rules: [
            {
              sqlPrefix: 'update',
              label: 'usageTask.register duplicate reset update',
              scans: [{ table: UsageTaskTableName, index: 'PRIMARY' }]
            },
            {
              sqlPrefix: 'select',
              label: 'usageTask.register duplicate refetch',
              scans: [{ table: UsageTaskTableName, index: 'PRIMARY' }]
            }
          ],
          label: 'usageTask.register duplicate'
        });

        const settleCaptured = await captureRolledBackTx((tx) =>
          repo.settle(expiredTeam, [blockEvent], tx)
        );
        await assertOceanBaseExplainEntries({
          captured: settleCaptured,
          explainQueries,
          rules: usageTaskExplainRule('update', 'PRIMARY', 'usageTask.settle'),
          label: 'usageTask.settle'
        });
        expect(settleCaptured[0]?.sql).toContain('CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin');
        expect(settleCaptured[0]?.sql).toContain('CAST(`team_id` AS BINARY) = ?');

        const blockCaptured = await captureRolledBackTx((tx) =>
          repo.block(expiredTeam, [blockEvent.eventId], 'explain-reason', tx)
        );
        await assertOceanBaseExplainEntries({
          captured: blockCaptured,
          explainQueries,
          rules: usageTaskExplainRule('update', 'PRIMARY', 'usageTask.block'),
          label: 'usageTask.block'
        });
        expect(blockCaptured[0]?.sql).toContain('CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin');
        expect(blockCaptured[0]?.sql).toContain('CAST(`team_id` AS BINARY) = ?');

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
            ...application(),
            appName: '用'.repeat(27_307),
            totalPoints: 2,
            list: [
              {
                moduleName: '明'.repeat(27_307),
                amount: 2,
                itemType: UsageItemTypeEnum.chat,
                modelId: `model-${'a'.repeat(250)}`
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

    it('rejects trailing-space and invalid teamId across reads, block, and settle without mutating pending tasks', async () => {
      const teamId = createEntityId();
      const event = makeAppendEvent({ teamId });
      expect(await repo.register(event)).toBe(true);

      await runInTransaction(
        async (tx) => {
          for (const badTeamId of [`${teamId} `, 'invalid-team']) {
            expect(await repo.hasPending(badTeamId, tx), badTeamId).toBe(false);
            expect(await repo.readBatch(badTeamId, 10, tx), badTeamId).toEqual({
              events: [],
              invalid: [],
              hasMore: false
            });
            await expect(repo.block(badTeamId, [event.eventId], 'bad', tx)).rejects.toThrow(
              'Usage block count mismatch'
            );
            await expect(repo.settle(badTeamId, [event], tx)).rejects.toThrow(
              'Usage settlement count mismatch'
            );
          }

          // 原合法团队任务必须仍处于 pending 且载荷完整无损
          expect(await repo.hasPending(teamId, tx)).toBe(true);
          expect(await repo.readBatch(teamId, 10, tx)).toEqual({
            events: [event],
            invalid: [],
            hasMore: false
          });
        },
        { repos: [UsageTaskRepoToken] }
      );
    });

    it('preserves backslashes/quotes under NO_BACKSLASH_ESCAPES and keeps explicit tx healthy after caught duplicate PRIMARY insert', async () => {
      if (ctx.dialect !== 'oceanbase') {
        return;
      }

      const obDb = getOceanBaseDb();
      const teamId = createEntityId();
      const backslashEvent: StoredUsage = {
        eventId: createEntityId(),
        teamId,
        occurredAt: new Date('2026-12-10T09:00:00.000Z'),
        detailMode: 'create',
        usage: {
          tmbId: createEntityId(),
          ...application(),
          appName: 'App\\"1\\end',
          totalPoints: 3,
          list: [
            {
              moduleName: 'Mod\\"a\\b',
              amount: 3,
              itemType: UsageItemTypeEnum.chat,
              modelId: 'm\\id'
            }
          ]
        }
      };

      // 先准备一条过期 settled 任务（在事务外提交），验证事务内 register 捕获 1062 后不污染事务且可完成 reset/select/commit
      const expiredEvent = makeAppendEvent({ teamId });
      expect(await repo.register(expiredEvent)).toBe(true);
      await runInTransaction((tx) => repo.settle(teamId, [expiredEvent], tx), {
        repos: [UsageTaskRepoToken]
      });
      await obDb
        .updateTable(UsageTaskTableName)
        .set({ expires_at: new Date(Date.now() - 60_000) })
        .where('_id', '=', expiredEvent.eventId)
        .execute();

      const resetBackslashEvent: StoredUsage = {
        ...backslashEvent,
        eventId: expiredEvent.eventId
      };
      const blockReason = 'err\\x"y';

      await runInTransaction(
        async (tx) => {
          await withOceanBaseNoBackslashEscapesInTx({
            tx,
            run: async () => {
              // 1. 新建含反斜杠/引号载荷 -> 回读无 3140、无双反斜杠
              expect(await repo.register(backslashEvent, tx)).toBe(true);
              // 2. 同载荷 pending 重复插入（显式 tx 内捕获 1062）-> 返回 true
              expect(await repo.register(backslashEvent, tx)).toBe(true);
              // 3. 同 eventId 不同载荷（显式 tx 内捕获 1062）-> 抛冲突
              await expect(
                repo.register(
                  makeAppendEvent({
                    eventId: backslashEvent.eventId,
                    teamId,
                    items: [{ ...chat, moduleName: 'Other', amount: 1 }]
                  }),
                  tx
                )
              ).rejects.toThrow('Usage event ID conflict');
              // 4. 过期已结算行在显式 tx 内捕获 1062 后通过 UPDATE reset（同样走 sqlOceanBaseJson）复位成功
              expect(await repo.register(resetBackslashEvent, tx)).toBe(true);

              const batch = await repo.readBatch(teamId, 10, tx);
              expect(batch.invalid).toEqual([]);
              expect(batch.events).toHaveLength(2);
              expect(batch.events.find((e) => e.eventId === backslashEvent.eventId)).toEqual(
                backslashEvent
              );
              expect(batch.events.find((e) => e.eventId === resetBackslashEvent.eventId)).toEqual(
                resetBackslashEvent
              );

              // 5. block 写入含反斜杠 reason，回读原文一致；settled 后事务内再次 register 返回 false
              await repo.block(teamId, [backslashEvent.eventId], blockReason, tx);
              await repo.settle(teamId, [resetBackslashEvent], tx);
              expect(await repo.register(resetBackslashEvent, tx)).toBe(false);
            }
          });
        },
        { repos: [UsageTaskRepoToken] }
      );

      const blockedRow = await obDb
        .selectFrom(UsageTaskTableName)
        .select('reason')
        .where('_id', '=', backslashEvent.eventId)
        .executeTakeFirstOrThrow();
      expect(blockedRow.reason).toBe(blockReason);
    });
  });
});
