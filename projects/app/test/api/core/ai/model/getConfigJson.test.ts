import { getRootUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import {
  createAIModel,
  findAIModelDocById,
  getAIModelCollection,
  insertAIModelRawDoc
} from '@test/utils/aiModelFixture';
import { describe, expect, it } from 'vitest';
import getConfigJsonApi from '@/pages/api/core/ai/model/getConfigJson';

describe('GET /api/core/ai/model/getConfigJson', () => {
  it.each([
    { pricing: null, expected: undefined },
    { pricing: {}, expected: { type: 'duration' } },
    { pricing: { unitPrice: 0 }, expected: { type: 'duration', unitPrice: 0 } },
    { pricing: { unitPrice: 0.4 }, expected: { type: 'duration', unitPrice: 0.4 } },
    {
      pricing: { type: 'tokens', inputPrice: 10, outputPrice: 20 },
      expected: { type: 'tokens', inputPrice: 10, outputPrice: 20 }
    }
  ])(
    'exports STT pricing $pricing without changing database records',
    async ({ pricing, expected }) => {
      const root = await getRootUser();
      const raw = {
        model: 'old-node-stt',
        type: ModelTypeEnum.stt,
        provider: 'Private provider',
        name: 'Old node STT',
        scope: 'system',
        requestUrl: 'https://example.com/v1',
        requestAuth: 'fixture-auth',
        pricing,
        config: {}
      };
      const { _id: insertedId } = await insertAIModelRawDoc({ ...raw });
      const before = await getAIModelCollection().findOne({ _id: insertedId });
      const response = await Call<string>(getConfigJsonApi, { auth: root });
      expect(response.code).toBe(200);
      const { pricing: _pricing, ...fields } = raw;
      expect(JSON.parse(response.data)).toEqual([
        {
          ...fields,
          ...(expected !== undefined && { pricing: expected }),
          modelId: String(insertedId)
        }
      ]);
      expect(await getAIModelCollection().findOne({ _id: insertedId })).toEqual(before);
    }
  );

  it('exports unknown STT price types as free without changing stored data', async () => {
    const root = await getRootUser();
    const { _id: insertedId } = await insertAIModelRawDoc({
      model: 'invalid-stt',
      type: ModelTypeEnum.stt,
      provider: 'OpenAI',
      name: 'Invalid STT',
      scope: 'system',
      config: {},
      pricing: { type: 'unknown', unitPrice: 0.4 }
    });
    const before = await getAIModelCollection().findOne({ _id: insertedId });
    const response = await Call<string>(getConfigJsonApi, { auth: root });
    expect(response.code).toBe(200);
    expect(JSON.parse(response.data)[0]).not.toHaveProperty('pricing');
    expect(await getAIModelCollection().findOne({ _id: insertedId })).toEqual(before);
  });

  it('exports an empty JSON array when no system model is installed', async () => {
    const root = await getRootUser();

    const response = await Call<string>(getConfigJsonApi, { auth: root });

    expect(response.code).toBe(200);
    expect(JSON.parse(response.data)).toEqual([]);
  });

  it('exports canonical model data with its stable modelId', async () => {
    const root = await getRootUser();
    const { _id: modelId } = await insertAIModelRawDoc({
      model: 'exported-model',
      type: ModelTypeEnum.llm,
      provider: 'OpenAI',
      name: 'Exported model',
      scope: 'system',
      sortOrder: 123,
      isActive: true,
      plannedDeprecationAt: new Date('2027-03-31T00:00:00+08:00'),
      requestUrl: 'https://example.com/v1',
      requestAuth: 'secret-token',
      inputPrice: 1,
      outputPrice: 2,
      pricing: { tiers: [{ inputPrice: 1000, outputPrice: 2000 }] },
      config: {
        maxContext: 16000,
        maxResponse: 8000,
        quoteMaxToken: 12000,
        toolChoice: true
      },
      metadata: { legacyOnly: true },
      unknownTopLevel: 'strip-me'
    });

    const response = await Call<string>(getConfigJsonApi, { auth: root });

    expect(response.code).toBe(200);
    const exported = JSON.parse(response.data);
    expect(exported).toEqual([
      expect.objectContaining({
        modelId: String(modelId),
        model: 'exported-model',
        plannedDeprecationAt: '2027-03-30T16:00:00.000Z',
        type: ModelTypeEnum.llm,
        provider: 'OpenAI',
        requestUrl: 'https://example.com/v1',
        requestAuth: 'secret-token',
        config: expect.objectContaining({ maxContext: 16000, toolChoice: true })
      })
    ]);
    expect(exported[0]).not.toHaveProperty('_id');
    expect(exported[0]).not.toHaveProperty('metadata');
    expect(exported[0]).not.toHaveProperty('unknownTopLevel');
    expect(exported[0]).not.toHaveProperty('sortOrder');
    expect(exported[0]).toMatchObject({
      pricing: { tiers: [{ inputPrice: 1000, outputPrice: 2000 }] }
    });
    expect(exported[0]).not.toHaveProperty('inputPrice');
    expect(exported[0]).not.toHaveProperty('outputPrice');
    // 导出不触发历史金额换算或数据库回写。
    expect(await findAIModelDocById(modelId)).toMatchObject({
      inputPrice: 1,
      outputPrice: 2,
      sortOrder: 123
    });
  });

  it('rejects export when an active rerank model has null or missing config instead of coercing to empty object', async () => {
    const root = await getRootUser();
    await insertAIModelRawDoc({
      model: 'broken-rerank-null-config',
      type: ModelTypeEnum.rerank,
      provider: 'OpenAI',
      name: 'Broken Rerank Null',
      scope: ModelScopeEnum.system,
      isActive: true,
      config: null
    });

    const nullResponse = await Call<string>(getConfigJsonApi, { auth: root });
    expect(nullResponse.code).not.toBe(200);
    expect(nullResponse.data).toBeUndefined();

    await getAIModelCollection().deleteMany({});
    await getAIModelCollection().insertOne({
      model: 'broken-rerank-missing-config',
      type: ModelTypeEnum.rerank,
      provider: 'OpenAI',
      name: 'Broken Rerank Missing',
      scope: ModelScopeEnum.system,
      isActive: true
    } as any);

    const missingResponse = await Call<string>(getConfigJsonApi, { auth: root });
    expect(missingResponse.code).not.toBe(200);
    expect(missingResponse.data).toBeUndefined();
  });

  it('exports a rerank model when optional top-level fields are omitted', async () => {
    const root = await getRootUser();
    const { _id: modelId } = await insertAIModelRawDoc({
      model: 'omitted-optional-rerank',
      type: ModelTypeEnum.rerank,
      provider: 'OpenAI',
      name: 'Omitted Optional Rerank',
      scope: ModelScopeEnum.system,
      config: {}
    });

    const response = await Call<string>(getConfigJsonApi, { auth: root });
    expect(response.code).toBe(200);
    const exported = JSON.parse(response.data);
    expect(exported).toEqual([
      {
        modelId: String(modelId),
        model: 'omitted-optional-rerank',
        type: ModelTypeEnum.rerank,
        provider: 'OpenAI',
        name: 'Omitted Optional Rerank',
        scope: ModelScopeEnum.system,
        config: {}
      }
    ]);
    for (const field of [
      'requestUrl',
      'requestAuth',
      'testMode',
      'sortOrder',
      'isActive',
      'isUpcomingDeprecation'
    ]) {
      expect(Object.hasOwn(exported[0], field)).toBe(false);
    }
  });

  it.each([
    'requestUrl',
    'requestAuth',
    'testMode',
    'sortOrder',
    'isActive',
    'isUpcomingDeprecation'
  ] as const)(
    'rejects export when optional top-level field %s is explicitly persisted as null',
    async (field) => {
      const root = await getRootUser();
      await insertAIModelRawDoc({
        model: `explicit-null-${field}`,
        type: ModelTypeEnum.rerank,
        provider: 'OpenAI',
        name: `Explicit Null ${field}`,
        scope: ModelScopeEnum.system,
        isActive: true,
        config: {},
        [field]: null
      });

      const response = await Call<string>(getConfigJsonApi, { auth: root });
      expect(response.code).not.toBe(200);
      expect(response.data).toBeUndefined();
    }
  );

  it('rejects unauthenticated configuration exports', async () => {
    await createAIModel({
      model: 'private-model',
      type: ModelTypeEnum.llm,
      provider: 'OpenAI',
      name: 'Private model',
      scope: ModelScopeEnum.system,
      isActive: true,
      requestAuth: 'must-not-leak',
      config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 }
    });

    const response = await Call<string>(getConfigJsonApi);

    expect(response.code).not.toBe(200);
    expect(response.data).toBeUndefined();
    expect(JSON.stringify(response.error)).not.toContain('must-not-leak');
  });
});
