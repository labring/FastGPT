import { Mongoose } from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  clearTestMongoDirtyCollections,
  createMongoTestHarness,
  disableTestMongoIndexReadiness,
  enableTestMongoIndexReadiness
} from '@fastgpt/dal/testing';

describe('clearTestMongoDirtyCollections cached handle tracking', () => {
  let harness: Awaited<ReturnType<typeof createMongoTestHarness>>;
  const collectionName = 'cached_raw_cleanup_items';

  beforeAll(async () => {
    const uri = process.env.FASTGPT_TEST_MONGODB_URI;
    if (!uri) {
      throw new Error('Expected FASTGPT_TEST_MONGODB_URI for DAL Mongo readiness test');
    }
    harness = await createMongoTestHarness({ uri, collections: [] });
    await enableTestMongoIndexReadiness([harness.client]);
    await harness.client.connection
      .collection(collectionName)
      .createIndex({ key: 1 }, { unique: true });
    await clearTestMongoDirtyCollections([harness.client]);
  });

  afterEach(async () => {
    await clearTestMongoDirtyCollections([harness.client]);
  });

  afterAll(async () => {
    if (harness) {
      disableTestMongoIndexReadiness([harness.client]);
      await harness.close();
    }
  });

  it.each([1, 2, 3])(
    'cleans cached connection.collection handle across consecutive run #%i without E11000',
    async (runIndex) => {
      const col = harness.client.connection.collection(collectionName);
      await col.insertOne({ key: 'shared-unique-key', runIndex });
      expect(await col.countDocuments({})).toBe(1);
    }
  );

  it('preserves prototype spies installed after collection wrapping while still tracking dirty writes', async () => {
    const col = harness.client.connection.collection(collectionName);
    await col.insertOne({ key: 'proto-spy-seed', updated: false });

    const proto = Object.getPrototypeOf(col) as {
      updateMany: (...args: unknown[]) => Promise<unknown>;
    };
    const updateManySpy = vi.spyOn(proto, 'updateMany');
    try {
      await col.updateMany({ key: 'proto-spy-seed' }, { $set: { updated: true } });
      expect(updateManySpy).toHaveBeenCalledTimes(1);
    } finally {
      updateManySpy.mockRestore();
    }

    await clearTestMongoDirtyCollections([harness.client]);
    expect(await col.countDocuments({})).toBe(0);
  });

  it('cleans target collections written by pipeline $out, chained .out(), and .addStage($merge) without re-dirtying via db.collection', async () => {
    const sourceCol = harness.client.connection.collection(collectionName);
    // 先缓存全部目标句柄并清空此前因获取句柄产生的脏标记，避免后续断言掩盖漏追踪。
    const pipelineOutTarget = harness.client.connection.collection('agg_out_target');
    const chainedOutTarget = harness.client.connection.collection('agg_chained_out_target');
    const chainedMergeTarget = harness.client.connection.collection('agg_chained_merge_target');
    await clearTestMongoDirtyCollections([harness.client]);

    await sourceCol.insertOne({ key: 'agg-out-seed', value: 1 });
    await sourceCol
      .aggregate([{ $match: { key: 'agg-out-seed' } }, { $out: 'agg_out_target' }])
      .toArray();
    expect(await pipelineOutTarget.countDocuments({})).toBe(1);
    await clearTestMongoDirtyCollections([harness.client]);
    expect(await pipelineOutTarget.countDocuments({})).toBe(0);

    await sourceCol.insertOne({ key: 'agg-chained-out-seed', value: 2 });
    await sourceCol
      .aggregate([{ $match: { key: 'agg-chained-out-seed' } }])
      .out('agg_chained_out_target')
      .toArray();
    expect(await chainedOutTarget.countDocuments({})).toBe(1);
    await clearTestMongoDirtyCollections([harness.client]);
    expect(await chainedOutTarget.countDocuments({})).toBe(0);

    await sourceCol.insertOne({ key: 'agg-chained-merge-seed', value: 3 });
    await sourceCol
      .aggregate([{ $match: { key: 'agg-chained-merge-seed' } }])
      .addStage({ $merge: 'agg_chained_merge_target' })
      .toArray();
    expect(await chainedMergeTarget.countDocuments({})).toBe(1);
    await clearTestMongoDirtyCollections([harness.client]);
    expect(await chainedMergeTarget.countDocuments({})).toBe(0);
  });

  it('cleans collections written via raw db.command without re-dirtying target handle', async () => {
    const db = harness.client.connection.db;
    if (!db) {
      throw new Error('Expected connected Mongo db instance');
    }

    // 预缓存目标句柄并清空初始脏标记，确保清理完全依赖 db.command 追踪触发。
    const targetCol = harness.client.connection.collection('raw_command_written_target');
    await clearTestMongoDirtyCollections([harness.client]);

    await db.command({ ping: 1 });
    await db.command({
      insert: 'raw_command_written_target',
      documents: [{ key: 'cmd-seed' }]
    });

    expect(await targetCol.countDocuments({})).toBe(1);
    await clearTestMongoDirtyCollections([harness.client]);
    expect(await targetCol.countDocuments({})).toBe(0);
  });

  it('surfaces non-NamespaceNotFound cleanup errors and retains dirty state for retry', async () => {
    const fakeClient = new Mongoose();
    const deleteManyError = Object.assign(new Error('simulated cleanup failure'), { code: 13 });
    let shouldFail = true;
    const deleteManySpy = vi.fn(async () => {
      if (shouldFail) {
        throw deleteManyError;
      }
      return { deletedCount: 1 };
    });
    const fakeRawCollection = {
      collectionName: 'failing_cleanup_col',
      insertOne: vi.fn(async () => ({ acknowledged: true })),
      deleteMany: deleteManySpy
    };
    const fakeDb = {
      collection: vi.fn(() => fakeRawCollection)
    };
    Object.defineProperty(fakeClient, 'connection', {
      value: { readyState: 1, db: fakeDb, collections: {} },
      configurable: true
    });

    await enableTestMongoIndexReadiness([fakeClient]);
    try {
      await (fakeDb.collection as (name: string) => typeof fakeRawCollection)(
        'failing_cleanup_col'
      ).insertOne();
      await expect(clearTestMongoDirtyCollections([fakeClient])).rejects.toThrow(
        'simulated cleanup failure'
      );

      shouldFail = false;
      await clearTestMongoDirtyCollections([fakeClient]);
      expect(deleteManySpy).toHaveBeenCalledTimes(2);

      // 成功后已从脏集合移除，再次清理不会重复删除。
      await clearTestMongoDirtyCollections([fakeClient]);
      expect(deleteManySpy).toHaveBeenCalledTimes(2);
    } finally {
      disableTestMongoIndexReadiness([fakeClient]);
    }
  });
});
