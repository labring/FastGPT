import { describe, expect, it, vi } from 'vitest';
import { EvaluationStatusEnum } from '@fastgpt/global/core/app/evaluation/constants';
import { EvalItemRepoToken } from '@fastgpt/dal/db/repos/evalItem/repo';
import { injectRepo } from '@fastgpt/dal/db/container';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
import { UsageTaskRepoToken } from '@fastgpt/dal/db/repos/usageTask/repo';
import { workflowRunStateStore } from '@fastgpt/dal/redis/workflow/runState';
import { closeRedisRuntime, configureRedisRuntime } from '@fastgpt/dal/redis/runtime';
import { restoreMockRedisRuntime } from '@test/mocks/common/redis';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { createTrainingUsage } from '@fastgpt/service/support/wallet/usage/controller';
import { Types, connectionMongo } from '@fastgpt/service/common/mongo';
import {
  SystemMigrationFailureInputSchema,
  type SystemMigrationFailedRecord
} from '@fastgpt/global/migration/schema';
import { systemMigrations, type SystemMigrationContext } from '@/migration/registry';
import { migrateUsageRecords } from '@/migration/tasks/4190/20261230_migrate_usage_records';
import { cleanupUsageLists } from '@/migration/tasks/4190/20261230_cleanup_usage_lists';

vi.mock('@/migration/constants', () => ({ systemMigrationBatchSize: 2 }));
const db = () => connectionMongo.connection.db!;
const bills = () => db().collection('usages');
const items = () => db().collection('usage_items');
const id = () => new Types.ObjectId();
const teamId = id();
const appId = id();
const tmbId = id();
const time = new Date('2026-11-01T00:00:00Z');
const base = { teamId, tmbId, time, appName: '客服', appId, source: 'api', totalPoints: 0 };
const answer = { moduleName: '回答', amount: 0, inputTokens: 80, outputTokens: 20 };
const task = '20261230_migrate_usage_records';
const cleanup = '20261230_cleanup_usage_lists';

const contextFor = (migrationId = task) => {
  let checkpoint: Record<string, unknown> | undefined;
  let failed: SystemMigrationFailedRecord[] = [];
  return {
    migrationId,
    runId: 'test',
    signal: new AbortController().signal,
    getCheckpoint: async (schema) => (checkpoint ? schema.parse(checkpoint) : undefined),
    saveCheckpoint: vi.fn<SystemMigrationContext['saveCheckpoint']>(async (value, tx) => {
      if (!tx) throw new Error('Missing transaction');
      tx.afterCommit(() => {
        checkpoint = value;
      });
    }),
    assertActive: vi.fn<SystemMigrationContext['assertActive']>(),
    reportProgress: vi.fn<SystemMigrationContext['reportProgress']>(),
    getFailedRecords: async () => failed,
    reportFailedRecords: vi.fn<SystemMigrationContext['reportFailedRecords']>(async (records) => {
      failed = records;
    }),
    fail: vi.fn<SystemMigrationContext['fail']>(async (input) => {
      const { message, failedRecords } = SystemMigrationFailureInputSchema.parse(input);
      expect(failedRecords).toEqual(failed);
      throw new Error(message);
    }),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  } satisfies SystemMigrationContext;
};

