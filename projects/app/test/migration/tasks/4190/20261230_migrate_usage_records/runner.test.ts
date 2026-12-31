import { expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemMigrationStateRepoToken } from '@fastgpt/dal/db/repos/systemMigrationState/repo';
import { Types, connectionMongo } from '@fastgpt/service/common/mongo';
import { findSystemMigrationState as findState } from '@test/utils/systemMigrationFixture';
import { getMigrationFailedRecords } from '@/migration/entity';
import { systemMigrations } from '@/migration/registry';
import { createSystemMigrationRunner } from '@/migration/runner';

it('resumes the registered task after owner repair and keeps the embedded copy until manual cleanup', async () => {
  const task = '20261230_migrate_usage_records';
  const cleanup = '20261230_cleanup_usage_lists';
  const migrations = systemMigrations.filter(({ id }) => id === task || id === cleanup);
  const runner = createSystemMigrationRunner({
    migrations,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  });
  const repo = injectRepo(SystemMigrationStateRepoToken);
  const bills = connectionMongo.connection.db!.collection('usages');
  const items = connectionMongo.connection.db!.collection('usage_items');
  const teamId = new Types.ObjectId();
  const time = new Date();
  const usageId = new Types.ObjectId();
  const list = [{ moduleName: '回答', inputTokens: 80, outputTokens: 20, amount: 2 }];
  const base = { teamId, time, appName: '客服', source: 'api', totalPoints: 2 };
  const { insertedId } = await bills.insertOne({ ...base, list });
  await bills.insertOne({ ...base, _id: usageId });
  const { insertedId: itemId } = await items.insertOne({
    usageId,
    teamId: new Types.ObjectId(),
    time,
    name: '独立明细',
    amount: 2
  });

  try {
    await runner.start();
    expect((await findState(task))?.status).toBe('waiting');
    expect((await findState(cleanup))?.status).toBe('waiting');
    await repo.enqueueManual({ migrationId: task });
    await runner.wake();
    expect(await findState(task)).toMatchObject({
      status: 'failed',
      checkpoint: { stage: 'items', last: null }
    });
    const migration = migrations[0];
    expect(await getMigrationFailedRecords({ migration })).toMatchObject([
      { stageKey: 'items', data: { id: String(itemId) } }
    ]);
    await items.updateOne({ _id: itemId }, { $set: { teamId } });
    await repo.resetFailed({ migrationId: task });
    await runner.wake();
    expect(await findState(task)).toMatchObject({
      status: 'succeeded',
      result: { scanned: 2, inserted: 1, items: 1 }
    });
    expect(await getMigrationFailedRecords({ migration })).toEqual([]);
    expect((await findState(cleanup))?.status).toBe('waiting');
    expect(await bills.findOne({ _id: insertedId })).toMatchObject({ list, time });
    await repo.enqueueManual({ migrationId: cleanup });
    await runner.wake();
    expect(await findState(cleanup)).toMatchObject({ status: 'succeeded', result: { cleaned: 1 } });
    expect(await bills.findOne({ _id: insertedId })).not.toHaveProperty('list');
    expect(await items.find({ usageId: insertedId }).toArray()).toMatchObject([
      { teamId, time, totalTokens: 100, amount: 2 }
    ]);
  } finally {
    runner.stop();
    await runner.tick();
  }
});
