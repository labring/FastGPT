import { describe, expect, expectTypeOf, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '../../../../common/zod/enum';
import { ModelScopeEnum, ModelTypeEnum } from '../../../../core/ai/constants';
import { AIModelDocumentDataSchema } from '../../../../core/ai/model/schema';
import {
  type CreateModelBody,
  type ImportFromChannelBody,
  type TestDraftModelBody,
  type UpdateModelBody,
  ModelReferenceSchema,
  ModelTemplateReferenceSchema,
  ImportFromChannelBodySchema,
  ImportFromChannelResponseSchema,
  TestDraftModelBodySchema,
  CreateModelBodySchema,
  CreateModelsFromTemplatesBodySchema,
  DeleteModelsBodySchema,
  TestModelQuerySchema,
  UpdateModelBodySchema,
  UpdateModelOrderBodySchema,
  UpdateModelStatusBodySchema,
  ImportedSystemModelSchema,
  MyLLMModelItemSchema,
  PreviewImportFromChannelQuerySchema,
  PreviewImportFromChannelResponseSchema
} from '../../../../openapi/core/ai/model/api';
import { AIModelPath } from '../../../../openapi/core/ai/model';
import {
  GetModelSummariesResponseSchema,
  ModelSummarySchema
} from '../../../../openapi/core/ai/model/summary';
import { GetAffectedModelsQuerySchema } from '../../../../openapi/core/ai/model/channel/api';
import { openAPIDocument } from '../../../../openapi/provider/devapi';
import { DevApiTagsMap } from '../../../../openapi/tag';

describe('admin system model API schemas', () => {
  it('only accepts modelId as a model reference', () => {
    const modelId = '68ad85a7463006c963799a05';

    expect(ModelReferenceSchema.parse({ modelId, model: 'gpt-4o', channelType: 'system' })).toEqual(
      {
        modelId,
        channelType: 'system'
      }
    );
    expect(() => ModelReferenceSchema.parse({ model: 'gpt-4o', channelType: 'system' })).toThrow();
    expect(TestModelQuerySchema.parse({ modelId, channelId: '1', channelType: 'system' })).toEqual({
      modelId,
      channelId: 1,
      channelType: 'system'
    });
  });

  it('documents the create body modelData as a discriminated union', () => {
    // 回归：曾用 z.unknown().pipe(...) 实现，zod-openapi 只能输出 description，
    // 生成的客户端会把 modelData 当成 null/any。
    const body = openAPIDocument.paths?.['/core/ai/model/create']?.post?.requestBody as
      | { content: { 'application/json': { schema: { properties: Record<string, unknown> } } } }
      | undefined;
    const modelData = body?.content['application/json'].schema.properties.modelData as
      | { type?: string; oneOf?: unknown[] }
      | undefined;

    expect(modelData?.type).toBe('object');
    expect(modelData?.oneOf).toHaveLength(5);
  });

  it('documents both STT price types with their actual fields', () => {
    const operation = openAPIDocument.paths?.['/core/ai/model/create']?.post;
    const body = operation?.requestBody as any;
    const variants = body.content['application/json'].schema.properties.modelData.oneOf;
    const stt = variants.find((variant: any) => variant.properties.type.const === 'stt');
    const priceVariants = stt.properties.pricing.anyOf;
    expect(priceVariants).toHaveLength(2);
    expect(priceVariants[0].properties.type.const).toBe('duration');
    expect(priceVariants[0].properties).not.toHaveProperty('secondsPerUnit');
    expect(priceVariants[0].properties.unitPrice.description).toContain('60');
    expect(priceVariants[1].properties.type.const).toBe('tokens');
    expect(priceVariants[1].properties).not.toHaveProperty('secondsPerUnit');
  });

  it.each([
    { path: '/core/ai/model/create', method: 'post' as const },
    { path: '/core/ai/model/update', method: 'put' as const }
  ])('documents both STT price modes in $path', ({ path, method }) => {
    const body = openAPIDocument.paths?.[path]?.[method]?.requestBody as any;
    const models = body?.content['application/json'].schema.properties.modelData.oneOf as any[];
    const stt = models.find(
      (model) =>
        model.properties.type.const === 'stt' || model.properties.type.enum?.includes('stt')
    );
    const pricing = JSON.stringify(stt?.properties.pricing);
    expect(pricing).not.toContain('secondsPerUnit');
    expect(pricing).toContain('duration');
    expect(pricing).toContain('tokens');
    expect(pricing).toContain('unitPrice');
  });

  it.each([
    { path: '/core/ai/model/create', method: 'post' as const },
    { path: '/core/ai/model/update', method: 'put' as const }
  ])('documents both TTS price modes in $path', ({ path, method }) => {
    const body = openAPIDocument.paths?.[path]?.[method]?.requestBody as any;
    const models = body?.content['application/json'].schema.properties.modelData.oneOf as any[];
    const tts = models.find(
      (model) =>
        model.properties.type.const === 'tts' || model.properties.type.enum?.includes('tts')
    );
    const pricing = JSON.stringify(tts?.properties.pricing);
    expect(pricing).toContain('characters');
    expect(pricing).toContain('tokens');
    expect(pricing).toContain('unitPrice');
    expect(pricing).toContain('inputPrice');
    expect(pricing).toContain('outputPrice');
  });

  it('requires explicit TTS pricing type on create/update/import APIs while accepting legacy unitPrice on historical JSON import', () => {
    const modelId = '68ad85a7463006c963799a05';
    const baseModel = {
      scope: 'system' as const,
      type: 'tts' as const,
      provider: 'OpenAI',
      model: 'tts-1',
      name: 'TTS-1',
      config: { voices: [{ label: 'Alloy', value: 'alloy' }] }
    };

    // 常规创建/更新/渠道导入接口与 STT 一致，要求显式声明计价类型。
    expect(() =>
      CreateModelBodySchema.parse({
        channelType: 'system',
        modelData: { ...baseModel, pricing: { unitPrice: 15 } }
      })
    ).toThrow();
    expect(() =>
      UpdateModelBodySchema.parse({
        modelId,
        channelType: 'system',
        modelData: { ...baseModel, pricing: { unitPrice: 15 } }
      })
    ).toThrow();
    expect(() =>
      ImportFromChannelBodySchema.parse({
        channelId: 1,
        channelType: 'system',
        models: [{ ...baseModel, pricing: { unitPrice: 15 } }]
      })
    ).toThrow();

    expect(
      CreateModelBodySchema.parse({
        channelType: 'system',
        modelData: { ...baseModel, pricing: { type: 'characters', unitPrice: 15 } }
      }).modelData.pricing
    ).toEqual({ type: 'characters', unitPrice: 15 });

    // 历史系统模型 JSON 导入兼容 4.17.6 未带 type 的纯 unitPrice 配置，剥离无关扩展字段并归一化为 characters。
    for (const legacyPricing of [{ unitPrice: 15 }, { unitPrice: 15, extraLegacyField: 'drop' }]) {
      expect(
        ImportedSystemModelSchema.parse({
          ...baseModel,
          modelId,
          pricing: legacyPricing
        }).pricing
      ).toEqual({ type: 'characters', unitPrice: 15 });
    }
    expect(
      ImportedSystemModelSchema.parse({
        ...baseModel,
        modelId,
        pricing: {}
      }).pricing
    ).toEqual({ type: 'characters' });
    expect(
      ImportedSystemModelSchema.parse({
        ...baseModel,
        modelId,
        pricing: { type: 'tokens', inputPrice: 1.5, outputPrice: 12, extraField: 'drop' }
      }).pricing
    ).toEqual({ type: 'tokens', inputPrice: 1.5, outputPrice: 12 });

    for (const invalidPricing of [
      { inputPrice: 10 },
      { outputPrice: 20 },
      { unitPrice: 15, inputPrice: 10 },
      { tiers: [{ inputPrice: 1, outputPrice: 2 }] },
      { type: 'duration', unitPrice: 15 }
    ]) {
      expect(() =>
        ImportedSystemModelSchema.parse({
          ...baseModel,
          modelId,
          pricing: invalidPricing
        })
      ).toThrow();
    }
  });

  it('validates unique model IDs for batch status and delete operations', () => {
    const modelIds = ['68ad85a7463006c963799a05', '68ad85a7463006c963799a06'];

    expect(DeleteModelsBodySchema.parse({ modelIds, channelType: 'system' })).toEqual({
      modelIds,
      channelType: 'system'
    });
    expect(
      UpdateModelStatusBodySchema.parse({ modelIds, isActive: false, channelType: 'system' })
    ).toEqual({
      modelIds,
      isActive: false,
      channelType: 'system'
    });
    expect(() =>
      DeleteModelsBodySchema.parse({ modelIds: [modelIds[0], modelIds[0]], channelType: 'system' })
    ).toThrow('modelIds must be unique');
  });

  it('parses channel imports with the shared model creation contract', () => {
    const modelData = {
      type: 'llm',
      provider: 'openai',
      model: 'openai/gpt-5.4',
      name: 'GPT-5.4',
      scope: 'system',
      config: { maxContext: 128000, maxResponse: 16000, quoteMaxToken: 120000 }
    };

    const body = ImportFromChannelBodySchema.parse({
      channelId: 1,
      channelType: 'system',
      models: [{ ...modelData, isActive: false, sortOrder: 10 }, modelData]
    });

    expect(body.models).toEqual([
      CreateModelBodySchema.parse({
        modelData: { ...modelData, isActive: false, sortOrder: 10 },
        channelType: 'system'
      }).modelData,
      modelData
    ]);
    expect(body.models[0]).not.toHaveProperty('sortOrder');
  });

  it('requires channelType to preview and apply a channel import', () => {
    const preview = PreviewImportFromChannelQuerySchema.safeParse({ channelId: 1 });
    const apply = ImportFromChannelBodySchema.safeParse({ channelId: 1, models: [] });
    const scopeIssue = expect.objectContaining({ path: ['channelType'] });

    expect(preview.error?.issues).toEqual([scopeIssue]);
    expect(apply.error?.issues).toEqual([scopeIssue]);
  });

  it('accepts 100 channel import models and rejects 101', () => {
    const models = Array.from({ length: 101 }, (_, index) => ({
      type: 'llm',
      provider: 'openai',
      model: `openai/model-${index}`,
      name: `Model ${index}`,
      scope: 'team',
      config: { maxContext: 128000, maxResponse: 16000, quoteMaxToken: 120000 }
    }));
    const scope = { channelId: 1, channelType: 'team' };

    expect(
      ImportFromChannelBodySchema.parse({ ...scope, models: models.slice(0, 100) }).models
    ).toHaveLength(100);
    expect(ImportFromChannelBodySchema.safeParse({ ...scope, models }).error?.issues).toEqual([
      expect.objectContaining({ code: 'too_big', path: ['models'], maximum: 100 })
    ]);
  });

  it('rejects associating an existing model through channel import', () => {
    expect(() =>
      ImportFromChannelBodySchema.parse({
        channelId: 1,
        channelType: 'system',
        operations: [
          {
            action: 'associate',
            providerModelSlug: 'openai/gpt-5.4',
            modelId: '68ad85a7463006c963799a05'
          }
        ]
      })
    ).toThrow();
  });

  it('enforces the batch model ID boundaries', () => {
    const modelIds = Array.from({ length: 501 }, (_, index) =>
      (index + 1).toString(16).padStart(24, '0')
    );

    expect(
      DeleteModelsBodySchema.parse({ modelIds: modelIds.slice(0, 500), channelType: 'system' })
        .modelIds
    ).toHaveLength(500);
    expect(() => DeleteModelsBodySchema.parse({ modelIds, channelType: 'system' })).toThrow();
    expect(() =>
      UpdateModelStatusBodySchema.parse({ modelIds: [], isActive: true, channelType: 'system' })
    ).toThrow();
  });

  it('validates a complete model order without the batch-operation limit', () => {
    const first = '68ad85a7463006c963799a05';
    const second = '68ad85a7463006c963799a06';

    expect(
      UpdateModelOrderBodySchema.parse({
        modelIds: [second, first],
        channelType: 'team'
      })
    ).toEqual({
      modelIds: [second, first],
      channelType: 'team'
    });
    expect(() =>
      UpdateModelOrderBodySchema.parse({
        modelIds: [first, first],
        channelType: 'system'
      })
    ).toThrow('modelIds must be unique');
  });

  it('enforces the template creation batch boundary', () => {
    const templates = Array.from({ length: 501 }, (_, index) => ({
      type: 'llm' as const,
      model: `model-${index}`
    }));

    expect(
      CreateModelsFromTemplatesBodySchema.parse({
        templates: templates.slice(0, 500),
        channelType: 'system'
      }).templates
    ).toHaveLength(500);
    expect(
      CreateModelsFromTemplatesBodySchema.parse({
        templates: [{ type: 'llm', model: 'gpt-4o' }],
        channelType: 'system',
        channelIds: [1, 2]
      }).channelIds
    ).toEqual([1, 2]);
    expect(() =>
      CreateModelsFromTemplatesBodySchema.parse({ templates, channelType: 'system' })
    ).toThrow();
  });

  it('strips legacy model fields at write boundaries', () => {
    const modelData = {
      type: 'llm' as const,
      provider: 'OpenAI',
      model: 'gpt-new',
      name: 'GPT New',
      scope: 'system' as const,
      isActive: false,
      config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 }
    };

    expect(
      CreateModelBodySchema.parse({
        modelData: {
          ...modelData,
          modelId: '68ad85a7463006c963799a05',
          legacyClientField: true
        },
        channelType: 'system'
      })
    ).toEqual({ modelData, channelType: 'system' });
  });

  it.each([
    { type: 'llm', config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 } },
    { type: 'embedding', config: { defaultToken: 512, maxToken: 8192, weight: 0 } },
    { type: 'rerank', config: {} },
    { type: 'tts', config: { voices: [] } },
    { type: 'stt', config: {} }
  ])(
    'excludes display ranks from $type configuration writes and JSON exports',
    ({ type, config }) => {
      const modelId = '68ad85a7463006c963799a05';
      const modelData = {
        type,
        config,
        provider: 'OpenAI',
        model: 'test-model',
        name: 'Test',
        scope: 'system',
        sortOrder: 123
      };

      expect(
        CreateModelBodySchema.parse({ modelData, channelType: 'system' }).modelData
      ).not.toHaveProperty('sortOrder');
      expect(
        UpdateModelBodySchema.parse({ modelId, modelData, channelType: 'system' }).modelData
      ).not.toHaveProperty('sortOrder');
      expect(ImportedSystemModelSchema.parse({ ...modelData, modelId })).not.toHaveProperty(
        'sortOrder'
      );
    }
  );

  it('accepts optional model identifier in update data and rejects empty strings', () => {
    const modelId = '68ad85a7463006c963799a05';
    const modelData = {
      type: 'llm' as const,
      provider: 'OpenAI',
      name: 'GPT',
      scope: 'system' as const,
      config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 }
    };

    expect(UpdateModelBodySchema.parse({ modelId, modelData, channelType: 'system' })).toEqual({
      modelId,
      modelData,
      channelType: 'system'
    });
    expect(
      UpdateModelBodySchema.parse({
        modelId,
        modelData: { ...modelData, model: 'renamed-model' },
        channelType: 'system'
      })
    ).toEqual({
      modelId,
      modelData: { ...modelData, model: 'renamed-model' },
      channelType: 'system'
    });
    expect(() =>
      UpdateModelBodySchema.parse({
        modelId,
        modelData: { ...modelData, model: '   ' },
        channelType: 'system'
      })
    ).toThrow();
  });

  it('preserves legacy warnings and distinguishes omitted, cleared and scheduled dates', () => {
    expectTypeOf<string>().toExtend<CreateModelBody['modelData']['plannedDeprecationAt']>();
    expectTypeOf<string>().toExtend<UpdateModelBody['modelData']['plannedDeprecationAt']>();
    expectTypeOf<string>().toExtend<TestDraftModelBody['modelData']['plannedDeprecationAt']>();
    expectTypeOf<string>().toExtend<
      ImportFromChannelBody['models'][number]['plannedDeprecationAt']
    >();
    const modelId = '68ad85a7463006c963799a05';
    const modelData = {
      type: 'llm' as const,
      provider: 'OpenAI',
      name: 'GPT',
      scope: 'system' as const,
      config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 },
      isUpcomingDeprecation: true
    };

    const updated = UpdateModelBodySchema.parse({
      modelId,
      modelData,
      channelType: 'system'
    });
    expect(updated.modelData.isUpcomingDeprecation).toBe(true);
    expect(updated.modelData).not.toHaveProperty('plannedDeprecationAt');

    const scheduled = UpdateModelBodySchema.parse({
      modelId,
      modelData: {
        ...modelData,
        plannedDeprecationAt: '2027-03-31'
      },
      channelType: 'system'
    });
    const midnight = new Date('2027-03-30T16:00:00.000Z');
    expect(scheduled.modelData.plannedDeprecationAt).toEqual(midnight);
    const cleared = UpdateModelBodySchema.parse({
      modelId,
      modelData: { ...modelData, plannedDeprecationAt: null },
      channelType: 'system'
    });
    expect(cleared.modelData.plannedDeprecationAt).toBeNull();
    const created = CreateModelBodySchema.parse({
      modelData: {
        ...modelData,
        model: 'gpt-create',
        plannedDeprecationAt: '2027-03-31T19:30:00+08:00'
      },
      channelType: 'system'
    });
    expect(created.modelData.plannedDeprecationAt).toEqual(midnight);
    const draft = {
      ...created.modelData,
      plannedDeprecationAt: '2027-03-31'
    };
    const channel = { channelId: 1, channelType: 'system' };
    expect(
      TestDraftModelBodySchema.parse({ ...channel, modelData: draft }).modelData
        .plannedDeprecationAt
    ).toEqual(midnight);
    expect(
      ImportFromChannelBodySchema.parse({ ...channel, models: [draft] }).models[0]
        .plannedDeprecationAt
    ).toEqual(midnight);
    const imported = ImportedSystemModelSchema.parse({
      ...created.modelData,
      modelId,
      plannedDeprecationAt: midnight.toISOString()
    });
    expect(imported.plannedDeprecationAt).toEqual(midnight);
    for (const invalid of [true, 0, '', '2027-02-29', '2027-03-31T00:00:00']) {
      const result = UpdateModelBodySchema.safeParse({
        modelId,
        modelData: { ...modelData, plannedDeprecationAt: invalid },
        channelType: 'system'
      });
      expect(result.error?.issues[0].path).toEqual(['modelData', 'plannedDeprecationAt']);
    }
    const invalidWarning = { ...modelData, model: 'gpt-create', isUpcomingDeprecation: 'false' };
    expect(
      CreateModelBodySchema.safeParse({ modelData: invalidWarning, channelType: 'system' }).error
        ?.issues[0].path
    ).toEqual(['modelData', 'isUpcomingDeprecation']);
    expect(AIModelDocumentDataSchema.safeParse(invalidWarning).error?.issues[0].path).toEqual([
      'isUpcomingDeprecation'
    ]);

    const candidate = MyLLMModelItemSchema.parse({
      modelId,
      model: 'gpt-test',
      name: 'GPT',
      provider: 'OpenAI',
      scope: 'system',
      type: 'llm',
      config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 },
      isUpcomingDeprecation: true,
      plannedDeprecationAt: midnight.toISOString()
    });
    expect(candidate.isUpcomingDeprecation).toBe(true);
    expect(candidate).not.toHaveProperty('plannedDeprecationAt');

    const currentValue = GetModelSummariesResponseSchema.parse({
      models: [
        {
          modelId,
          name: 'GPT',
          status: 'active',
          isUpcomingDeprecation: true,
          plannedDeprecationAt: midnight
        }
      ]
    });
    expect(currentValue.models[0].isUpcomingDeprecation).toBe(true);
    expect(currentValue.models[0]).not.toHaveProperty('plannedDeprecationAt');
  });

  it('loads every core model route into the DevAPI document under model resources', () => {
    for (const [path, operations] of Object.entries(AIModelPath ?? {})) {
      expect(openAPIDocument.paths?.[path]).toBeDefined();
      for (const operation of Object.values(operations ?? {})) {
        expect(operation?.tags).toContain(DevApiTagsMap.model);
      }
    }
  });

  it('preserves the created model ID when the channel binding fails', () => {
    const results = [
      {
        status: 'failed',
        modelId: '68ad85a7463006c963799a05',
        model: 'provider/model',
        error: 'binding failed'
      },
      { status: 'failed', model: 'provider/other-model', error: 'modelAlreadyExists' }
    ];
    expect(ImportFromChannelResponseSchema.parse({ results }).results).toEqual(results);
  });

  it('accepts template and blank channel import drafts', () => {
    const blankModelData = {
      type: 'llm' as const,
      model: 'openai/gpt-4o',
      name: 'GPT-4o',
      config: { maxContext: 32000 }
    };
    const result = PreviewImportFromChannelResponseSchema.parse({
      items: [
        {
          providerModelSlug: 'openai/gpt-4o',
          contextLength: 64000,
          maxCompletionTokens: 8000,
          candidate: {
            category: 'template',
            template: { type: 'llm', model: 'gpt-4o' },
            modelData: {
              type: 'llm',
              provider: 'openai',
              model: 'gpt-4o',
              name: 'GPT-4o',
              scope: 'system',
              config: { maxContext: 64000, maxResponse: 8000, quoteMaxToken: 12000 }
            },
            blankModelData
          }
        },
        {
          providerModelSlug: 'unknown/embedding',
          contextLength: 32000,
          candidate: {
            category: 'blank',
            modelData: { model: 'unknown/embedding', name: 'Unknown embedding model' }
          }
        }
      ]
    });

    expect(result.items[0]).toMatchObject({ contextLength: 64000, maxCompletionTokens: 8000 });
    expect(result.items[0].candidate).toMatchObject({
      category: 'template',
      template: { type: 'llm', model: 'gpt-4o' },
      blankModelData
    });
    expect(result.items[1]).toMatchObject({
      contextLength: 32000,
      candidate: { category: 'blank' }
    });
    expect(result.items[1].candidate).not.toHaveProperty('contextLength');
  });

  it('requires a candidate for each upstream model', () => {
    expect(() =>
      PreviewImportFromChannelResponseSchema.parse({
        items: [{ providerModelSlug: 'unknown/model', candidates: [] }]
      })
    ).toThrow();
  });

  it('rejects existing local-model candidates from channel preview', () => {
    expect(() =>
      PreviewImportFromChannelResponseSchema.parse({
        items: [
          {
            providerModelSlug: 'vendor/model',
            candidate: { category: 'existing', modelId: '68ad85a7463006c963799a05' }
          }
        ]
      })
    ).toThrow();
  });

  it('accepts zero and rejects negative or fractional context lengths', () => {
    const baseItem = { category: 'blank' };
    expect(
      PreviewImportFromChannelResponseSchema.parse({
        items: [{ providerModelSlug: 'unknown/model', contextLength: 0, candidate: baseItem }]
      }).items[0]
    ).toMatchObject({ contextLength: 0 });

    for (const contextLength of [-1, 32000.5]) {
      expect(() =>
        PreviewImportFromChannelResponseSchema.parse({
          items: [
            {
              providerModelSlug: 'unknown/model',
              contextLength,
              candidate: baseItem
            }
          ]
        })
      ).toThrow();
    }
  });

  it('keeps type-specific config fields without strict-mode import failures', () => {
    const parsed = ImportedSystemModelSchema.parse({
      modelId: '68ad85a7463006c963799a05',
      scope: 'system',
      type: 'embedding',
      provider: 'openai',
      model: 'text-embedding-3-small',
      name: 'Text embedding 3 small',
      requestUrl: 'https://example.com/v1',
      requestAuth: 'secret-token',
      unknownTopLevel: 'strip-me',
      config: {
        defaultToken: 512,
        maxToken: 8192,
        weight: 100,
        defaultConfig: { dimensions: 1536 },
        dbConfig: { dimensions: 1536 },
        queryConfig: { dimensions: 1024 },
        unknownConfig: 'strip-me'
      }
    });

    expect(parsed).toMatchObject({
      requestUrl: 'https://example.com/v1',
      requestAuth: 'secret-token',
      config: {
        defaultConfig: { dimensions: 1536 },
        dbConfig: { dimensions: 1536 },
        queryConfig: { dimensions: 1024 }
      }
    });
    expect(parsed).not.toHaveProperty('unknownTopLevel');
    expect(parsed.config).not.toHaveProperty('unknownConfig');
  });

  it('parses affectedModels query with various id formats', () => {
    expect(GetAffectedModelsQuerySchema.parse({ ids: [3], channelType: 'system' })).toEqual({
      ids: [3],
      channelType: 'system'
    });
    expect(GetAffectedModelsQuerySchema.parse({ ids: '3', channelType: 'system' })).toEqual({
      ids: [3],
      channelType: 'system'
    });
    expect(GetAffectedModelsQuerySchema.parse({ ids: ['3', '4'], channelType: 'team' })).toEqual({
      ids: [3, 4],
      channelType: 'team'
    });
    expect(GetAffectedModelsQuerySchema.parse({ ids: '3,4', channelType: 'system' })).toEqual({
      ids: [3, 4],
      channelType: 'system'
    });
    expect(() => GetAffectedModelsQuerySchema.parse({ ids: [], channelType: 'system' })).toThrow();
    expect(() =>
      GetAffectedModelsQuerySchema.parse({ ids: 'invalid', channelType: 'system' })
    ).toThrow();
  });

  it('handles read fallbacks and write strictness for model scope, template type, and model summary enums', () => {
    const baseItem = {
      modelId: '68ad85a7463006c963799a05',
      model: 'gpt-5',
      name: 'GPT-5',
      provider: 'OpenAI',
      type: ModelTypeEnum.llm,
      config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 }
    };

    expect(MyLLMModelItemSchema.parse({ ...baseItem, scope: ModelScopeEnum.system }).scope).toBe(
      ModelScopeEnum.system
    );
    expect(MyLLMModelItemSchema.parse({ ...baseItem, scope: ModelScopeEnum.team }).scope).toBe(
      ModelScopeEnum.team
    );
    expect(MyLLMModelItemSchema.parse({ ...baseItem, scope: 'future_scope' }).scope).toBe(
      UNKNOWN_ENUM_VALUE
    );

    expect(
      ModelTemplateReferenceSchema.parse({ type: ModelTypeEnum.embedding, model: 'text-emb-3' })
    ).toEqual({
      type: ModelTypeEnum.embedding,
      model: 'text-emb-3'
    });
    expect(
      ModelTemplateReferenceSchema.safeParse({ type: 'future_type', model: 'text-emb-3' }).success
    ).toBe(false);

    expect(
      ModelSummarySchema.parse({
        modelId: baseItem.modelId,
        type: ModelTypeEnum.llm,
        name: 'GPT-5',
        status: 'active'
      })
    ).toMatchObject({ type: ModelTypeEnum.llm, status: 'active' });
    expect(
      ModelSummarySchema.parse({
        modelId: baseItem.modelId,
        type: 'future_type',
        name: 'Future Model',
        status: 'disabled'
      })
    ).toMatchObject({ type: undefined, status: 'disabled' });
    expect(
      ModelSummarySchema.parse({
        modelId: baseItem.modelId,
        status: 'deleted'
      })
    ).toEqual({ modelId: baseItem.modelId, status: 'deleted' });
    expect(
      ModelSummarySchema.safeParse({
        modelId: baseItem.modelId,
        name: 'Bad Status',
        status: 'future_status'
      }).success
    ).toBe(false);
  });
});