describe('usage migration', () => {
  it('requires separate manual confirmation for cleanup and validates an empty instance', async () => {
    expect(systemMigrations.find((row) => row.id === task)).toMatchObject({
      manual: true,
      requiresLegacyMongo: true,
      run: migrateUsageRecords
    });
    expect(systemMigrations.find((row) => row.id === cleanup)).toMatchObject({
      manual: true,
      requiresLegacyMongo: true,
      dependsOn: [task],
      run: cleanupUsageLists
    });
    const ctx = contextFor();
    expect(await migrateUsageRecords(ctx)).toMatchObject({ scanned: 0, inserted: 0 });
    expect(
      ctx.reportProgress.mock.calls.flatMap(([v]) => (v.status === 'succeeded' ? [v.key] : []))
    ).toEqual(['preflight', 'items', 'bills', 'validation']);
    expect(await cleanupUsageLists(contextFor(cleanup))).toEqual({ cleaned: 0 });
  });

  it.each([
    ['BSON', new Types.ObjectId('507f1f77bcf86cd799439014')],
    ['uppercase', '507F1F77BCF86CD799439014']
  ] as const)('continues one training line after migrating a %s model key', async (_, storedId) => {
    const datasetId = id();
    const usageId = id();
    const _id = id();
    const itemType = UsageItemTypeEnum.training_autoIndex;
    const trainingCollectionId = id();
    await db()
      .collection('dataset_collections')
      .insertOne({
        _id: trainingCollectionId,
        teamId,
        datasetId,
        training: { usageId: String(usageId) }
      });
    await bills().insertOne({
      _id: usageId,
      time,
      teamId,
      tmbId,
      appName: '索引',
      trainingCollectionId,
      source: 'training',
      datasetId,
      totalPoints: Types.Decimal128.fromString('4'),
      usageCategory: 'dataset',
      usageScene: 'training',
      sourceChannel: 'internal',
      relatedObjectType: 'dataset',
      relatedObjectId: String(datasetId)
    });
    await items().insertOne({
      _id,
      time,
      teamId,
      usageId,
      name: '索引',
      amount: 4,
      modelId: storedId,
      itemType
    });
    const modelId = '507f1f77bcf86cd799439014';
    const other = id();
    await items().insertOne({
      _id: other,
      usageId,
      teamId,
      time,
      name: '同一模型',
      amount: 0,
      itemType,
      modelId
    });
    const ctx = contextFor();
    await expect(migrateUsageRecords(ctx)).rejects.toThrow('Conflicting active usage detail');
    expect(ctx.saveCheckpoint).not.toHaveBeenCalled();
    await items().deleteOne({ _id: other });
    await migrateUsageRecords(ctx);
    await injectRepo(UsageItemRepoToken).bulkIncrement({
      items: [
        {
          teamId: String(teamId),
          usageId: String(usageId),
          itemType,
          modelId,
          amountDelta: 2000,
          inputTokensDelta: 1000,
          outputTokensDelta: 500,
          upsertName: '索引'
        }
      ]
    });
    expect(await items().find({ usageId }).toArray()).toMatchObject([
      { _id, modelId, amount: 2004, inputTokens: 1000, outputTokens: 500 }
    ]);
  });

  it('preserves the exact daily sum for bills with decimal points', async () => {
    await bills().insertMany(
      ['0.1', '0.2'].map((value) => ({ ...base, totalPoints: Types.Decimal128.fromString(value) }))
    );
    const dashboard = () =>
      injectRepo(UsageRepoToken).aggregateTeamDashboardPoints({
        teamId: String(teamId),
        dateStart: new Date(time.getTime() - 1000),
        dateEnd: new Date(time.getTime() + 1000),
        scope: { kind: 'all' },
        timezone: 'UTC',
        granularity: 'day'
      });
    const before = await dashboard();
    expect(before).toEqual([{ date: time, totalPoints: 0.3 }]);
    await migrateUsageRecords(contextFor());
    expect(await dashboard()).toEqual(before);
  });

  it('preserves identity, TTL dates, billing receipts, balance, duplicate calls and independent precedence across retries', async () => {
    const paid = {
      ...base,
      _id: id(),
      __v: 8,
      createdAt: new Date(time.getTime() - 1000),
      totalPoints: 2,
      list: [{ ...answer, amount: 2 }]
    };
    const repeated = {
      ...base,
      _id: id(),
      totalTokens: 0,
      list: [answer, answer, { ...answer, tokens: 0 }]
    };
    const mixed = { ...base, _id: id(), totalPoints: 5, list: [{ ...answer, amount: 10 }] };
    const modelId = id();
    const detail = {
      _id: id(),
      usageId: mixed._id,
      teamId,
      name: 'account_usage:embedding_index',
      modelId,
      time: new Date(time.getTime() + 123),
      amount: Types.Decimal128.fromString('1.234567'),
      inputTokens: '21',
      cacheReadTokens: 0
    };
    const platform = {
      _id: id(),
      time,
      usageCategory: 'platform',
      usageScene: 'chatTitle',
      sourceChannel: 'internal',
      relatedObjectType: 'platform',
      totalTokens: 1
    };
    const title = {
      _id: id(),
      usageId: platform._id,
      name: '标题',
      itemType: 31,
      modelId: String(id()),
      time,
      totalTokens: 1
    };
    const noSource = { _id: id(), time, teamId, totalPoints: 4.25, list: [] };
    await bills().insertMany([paid, repeated, mixed, noSource, platform]);
    await items().insertMany([detail, title]);
    const balance = { _id: id(), teamId, surplusPoints: 123.456 };
    const receipt = {
      _id: id(),
      teamId: String(teamId),
      usageId: String(paid._id),
      status: 'settled',
      payloadHash: 'unchanged'
    };
    await db().collection('team_subscriptions').insertOne(balance);
    await db().collection('usage_tasks').insertOne(receipt);
    const ctx = contextFor();
    expect(await migrateUsageRecords(ctx)).toMatchObject({
      scanned: 5,
      inserted: 4,
      normalized: 1,
      mixed: 1,
      items: 2,
      restored: 1,
      restoredPoints: 4.25,
      platform: 1,
      noMember: 1
    });
    const header = await bills().findOne({ _id: paid._id });
    expect(header).toMatchObject({
      ...paid,
      usageCategory: 'appRun',
      usageScene: 'appUsage',
      sourceChannel: 'api',
      relatedObjectType: 'app',
      relatedObjectId: String(appId),
      relatedObjectName: '客服'
    });
    expect(header).not.toHaveProperty('totalTokens');
    expect(await bills().findOne({ _id: repeated._id })).toMatchObject({ totalTokens: 0 });
    expect(await items().find({ usageId: paid._id }).toArray()).toMatchObject([
      { name: '回答', amount: 2, inputTokens: 80, outputTokens: 20, totalTokens: 100, teamId, time }
    ]);
    expect(await items().find({ usageId: mixed._id }).toArray()).toEqual([
      {
        ...detail,
        modelId: String(modelId),
        inputTokens: 21,
        totalTokens: 21,
        amount: 1.234567,
        itemType: 18
      }
    ]);
    expect(await items().findOne({ _id: title._id })).toEqual(title);
    expect(await bills().findOne({ _id: platform._id })).toEqual(platform);
    expect(
      (await items().find({ usageId: repeated._id }).sort({ _id: 1 }).toArray()).map(
        (row) => row.totalTokens
      )
    ).toEqual([100, 100, 0]);
    const saved = await items().find().sort({ _id: 1 }).toArray();
    expect(await migrateUsageRecords(contextFor())).toMatchObject({
      scanned: 5,
      updated: 0,
      normalized: 0,
      inserted: 0
    });
    expect(await cleanupUsageLists(contextFor(cleanup))).toEqual({ cleaned: 4 });
    expect(await cleanupUsageLists(contextFor(cleanup))).toEqual({ cleaned: 0 });
    expect(
      await bills().countDocuments({
        $or: [{ list: { $exists: true } }, { usageListMigration: { $exists: true } }]
      })
    ).toBe(0);
    expect(await items().find().sort({ _id: 1 }).toArray()).toEqual(saved);
    expect(await db().collection('team_subscriptions').findOne({ _id: balance._id })).toEqual(
      balance
    );
    expect(await db().collection('usage_tasks').find().toArray()).toEqual([receipt]);
  });
});

