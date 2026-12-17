import { EventEmitter } from 'node:events';
import { Mongoose, Types } from 'mongoose';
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

  it('cleans target collections written by pipeline $out, chained .out(), .addStage($merge), .clone().out(), and options.out', async () => {
    const sourceCol = harness.client.connection.collection(collectionName);
    const pipelineOutTarget = harness.client.connection.collection('agg_out_target');
    const chainedOutTarget = harness.client.connection.collection('agg_chained_out_target');
    const chainedMergeTarget = harness.client.connection.collection('agg_chained_merge_target');
    const clonedOutTarget = harness.client.connection.collection('agg_cloned_out_target');
    const optionsOutTarget = harness.client.connection.collection('agg_options_out_target');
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

    await sourceCol.insertOne({ key: 'agg-cloned-out-seed', value: 4 });
    await sourceCol
      .aggregate([{ $match: { key: 'agg-cloned-out-seed' } }])
      .clone()
      .out('agg_cloned_out_target')
      .toArray();
    expect(await clonedOutTarget.countDocuments({})).toBe(1);
    await clearTestMongoDirtyCollections([harness.client]);
    expect(await clonedOutTarget.countDocuments({})).toBe(0);

    await sourceCol.insertOne({ key: 'agg-options-out-seed', value: 5 });
    await sourceCol
      .aggregate([{ $match: { key: 'agg-options-out-seed' } }], {
        out: 'agg_options_out_target'
      })
      .toArray();
    expect(await optionsOutTarget.countDocuments({})).toBe(1);
    await clearTestMongoDirtyCollections([harness.client]);
    expect(await optionsOutTarget.countDocuments({})).toBe(0);
  });

  it('cleans collections written via raw db.command while keeping read-only commands on fast path', async () => {
    const db = harness.client.connection.db;
    if (!db) {
      throw new Error('Expected connected Mongo db instance');
    }

    const targetCol = harness.client.connection.collection('raw_command_written_target');
    await clearTestMongoDirtyCollections([harness.client]);

    const listSpy = vi.spyOn(db, 'collections');
    try {
      await db.command({ ping: 1 });
      await harness.client.connection
        .collection(collectionName)
        .aggregate([{ $limit: 1 }])
        .toArray();
      await clearTestMongoDirtyCollections([harness.client]);
      expect(listSpy).not.toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
    }

    await db.command({
      insert: 'raw_command_written_target',
      documents: [{ key: 'cmd-seed' }]
    });

    expect(await targetCol.countDocuments({})).toBe(1);
    await clearTestMongoDirtyCollections([harness.client]);
    expect(await targetCol.countDocuments({})).toBe(0);
  });

  it('cleans collections written via admin-dispatched MongoClient.bulkWrite without re-dirtying', async () => {
    const db = harness.client.connection.db;
    if (!db) {
      throw new Error('Expected connected Mongo db instance');
    }

    const bulkTarget = harness.client.connection.collection('client_bulk_write_target');
    await clearTestMongoDirtyCollections([harness.client]);

    const sharedId = new Types.ObjectId();
    await harness.client.connection.getClient().bulkWrite([
      {
        name: 'insertOne',
        namespace: `${db.databaseName}.client_bulk_write_target`,
        document: { _id: sharedId }
      }
    ]);
    expect(await bulkTarget.countDocuments({})).toBe(1);

    await clearTestMongoDirtyCollections([harness.client]);
    expect(await bulkTarget.countDocuments({})).toBe(0);

    // 连续复用同一 _id 验证无 E11000 残留冲突。
    await harness.client.connection.getClient().bulkWrite([
      {
        name: 'insertOne',
        namespace: `${db.databaseName}.client_bulk_write_target`,
        document: { _id: sharedId }
      }
    ]);
    expect(await bulkTarget.countDocuments({})).toBe(1);
    await clearTestMongoDirtyCollections([harness.client]);
    expect(await bulkTarget.countDocuments({})).toBe(0);
  });

  it('falls back to full database cleanup when a client was connected without monitorCommands', async () => {
    const uri = process.env.FASTGPT_TEST_MONGODB_URI;
    if (!uri) {
      throw new Error('Expected FASTGPT_TEST_MONGODB_URI for DAL Mongo readiness test');
    }
    const unmonitored = await createMongoTestHarness({
      uri,
      collections: [],
      connectOptions: { monitorCommands: false }
    });
    try {
      await enableTestMongoIndexReadiness([unmonitored.client]);
      const col = unmonitored.client.connection.collection('unmonitored_fallback_col');
      await col.insertOne({ key: 'fallback-seed' });
      expect(await col.countDocuments({})).toBe(1);

      await clearTestMongoDirtyCollections([unmonitored.client]);
      expect(await col.countDocuments({})).toBe(0);
    } finally {
      disableTestMongoIndexReadiness([unmonitored.client]);
      await unmonitored.close();
    }
  });

  it('surfaces non-NamespaceNotFound cleanup errors and retains dirty state for retry', async () => {
    const fakeClient = new Mongoose();
    const fakeMongoEmitter = Object.assign(new EventEmitter(), { monitorCommands: true });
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
      deleteMany: deleteManySpy
    };
    const fakeDb = {
      databaseName: 'test_db',
      collection: vi.fn(() => fakeRawCollection)
    };
    Object.defineProperty(fakeClient, 'connection', {
      value: {
        readyState: 1,
        db: fakeDb,
        collections: {},
        getClient: () => fakeMongoEmitter
      },
      configurable: true
    });

    await enableTestMongoIndexReadiness([fakeClient]);
    try {
      fakeMongoEmitter.emit('commandStarted', {
        commandName: 'insert',
        databaseName: 'test_db',
        command: { insert: 'failing_cleanup_col' }
      });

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
