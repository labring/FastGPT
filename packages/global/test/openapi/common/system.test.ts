import { describe, expect, expectTypeOf, it } from 'vitest';
import { ModelTypeEnum } from '../../../core/ai/constants';
import {
  MyEmbeddingModelItemSchema,
  type MyEmbeddingModelItemType,
  MyLLMModelItemSchema
} from '../../../openapi/core/ai/model/api';
import { GetSystemInitDataResponseSchema } from '../../../openapi/common/system/api';
import { openAPIDocument } from '../../../openapi/provider/devapi';
import { StandardSubLevelEnum } from '../../../support/wallet/sub/constants';
import { SubPlanInputSchema } from '../../../support/wallet/sub/type';

const desensitizedEmbeddingModel = {
  modelId: '68ad85a7463006c963799a01',
  type: ModelTypeEnum.embedding,
  provider: 'OpenAI',
  model: 'text-embedding-3-small',
  name: 'Embedding-2',
  scope: 'system' as const,
  config: {
    defaultToken: 500,
    maxToken: 3000
  }
};

describe('system initialization OpenAPI contract', () => {
  it('drops the retired Workflow Builder visibility setting', () => {
    const result = GetSystemInitDataResponseSchema.parse({
      feConfigs: { show_workflow_builder: false }
    });
    expect(result.feConfigs).not.toHaveProperty('show_workflow_builder');
  });

  it('declares SSO capabilities without returning the stored root address', () => {
    const result = GetSystemInitDataResponseSchema.parse({
      feConfigs: {
        sso: {
          enabled: true,
          title: 'Company SSO',
          url: 'https://sso.internal.example.com',
          secret: 'private'
        }
      }
    });
    expect(result.feConfigs?.sso).toEqual({ enabled: true, title: 'Company SSO' });
  });
  it('accepts page-specific configuration without inserting unused upload fields', () => {
    const feConfigs = { systemTitle: 'Public page', favicon: '/custom.ico' };
    const result = GetSystemInitDataResponseSchema.parse({ feConfigs });
    expect(result.feConfigs).toEqual(feConfigs);
  });
  it('drops all model catalog fields from system initialization', () => {
    const modelWithSecrets = {
      ...desensitizedEmbeddingModel,
      requestUrl: 'https://provider.example/v1',
      requestAuth: 'model-secret',
      config: {
        ...desensitizedEmbeddingModel.config,
        defaultConfig: { secret: 'default-config' },
        dbConfig: { secret: 'db-config' },
        queryConfig: { secret: 'query-config' }
      }
    };

    const result = GetSystemInitDataResponseSchema.parse({
      activeModelList: [modelWithSecrets],
      defaultModels: { embedding: modelWithSecrets }
    });

    expect(result).not.toHaveProperty('activeModelList');
    expect(result).not.toHaveProperty('defaultModels');
    expect(JSON.stringify(result)).not.toContain('model-secret');
  });

  it('accepts legacy partial standard plans with a stored activity expiration date', () => {
    const activityExpirationTime = new Date('2026-08-31T16:00:00.000Z');
    const plan = {
      price: 0,
      totalPoints: 100,
      maxTeamMember: 1,
      maxAppAmount: 10,
      maxDatasetAmount: 3,
      maxDatasetSize: 600,
      chatHistoryStoreDuration: 30
    };

    const result = GetSystemInitDataResponseSchema.parse({
      subPlans: {
        standard: {
          [StandardSubLevelEnum.free]: plan,
          [StandardSubLevelEnum.basic]: plan,
          [StandardSubLevelEnum.advanced]: plan,
          [StandardSubLevelEnum.custom]: {
            name: 'Custom Plan',
            customFormUrl: 'https://example.com/contact'
          }
        },
        activityExpirationTime
      }
    });

    expect(result.subPlans?.standard).toEqual({
      [StandardSubLevelEnum.free]: plan,
      [StandardSubLevelEnum.basic]: plan,
      [StandardSubLevelEnum.advanced]: plan,
      [StandardSubLevelEnum.custom]: {
        name: 'Custom Plan',
        customFormUrl: 'https://example.com/contact'
      }
    });
    expect(result.subPlans?.activityExpirationTime).toEqual(new Date(activityExpirationTime));
  });

  it.each(['', null, '2026-08-31T16:00:00.000Z'])(
    'rejects a non-Date activity expiration value at read time',
    (value) => {
      expect(() =>
        GetSystemInitDataResponseSchema.parse({
          subPlans: { activityExpirationTime: value }
        })
      ).toThrow();
    }
  );

  it('preserves integer plan and bonus points from configuration input to initialization', () => {
    const subPlans = SubPlanInputSchema.parse({
      standard: {
        [StandardSubLevelEnum.basic]: {
          price: '10',
          totalPoints: '1000',
          annualBonusPoints: '1',
          maxTeamMember: '1',
          maxAppAmount: '10',
          maxDatasetAmount: '3',
          maxDatasetSize: '600',
          chatHistoryStoreDuration: '30'
        },
        [StandardSubLevelEnum.custom]: { totalPoints: '0', annualBonusPoints: '' }
      },
      extraPoints: {
        packages: [
          { points: '1000', month: '1', price: '10', activityBonusPoints: '125' },
          { points: 0, month: 1, price: 0, activityBonusPoints: null }
        ]
      }
    });

    expect(subPlans.standard?.[StandardSubLevelEnum.basic]).toMatchObject({
      totalPoints: 1000,
      annualBonusPoints: 1
    });
    expect(subPlans.standard?.[StandardSubLevelEnum.custom]).toEqual({ totalPoints: 0 });
    expect(subPlans.extraPoints?.packages).toEqual([
      { points: 1000, month: 1, price: 10, activityBonusPoints: 125 },
      { points: 0, month: 1, price: 0, activityBonusPoints: undefined }
    ]);
    expect(GetSystemInitDataResponseSchema.parse({ subPlans }).subPlans).toEqual(subPlans);
  });

  it('rejects fractional and invalid point inputs while retaining integer resource limits', () => {
    for (const value of [0.5, -1, NaN, Infinity, 'invalid']) {
      for (const field of ['totalPoints', 'annualBonusPoints']) {
        expect(
          SubPlanInputSchema.safeParse({ standard: { custom: { [field]: value } } }).success
        ).toBe(false);
      }
      for (const field of ['points', 'activityBonusPoints']) {
        expect(
          SubPlanInputSchema.safeParse({
            extraPoints: { packages: [{ points: 1, month: 1, price: 1, [field]: value }] }
          }).success
        ).toBe(false);
      }
    }

    expect(
      SubPlanInputSchema.safeParse({ standard: { custom: { maxTeamMember: 1.5 } } }).success
    ).toBe(false);
    expect(
      SubPlanInputSchema.safeParse({
        extraPoints: { packages: [{ points: 1, month: 1.5, price: 1 }] }
      }).success
    ).toBe(false);
  });

  it('rejects dirty subscription values at read time', () => {
    expect(() =>
      GetSystemInitDataResponseSchema.parse({
        subPlans: {
          standard: {
            [StandardSubLevelEnum.custom]: {
              priceDesc: '定制化计费',
              customDescriptions: ['专属客户经理'],
              customFormUrl: 'https://example.com/contact'
            }
          },
          extraDatasetSize: { price: '4' }
        }
      })
    ).toThrow();
  });

  it('defaults missing embedding model weight to zero', () => {
    expect(MyEmbeddingModelItemSchema.parse(desensitizedEmbeddingModel)).toEqual({
      ...desensitizedEmbeddingModel,
      config: { ...desensitizedEmbeddingModel.config, weight: 0 }
    });
    expectTypeOf<MyEmbeddingModelItemType['config']['weight']>().toEqualTypeOf<number>();
  });

  it('preserves an explicitly configured embedding model weight', () => {
    expect(
      MyEmbeddingModelItemSchema.parse({
        ...desensitizedEmbeddingModel,
        config: { ...desensitizedEmbeddingModel.config, weight: 2 }
      })
    ).toEqual({
      ...desensitizedEmbeddingModel,
      config: { ...desensitizedEmbeddingModel.config, weight: 2 }
    });
  });

  it('accepts an LLM model without functionCall', () => {
    expect(
      MyLLMModelItemSchema.parse({
        modelId: '68ad85a7463006c963799a02',
        type: ModelTypeEnum.llm,
        provider: 'OpenAI',
        model: 'gpt-5',
        name: 'GPT-5',
        scope: 'system',
        config: {
          maxContext: 128000,
          maxResponse: 16000,
          quoteMaxToken: 12000
        }
      })
    ).not.toHaveProperty('config.functionCall');
  });

  it('uses an executable single-segment default example for /system/plugin/{path} in Dev API', () => {
    const operation = openAPIDocument.paths?.['/system/plugin/{path}']?.get;
    expect(operation).toBeDefined();
    expect(operation?.description).toContain('/api/system/plugin/models/openai.svg');

    const pathParam = operation?.parameters?.find(
      (param) => 'in' in param && param.in === 'path' && param.name === 'path'
    );
    expect(pathParam).toBeDefined();
    const defaultExample =
      pathParam && 'examples' in pathParam ? pathParam.examples?.default : undefined;
    const exampleValue =
      defaultExample && 'value' in defaultExample ? defaultExample.value : undefined;

    expect(exampleValue).toBe('openai.svg');
    expect(String(exampleValue)).not.toContain('/');
  });
});