it('does not advance the checkpoint on transaction failure and resumes a committed partial split, then validation', async () => {
  const usageId = id();
  const list = Array.from({ length: 1003 }, (_, i) => ({ ...answer, moduleName: String(i) }));
  await bills().insertOne({ ...base, _id: usageId, list });
  const ctx = contextFor();
  const save = ctx.saveCheckpoint.getMockImplementation()!;
  let interrupt: 'save' | 'part' | 'validate' | 'none' = 'save';
  ctx.saveCheckpoint.mockImplementation(async (point, tx) => {
    await save(point, tx);
    if (point.part && interrupt === 'save') throw new Error('lost lease before commit');
  });
  ctx.assertActive.mockImplementation(async () => {
    const latest = ctx.saveCheckpoint.mock.calls.at(-1)?.[0];
    if (
      (interrupt === 'part' && latest?.part) ||
      (interrupt === 'validate' && latest?.stage === 'verifyBills')
    )
      throw new Error('lease transferred');
  });
  await expect(migrateUsageRecords(ctx)).rejects.toThrow('lost lease before commit');
  expect(await items().countDocuments()).toBe(0);
  expect(await bills().findOne({ _id: usageId })).not.toHaveProperty('usageCategory');
  interrupt = 'part';
  ctx.saveCheckpoint.mockClear();
  await expect(migrateUsageRecords(ctx)).rejects.toThrow('lease transferred');
  expect(await items().countDocuments()).toBe(1000);
  interrupt = 'validate';
  await expect(migrateUsageRecords(ctx)).rejects.toThrow('lease transferred');
  interrupt = 'none';
  expect(await migrateUsageRecords(ctx)).toMatchObject({ inserted: 1003, scanned: 1, updated: 1 });
  expect(
    (await items().find({ usageId }).sort({ _id: 1 }).toArray()).map((item) => item.name)
  ).toEqual(list.map((item) => item.moduleName));
  expect(await migrateUsageRecords(contextFor())).toMatchObject({
    normalized: 0,
    updated: 0,
    inserted: 0
  });
  expect(await cleanupUsageLists(contextFor(cleanup))).toEqual({ cleaned: 1 });
  expect(await items().countDocuments()).toBe(1003);
}, 30000);

