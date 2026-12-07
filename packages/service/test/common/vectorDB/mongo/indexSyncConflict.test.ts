import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildWorkerIsolatedDatabaseName } from '@fastgpt/dal/db/testing';
import { serviceEnv } from '@fastgpt/service/env';
import {
  connectEmbeddingMongo,
  initEmbeddingMongo
} from '@fastgpt/service/common/vectorDB/mongo/controller';
import * as searchIndexModule from '@fastgpt/service/common/vectorDB/mongo/searchIndex';
import {
  embeddingMongo,
  MongoDatasetDataEmbedding
} from '@fastgpt/service/common/vectorDB/mongo/schema';

const buildDedicatedSearchMongoUrl = (baseUri: string, dbName: string): string => {
  const url = new URL(baseUri);
  url.pathname = `/${dbName}`;
  return url.toString();
};

describe('Mongo embedding ordinary index conflict handling (real MongoDB)', () => {
  const originalSearchUrl = serviceEnv.SEARCH_MONGO_URL;

  beforeAll(async () => {
    const baseMongoUri = process.env.MONGODB_URI;
    if (!baseMongoUri) {
      throw new Error('MONGODB_URI must be set by test setup');
    }
    Reflect.set(
      serviceEnv,
      'SEARCH_MONGO_URL',
      buildDedicatedSearchMongoUrl(
        baseMongoUri,
        buildWorkerIsolatedDatabaseName('fg_vec_idx_conflict')
      )
    );
    await connectEmbeddingMongo();
  });

  afterAll(async () => {
    Reflect.set(globalThis, 'embeddingMongoConnecting', undefined);
    try {
      await embeddingMongo.connection.db?.dropDatabase();
      await embeddingMongo.disconnect();
    } finally {
      Reflect.set(serviceEnv, 'SEARCH_MONGO_URL', originalSearchUrl);
    }
  });

  let ensureSearchIndexSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    await MongoDatasetDataEmbedding.collection.drop().catch((error: { code?: number }) => {
      if (error?.code !== 26) throw error;
    });
    ensureSearchIndexSpy = vi
      .spyOn(searchIndexModule, 'ensureMongoSearchIndex')
      .mockResolvedValue(undefined);
  });

  it('rejects init without auto-dropping conflicting ordinary indexes, then succeeds on retry once fixed', async () => {
    await MongoDatasetDataEmbedding.collection.createIndex(
      { teamId: 1, datasetId: 1, collectionId: 1 },
      { name: 'teamId_1_datasetId_1_collectionId_1', unique: true }
    );

    await expect(initEmbeddingMongo()).rejects.toThrow('Failed to sync');
    expect(ensureSearchIndexSpy).not.toHaveBeenCalled();

    // Conflicting legacy index must be preserved (no silent drop) while init does not cache success.
    const liveDuringConflict = await MongoDatasetDataEmbedding.collection.listIndexes().toArray();
    expect(
      liveDuringConflict.find((idx) => idx.name === 'teamId_1_datasetId_1_collectionId_1')?.unique
    ).toBe(true);

    // Second attempt before fixing the conflict must still fail rather than reusing cached init.
    await expect(initEmbeddingMongo()).rejects.toThrow('Failed to sync');
    expect(ensureSearchIndexSpy).not.toHaveBeenCalled();

    await MongoDatasetDataEmbedding.collection.dropIndex('teamId_1_datasetId_1_collectionId_1');
    await expect(initEmbeddingMongo()).resolves.toBeUndefined();
    expect(ensureSearchIndexSpy).toHaveBeenCalledTimes(1);

    const liveAfterFix = await MongoDatasetDataEmbedding.collection.listIndexes().toArray();
    const restoredIndex = liveAfterFix.find(
      (idx) => idx.name === 'teamId_1_datasetId_1_collectionId_1'
    );
    expect(restoredIndex).toBeDefined();
    expect(restoredIndex?.unique).toBeUndefined();
    expect(liveAfterFix.some((idx) => idx.name === 'createTime_1')).toBe(true);
  });
});
