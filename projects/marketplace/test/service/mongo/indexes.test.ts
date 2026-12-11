import { randomUUID } from 'node:crypto';
import { Mongoose, Schema } from 'mongoose';
import { describe, expect, it, vi } from 'vitest';
import { defineIndex, syncMarketplaceModelIndexes } from '../../../src/service/mongo/indexes';

const createDeferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const createIsolatedModel = () => {
  const mongooseInstance = new Mongoose();
  const suffix = randomUUID().replaceAll('-', '');
  return mongooseInstance.model(
    `MarketplaceIndexTest${suffix}`,
    new Schema({ value: String }, { autoIndex: false, autoCreate: false }),
    `marketplace_index_tests_${suffix}`
  );
};

describe('marketplace mongo indexes helper', () => {
  it('registers explicit regular, unique, sparse, named, and TTL indexes on schema', () => {
    const schema = new Schema({
      pluginId: String,
      version: String,
      expiredTime: Date
    });

    defineIndex(schema, {
      key: { pluginId: 1, version: 1 },
      options: { unique: true }
    });
    defineIndex(schema, {
      key: { expiredTime: 1 },
      options: { expireAfterSeconds: 0, sparse: true, name: 'fg_mp_test_expire' }
    });

    expect(schema.indexes()).toEqual([
      [
        { pluginId: 1, version: 1 },
        { background: true, unique: true }
      ],
      [
        { expiredTime: 1 },
        { background: true, expireAfterSeconds: 0, sparse: true, name: 'fg_mp_test_expire' }
      ]
    ]);
  });

  it('creates missing indexes in background and logs only when new indexes exist', async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const model = createIsolatedModel();
    const diffSpy = vi.spyOn(model, 'diffIndexes').mockResolvedValue({
      toDrop: [],
      toCreate: [{ pluginId: 1, version: 1 }]
    });
    const createSpy = vi.spyOn(model, 'createIndexes').mockResolvedValue(undefined);

    await expect(syncMarketplaceModelIndexes({ model, logger })).resolves.toBeUndefined();

    expect(diffSpy).toHaveBeenCalledExactlyOnceWith({ indexOptionsToCreate: true });
    expect(createSpy).toHaveBeenCalledExactlyOnceWith({ background: true });
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledExactlyOnceWith('MongoDB indexes synchronized', {
      collectionName: model.collection.collectionName,
      created: 1
    });
  });

  it('warns on extra database indexes without dropping them and skips info log when nothing created', async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const model = createIsolatedModel();
    const diffSpy = vi.spyOn(model, 'diffIndexes').mockResolvedValue({
      toDrop: ['legacy_custom_idx'],
      toCreate: []
    });
    const createSpy = vi.spyOn(model, 'createIndexes').mockResolvedValue(undefined);

    await expect(syncMarketplaceModelIndexes({ model, logger })).resolves.toBeUndefined();

    expect(diffSpy).toHaveBeenCalledExactlyOnceWith({ indexOptionsToCreate: true });
    expect(createSpy).toHaveBeenCalledExactlyOnceWith({ background: true });
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      'Detected MongoDB indexes not declared by FastGPT schema',
      {
        collectionName: model.collection.collectionName,
        indexNames: ['legacy_custom_idx']
      }
    );
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent sync calls per model and allows subsequent re-sync after completion or failure', async () => {
    const deferred = createDeferred<{ toDrop: unknown[]; toCreate: unknown[] }>();
    const model = createIsolatedModel();
    const diffSpy = vi.spyOn(model, 'diffIndexes').mockImplementationOnce(() => deferred.promise);
    const createSpy = vi.spyOn(model, 'createIndexes').mockResolvedValue(undefined);
    const logger = { info: vi.fn(), warn: vi.fn() };

    const first = syncMarketplaceModelIndexes({ model, logger });
    const second = syncMarketplaceModelIndexes({ model, logger });

    expect(diffSpy).toHaveBeenCalledTimes(1);

    deferred.reject(new Error('transient diff error'));
    await expect(first).rejects.toThrow('transient diff error');
    await expect(second).rejects.toThrow('transient diff error');

    const successDeferred = createDeferred<{ toDrop: unknown[]; toCreate: unknown[] }>();
    diffSpy.mockImplementationOnce(() => successDeferred.promise);
    const third = syncMarketplaceModelIndexes({ model, logger });
    const fourth = syncMarketplaceModelIndexes({ model, logger });
    expect(diffSpy).toHaveBeenCalledTimes(2);

    successDeferred.resolve({ toDrop: [], toCreate: [] });
    await expect(third).resolves.toBeUndefined();
    await expect(fourth).resolves.toBeUndefined();
    expect(createSpy).toHaveBeenCalledTimes(1);

    diffSpy.mockResolvedValueOnce({ toDrop: [], toCreate: [] });
    await expect(syncMarketplaceModelIndexes({ model, logger })).resolves.toBeUndefined();
    expect(diffSpy).toHaveBeenCalledTimes(3);
    expect(createSpy).toHaveBeenCalledTimes(2);
  });
});