it('refuses a cross-team item, retries the same page and rechecks split evidence before cleanup', async () => {
  const usageId = id();
  const itemId = id();
  await bills().insertOne({ ...base, _id: usageId, list: [answer] });
  await items().insertOne({ _id: itemId, usageId, teamId: id(), name: 'Other', amount: 5 });
  const ctx = contextFor();
  await expect(migrateUsageRecords(ctx)).rejects.toThrow('mismatched team');
  expect(await ctx.getFailedRecords()).toMatchObject([
    { stageKey: 'items', data: { id: String(itemId) } }
  ]);
  expect(await items().countDocuments()).toBe(1);
  expect(await bills().findOne({ _id: usageId })).not.toHaveProperty('usageCategory');
  await items().deleteOne({ _id: itemId });
  expect(await migrateUsageRecords(ctx)).toMatchObject({ scanned: 1, inserted: 1 });
  expect(await ctx.getFailedRecords()).toEqual([]);
  const verify = contextFor(cleanup);
  await items().updateOne({ usageId }, { $set: { amount: 1 } });
  await expect(cleanupUsageLists(verify)).rejects.toThrow('conflicting split item');
  expect((await bills().findOne({ _id: usageId }))?.list).toEqual([answer]);
  await items().updateOne({ usageId }, { $set: { amount: 0 } });
  expect(await cleanupUsageLists(verify)).toEqual({ cleaned: 1 });
});

it('stops on orphan items even if no main usage exists', async () => {
  const _id = id();
  await items().insertOne({ _id, usageId: id(), teamId, name: 'Orphan', amount: 0 });
  await expect(migrateUsageRecords(contextFor())).rejects.toThrow('Missing usage');
  expect(await items().findOne({ _id })).toMatchObject({ name: 'Orphan', amount: 0 });
});

it.each([
  { raw: '2', message: 'daily sum' },
  { raw: '  ', message: 'lossy totalPoints' },
  { raw: Types.Decimal128.fromString('0.1234567890123456789'), message: 'lossy totalPoints' }
])('does not silently change totals or aggregates for $raw', async ({ raw, message }) => {
  const row = { ...base, _id: id(), totalPoints: raw, list: [answer] };
  await bills().insertOne(row);
  const ctx = contextFor();
  await expect(migrateUsageRecords(ctx)).rejects.toThrow(message);
  expect(await bills().findOne({ _id: row._id })).toEqual(row);
  expect(await items().countDocuments()).toBe(0);
  await bills().updateOne({ _id: row._id }, { $set: { totalPoints: 2 } });
  expect(await migrateUsageRecords(ctx)).toMatchObject({ updated: 1, inserted: 1 });
});

