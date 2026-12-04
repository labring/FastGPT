import { describe, expect, it, vi } from 'vitest';
import { Types } from '@fastgpt/service/common/mongo';
import { MongoAIModel } from '@fastgpt/service/core/ai/model/schema';
import { MongoAIModelCatalog } from '@fastgpt/service/core/ai/model/catalog/schema';
import {
  backfillSTTPricingTypeRecord,
  backfillTTSPricingTypeRecord
} from '@/migration/tasks/4180/20261120_migrate_model_pricing/service';

vi.unmock('@fastgpt/service/common/mongo/sessionRun');

const seed = async (overrides: Record<string, unknown> = {}) => {
  const _id = new Types.ObjectId();
  const raw = {
    _id,
    type: 'stt',
    scope: 'system',
    model: `stt-${_id}`,
    name: 'STT',
    provider: 'openai',
    config: {},
    requestAuth: 'fixture-secret',
    ...overrides
  };
  await MongoAIModel.collection.insertOne(raw as any);
  return raw;
};

describe('20261120_migrate_model_pricing service (STT backfill)', () => {
  it('does not overwrite malformed explicit types or invalid pricing objects', async () => {
    for (const pricing of [
      { type: null },
      { type: 'unknown' },
      { unitPrice: -1 },
      [],
      true,
      'invalid'
    ]) {
      const raw = await seed({ pricing });
      await expect(backfillSTTPricingTypeRecord(String(raw._id))).rejects.toThrow();
      expect(await MongoAIModel.collection.findOne({ _id: raw._id })).toEqual(raw);
    }
  });

  it('rolls back pricing and catalog revisions together on write failure', async () => {
    const raw = await seed({ pricing: { unitPrice: 0.2 } });
    const catalogs = await MongoAIModelCatalog.find({}).lean();
    const spy = vi
      .spyOn(MongoAIModel.collection, 'updateOne')
      .mockRejectedValueOnce(new Error('write failed'));
    try {
      await expect(backfillSTTPricingTypeRecord(String(raw._id))).rejects.toThrow('write failed');
    } finally {
      spy.mockRestore();
    }
    expect(await MongoAIModel.collection.findOne({ _id: raw._id })).toEqual(raw);
    expect(await MongoAIModelCatalog.find({}).lean()).toEqual(catalogs);
  });

  it('preserves a concurrent explicit token configuration by re-reading inside the transaction', async () => {
    const raw = await seed({ pricing: { unitPrice: 0.2 } });
    const collection = MongoAIModel.collection;
    const find = collection.findOne.bind(collection);
    const spy = vi.spyOn(collection, 'findOne').mockImplementationOnce(async (...args: any[]) => {
      const before = await find(...(args as Parameters<typeof find>));
      await collection.updateOne(
        { _id: raw._id },
        { $set: { pricing: { type: 'tokens', unitPrice: 10 } } }
      );
      return before;
    });
    try {
      await backfillSTTPricingTypeRecord(String(raw._id));
    } finally {
      spy.mockRestore();
    }
    expect((await collection.findOne({ _id: raw._id }))?.pricing).toEqual({
      type: 'tokens',
      unitPrice: 10
    });
    await expect(
      backfillSTTPricingTypeRecord(String(new Types.ObjectId()))
    ).resolves.toBeUndefined();
  });
});

describe('20261120_migrate_model_pricing service (TTS backfill)', () => {
  const seedTts = (overrides: Record<string, unknown> = {}) =>
    seed({
      type: 'tts',
      name: 'TTS',
      config: { voices: [{ label: 'Alloy', value: 'alloy' }] },
      ...overrides
    });

  it('rejects malformed or conflicting TTS pricing objects without modifying them', async () => {
    for (const pricing of [
      { type: null },
      { type: 'duration', unitPrice: 1 },
      { type: 'unknown' },
      { unitPrice: -1 },
      { inputPrice: 600 },
      { outputPrice: 12000 },
      { unitPrice: 15, inputPrice: 600 },
      { tiers: [{ inputPrice: 1, outputPrice: 2 }] },
      [],
      'invalid'
    ]) {
      const raw = await seedTts({ pricing });
      await expect(backfillTTSPricingTypeRecord(String(raw._id))).rejects.toThrow();
      expect(await MongoAIModel.collection.findOne({ _id: raw._id })).toEqual(raw);
    }
  });

  it('backfills legacy TTS pricing to characters and preserves concurrent explicit token pricing', async () => {
    const legacy = await seedTts({ pricing: { unitPrice: 15000 } });
    await backfillTTSPricingTypeRecord(String(legacy._id));
    expect((await MongoAIModel.collection.findOne({ _id: legacy._id }))?.pricing).toEqual({
      type: 'characters',
      unitPrice: 15000
    });

    const concurrent = await seedTts({ pricing: { unitPrice: 15000 } });
    const collection = MongoAIModel.collection;
    const find = collection.findOne.bind(collection);
    const spy = vi.spyOn(collection, 'findOne').mockImplementationOnce(async (...args: any[]) => {
      const before = await find(...(args as Parameters<typeof find>));
      await collection.updateOne(
        { _id: concurrent._id },
        { $set: { pricing: { type: 'tokens', inputPrice: 600, outputPrice: 12000 } } }
      );
      return before;
    });
    try {
      await backfillTTSPricingTypeRecord(String(concurrent._id));
    } finally {
      spy.mockRestore();
    }
    expect((await collection.findOne({ _id: concurrent._id }))?.pricing).toEqual({
      type: 'tokens',
      inputPrice: 600,
      outputPrice: 12000
    });
  });
});
