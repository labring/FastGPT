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