it.each([
  {
    name: 'usage_tasks',
    data: (usageId: string) => ({
      status: 'pending',
      teamId: String(teamId),
      usageId,
      payload: { usageId, detailMode: 'append', items: [{ moduleName: '旧单', amount: 1 }] }
    })
  },
  {
    name: 'usage_tasks',
    data: (usageId: string) => ({ status: 'blocked', teamId: String(teamId), usageId })
  },
  {
    name: 'dataset_collections',
    data: (usageId: string) => ({ teamId, training: { usageId, status: 'paused_unpaid' } })
  },
  {
    name: 'evals',
    data: (usageId: string) => ({ teamId, appId, usageId: new Types.ObjectId(usageId) })
  },
  {
    name: 'chat_checkpoints',
    data: (usageId: string) => ({ teamId, usageId, pendingInterrupts: [{}] })
  }
])('stops before modifying an order that can still be charged by $name', async ({ name, data }) => {
  const old = { ...base, _id: id(), source: 'fastgpt', list: [{ ...answer, tokens: 80 }] };
  await bills().insertOne(old);
  const reference = { _id: id(), ...data(String(old._id)) };
  await db().collection(name).insertOne(reference);
  const ctx = contextFor();
  await expect(migrateUsageRecords(ctx)).rejects.toThrow(/usage event|Finish old usage/);
  expect(ctx.saveCheckpoint).not.toHaveBeenCalled();
  expect(await ctx.getFailedRecords()).toMatchObject([{ stageKey: 'preflight' }]);
  expect(await bills().findOne({ _id: old._id })).toEqual(old);
  expect(await items().countDocuments()).toBe(0);
  expect(await db().collection(name).findOne({ _id: reference._id })).toEqual(reference);
  await db().collection(name).deleteOne({ _id: reference._id });
  expect(await migrateUsageRecords(ctx)).toMatchObject({ scanned: 1, inserted: 1 });
  expect(await bills().findOne({ _id: old._id })).not.toHaveProperty('totalTokens');
});

it('allows a fully identified debug session and new valid pending event without modifying either', async () => {
  const _id = id();
  const bill = {
    ...base,
    _id,
    usageCategory: 'debug',
    usageScene: 'app',
    source: 'fastgpt',
    sourceChannel: 'web',
    relatedObjectType: 'app',
    relatedObjectId: String(appId),
    totalTokens: 80
  };
  await bills().insertOne(bill);
  const usageId = String(_id);
  const checkpoints = db().collection('chat_checkpoints');
  await checkpoints.insertOne({ teamId, usageId, sourceType: 'app', sourceId: id() });
  const ctx = contextFor();
  await expect(migrateUsageRecords(ctx)).rejects.toThrow('chat_checkpoints');
  expect(ctx.saveCheckpoint).not.toHaveBeenCalled();
  await checkpoints.updateOne({ usageId }, { $set: { sourceId: appId } });
  const eventId = id();
  const tasks = db().collection('usage_tasks');
  await injectRepo(UsageTaskRepoToken).register({
    eventId: String(eventId),
    teamId: String(teamId),
    usageId,
    occurredAt: time,
    detailMode: 'append',
    items: [
      {
        amount: 1,
        itemType: UsageItemTypeEnum.chat,
        moduleName: 'Chat',
        modelId: String(id()),
        totalTokens: 20
      }
    ]
  });
  const event = await tasks.findOne({ _id: eventId });
  expect(event).toMatchObject({ status: 'pending', payloadHash: expect.any(String) });
  await tasks.updateOne({ _id: eventId }, { $set: { 'payload.items.0.amount': 2 } });
  await expect(migrateUsageRecords(ctx)).rejects.toThrow('invalid usage event');
  expect(ctx.saveCheckpoint).not.toHaveBeenCalled();
  await tasks.updateOne({ _id: eventId }, { $set: { 'payload.items.0.amount': 1 } });
  expect(await migrateUsageRecords(ctx)).toMatchObject({
    scanned: 1,
    updated: 0,
    inserted: 0
  });
  expect(await ctx.getFailedRecords()).toEqual([]);
  expect(await db().collection('usage_tasks').findOne({ _id: eventId })).toEqual(event);
  expect(await bills().findOne({ _id })).toEqual(bill);
});

it('does not delete a changed source, even when both copies have the same length', async () => {
  const row = { ...base, _id: id(), list: [answer] };
  await bills().insertOne(row);
  await migrateUsageRecords(contextFor());
  await bills().updateOne({ _id: row._id }, { $set: { 'list.0.amount': 9 } });
  await expect(cleanupUsageLists(contextFor(cleanup))).rejects.toThrow('Usage source changed');
  expect(await bills().findOne({ _id: row._id })).toMatchObject({ list: [{ amount: 9 }] });
});

it('detects a deterministic ID collision without replacing an unrelated item', async () => {
  const row = { ...base, _id: id(), list: [answer] };
  await bills().insertOne(row);
  await migrateUsageRecords(contextFor());
  const generated = await items().findOne({ usageId: row._id });
  expect(generated).toBeDefined();
  const other = id();
  await bills().insertOne({ ...base, _id: other });
  await items().updateOne({ _id: generated!._id }, { $set: { usageId: other } });
  await expect(migrateUsageRecords(contextFor())).rejects.toThrow('conflicting split item');
  expect(await items().findOne({ _id: generated!._id })).toMatchObject({ usageId: other });
  expect(await items().countDocuments({ usageId: row._id })).toBe(0);
});

it('keeps both copies if an independent item changes after validation', async () => {
  const usageId = id();
  const detail = { _id: id(), usageId, teamId, time, amount: 3, name: '选中' };
  await bills().insertOne({ ...base, _id: usageId, list: [answer, answer] });
  await items().insertOne(detail);
  expect(await migrateUsageRecords(contextFor())).toMatchObject({ mixed: 1 });
  expect(await bills().findOne({ _id: usageId })).toMatchObject({
    usageListMigration: { source: 'independent', size: 1, embeddedSize: 2 }
  });
  await items().updateOne({ _id: detail._id }, { $set: { amount: 5 } });
  const ctx = contextFor(cleanup);
  await expect(cleanupUsageLists(ctx)).rejects.toThrow('Usage source changed');
  expect(await bills().findOne({ _id: usageId })).toMatchObject({ list: [answer, answer] });
  await items().replaceOne({ _id: detail._id }, detail);
  expect(await cleanupUsageLists(ctx)).toEqual({ cleaned: 1 });
  expect(await items().findOne({ _id: detail._id })).toEqual(detail);
});

it('refuses to clean a source whose list disappeared between batches', async () => {
  const _id = id();
  await bills().insertOne({ ...base, _id, list: [answer] });
  await migrateUsageRecords(contextFor());
  await bills().updateOne({ _id }, { $unset: { list: 1 } });
  await expect(cleanupUsageLists(contextFor(cleanup))).rejects.toThrow('Missing embedded source');
});

const redisUrl = process.env.FASTGPT_TEST_REDIS_URL;
it.skipIf(!redisUrl)(
  'checks running and scheduled Redis recoveries without changing their state',
  async () => {
    const _id = id();
    await bills().insertOne({ ...base, _id, source: 'cronJob', list: [answer] });
    const usageId = String(_id);
    const runId = 'usage-test-' + usageId;
    const ctx = contextFor();
    await closeRedisRuntime();
    try {
      configureRedisRuntime({ redisUrl: redisUrl! });
      expect(await workflowRunStateStore.initRun({ runId, usageId })).toBe(true);
      await expect(migrateUsageRecords(ctx)).rejects.toThrow('wf:run');
      await workflowRunStateStore.planRecovery({ runId, fromEpoch: 1, trigger: 'shutdown' });
      const scheduled = await workflowRunStateStore.getState(runId);
      expect(scheduled).toMatchObject({ phase: 'scheduled', usageId });
      await expect(migrateUsageRecords(ctx)).rejects.toThrow('wf:run');
      expect(await workflowRunStateStore.getState(runId)).toEqual(scheduled);
      expect(ctx.saveCheckpoint).not.toHaveBeenCalled();
      await workflowRunStateStore.sealTerminal({ runId });
      expect(await migrateUsageRecords(ctx)).toMatchObject({ scanned: 1, inserted: 1 });
      expect(await workflowRunStateStore.getState(runId)).toMatchObject({
        phase: 'terminal_sealed',
        usageId
      });
    } finally {
      await closeRedisRuntime();
      restoreMockRedisRuntime();
    }
  }
);

it('leaves current model identifiers and name snapshots untouched, including writes between the two scans', async () => {
  const usageId = id();
  const bill = {
    ...base,
    _id: usageId,
    usageCategory: 'appRun',
    usageScene: 'appUsage',
    sourceChannel: 'api',
    relatedObjectType: 'app',
    relatedObjectId: String(appId),
    relatedObjectName: '客服'
  };
  await bills().insertOne(bill);
  const append = () =>
    injectRepo(UsageItemRepoToken).createMany({
      items: [
        {
          usageId: String(usageId),
          teamId: String(teamId),
          itemType: UsageItemTypeEnum.chat,
          name: '当前模型',
          modelId: 'model-key',
          amount: 0,
          time,
          totalTokens: 0
        }
      ]
    });
  await append();
  const ctx = contextFor();
  let inserted = false;
  ctx.assertActive.mockImplementation(async () => {
    if (!inserted && ctx.saveCheckpoint.mock.calls.at(-1)?.[0].stage === 'bills') {
      inserted = true;
      await append();
    }
  });
  expect(await migrateUsageRecords(ctx)).toMatchObject({ updated: 0, normalized: 0, inserted: 0 });
  expect(await items().find({ usageId }).toArray()).toMatchObject(
    Array.from({ length: 2 }, () => ({ modelId: 'model-key', model: 'model-key', totalTokens: 0 }))
  );
  expect(await bills().findOne({ _id: usageId })).toEqual(bill);
});

it('accepts a new training bill created after scanning independent details without rewriting its totals', async () => {
  const ctx = contextFor();
  let created: { usageId: string } | undefined;
  ctx.assertActive.mockImplementation(async () => {
    if (!created && ctx.saveCheckpoint.mock.calls.at(-1)?.[0].stage === 'bills') {
      created = await createTrainingUsage({
        teamId: String(teamId),
        tmbId: String(tmbId),
        appName: '训练',
        datasetId: String(id()),
        vectorModelId: String(id()),
        agentModelId: String(id())
      });
    }
  });
  expect(await migrateUsageRecords(ctx)).toMatchObject({ updated: 0, normalized: 0, inserted: 0 });
  expect(created).toBeDefined();
  const usageId = new Types.ObjectId(created?.usageId);
  const lines = await items().find({ usageId }).toArray();
  expect(lines).toHaveLength(4);
  for (const line of lines) {
    if (line.itemType === UsageItemTypeEnum.training_vector)
      expect(line).toMatchObject({ inputTokens: 0, totalTokens: 0 });
    else expect(line).not.toHaveProperty('totalTokens');
  }
  expect(await bills().findOne({ _id: usageId })).not.toHaveProperty('totalTokens');
});

it('refuses a valid #9231 append to an unclassified bill with 80 earlier tokens before inferring a category', async () => {
  const usageId = id();
  await bills().insertOne({ ...base, _id: usageId });
  const first = { _id: id(), usageId, teamId, time, name: '旧用量', amount: 0, totalTokens: 80 };
  await items().insertOne(first);
  const eventId = String(id());
  await injectRepo(UsageTaskRepoToken).register({
    teamId: String(teamId),
    usageId: String(usageId),
    eventId,
    occurredAt: time,
    detailMode: 'append',
    items: [
      {
        itemType: UsageItemTypeEnum.chat,
        moduleName: '续写',
        modelId: String(id()),
        amount: 2,
        totalTokens: 20
      }
    ]
  });
  const ctx = contextFor();
  await expect(migrateUsageRecords(ctx)).rejects.toThrow('usage_tasks');
  expect(ctx.saveCheckpoint).not.toHaveBeenCalled();
  expect(await bills().findOne({ _id: usageId })).toEqual({ ...base, _id: usageId });
  expect(await items().find({ usageId }).toArray()).toEqual([first]);
  expect(
    await db()
      .collection('usage_tasks')
      .findOne({ _id: new Types.ObjectId(eventId) })
  ).toMatchObject({ status: 'pending' });
});

it('detects a requeued or claimed item even if its evaluation still has a finish time', async () => {
  const evalId = id();
  const usageId = id();
  const evalItem = id();
  const bill = { ...base, _id: usageId, source: 'evaluation', list: [answer] };
  await bills().insertOne(bill);
  await db()
    .collection('evals')
    .insertOne({ _id: evalId, teamId, tmbId, appId, usageId, finishTime: time });
  await db().collection('eval_items').insertOne({
    _id: evalItem,
    evalId,
    question: 'Q',
    expectedResponse: 'A',
    status: EvaluationStatusEnum.completed,
    finishTime: time
  });
  const repo = injectRepo(EvalItemRepoToken);
  const ctx = contextFor();
  expect(await repo.resetForRetry({ id: String(evalItem) })).toBe(true);
  await expect(migrateUsageRecords(ctx)).rejects.toThrow('evals');
  const claim = await repo.claimNextRunnableItem({ evalId: String(evalId) });
  expect(claim.status).toBe('claimed');
  await expect(migrateUsageRecords(ctx)).rejects.toThrow('evals');
  expect(ctx.saveCheckpoint).not.toHaveBeenCalled();
  expect(await bills().findOne({ _id: usageId })).toEqual(bill);
  await db()
    .collection('eval_items')
    .updateOne(
      { _id: evalItem },
      { $set: { status: EvaluationStatusEnum.completed, finishTime: time } }
    );
  expect(await migrateUsageRecords(ctx)).toMatchObject({ scanned: 1, inserted: 1 });
});

it('requires the active evaluation to have both original model lines and its own target', async () => {
  const usageId = id(),
    evaluationId = id(),
    evalModelId = String(id());
  const evaluation = { _id: evaluationId, teamId, tmbId, appId, usageId, evalModelId };
  await db().collection('evals').insertOne(evaluation);
  const bill = {
    ...base,
    _id: usageId,
    source: 'evaluation',
    usageCategory: 'evaluation',
    usageScene: 'evaluation',
    relatedObjectId: String(evaluationId),
    relatedObjectType: 'evaluation',
    sourceChannel: 'internal'
  };
  await bills().insertOne(bill);
  const generation = {
    _id: id(),
    usageId,
    time,
    teamId,
    name: '生成',
    amount: 0,
    itemType: UsageItemTypeEnum.evaluation_generateAnswer
  };
  const scoring = {
    ...generation,
    _id: id(),
    name: '打分',
    modelId: String(id()),
    itemType: UsageItemTypeEnum.evaluation_answerAccuracy
  };
  const ctx = contextFor();
  await items().insertOne(generation);
  await expect(migrateUsageRecords(ctx)).rejects.toThrow('active evaluation detail');
  await items().insertOne(scoring);
  await expect(migrateUsageRecords(ctx)).rejects.toThrow('active evaluation detail');
  await items().updateOne({ _id: scoring._id }, { $set: { modelId: evalModelId } });
  await bills().updateOne({ _id: usageId }, { $set: { relatedObjectId: String(id()) } });
  await expect(migrateUsageRecords(ctx)).rejects.toThrow('evals');
  expect(ctx.saveCheckpoint).not.toHaveBeenCalled();
  await bills().updateOne({ _id: usageId }, { $set: { relatedObjectId: String(evaluationId) } });
  expect(await migrateUsageRecords(ctx)).toMatchObject({
    scanned: 1,
    updated: 0,
    items: 2,
    inserted: 0,
    normalized: 0
  });
  expect(await db().collection('evals').findOne({ _id: evaluationId })).toEqual(evaluation);
});

it('splits on the byte budget and counts an invalid meter at the boundary only once', async () => {
  const usageId = id();
  const large = 'X'.repeat(2 * 1024 * 1024);
  await bills().insertOne({
    ...base,
    _id: usageId,
    list: [
      { ...answer, moduleName: large + '1' },
      { ...answer, moduleName: large + '2', pages: 'invalid' }
    ]
  });
  const ctx = contextFor();
  expect(await migrateUsageRecords(ctx)).toMatchObject({
    scanned: 1,
    inserted: 2,
    invalidMeter: 1
  });
  expect(
    ctx.saveCheckpoint.mock.calls.some(([state]) => state.stage === 'bills' && state.part)
  ).toBe(true);
  const saved = await items().find({ usageId }).sort({ _id: 1 }).toArray();
  expect(saved.map((row) => String(row.name).slice(-1))).toEqual(['1', '2']);
  expect(await cleanupUsageLists(contextFor(cleanup))).toEqual({ cleaned: 1 });
}, 30000);
