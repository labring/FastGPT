import { describe, expect, it } from 'vitest';
import { UsageItemTypeEnum as Item } from '@fastgpt/global/support/wallet/usage/constants';
import {
  PlatformUsageOriginSchema,
  TeamUsageOriginSchema,
  UsageCategoryReadSchema
} from '@fastgpt/global/support/wallet/usage/origin';
import {
  UsageMeterWriteSchema,
  PlatformUsageMeterSchema,
  SubmitUsageSchema
} from '@fastgpt/global/support/wallet/usage/task';
import {
  usageTokens,
  sumUsageTokens,
  summarizeUsage,
  getUsedCacheTokens
} from '@fastgpt/global/support/wallet/usage/tools';
import {
  UsageCommonFiltersSchema,
  validUsageCategories
} from '@fastgpt/global/support/wallet/usage/filter';

const id = '68ad85a7463006c963799a06';
const run = {
  appId: id,
  usageCategory: 'appRun',
  usageScene: 'appUsage',
  sourceChannel: 'web',
  relatedObjectType: 'app',
  relatedObjectId: id,
  relatedObjectName: 'demo',
  source: 'fastgpt'
};
const chat = { itemType: Item.chat, modelId: 'model' };
describe('usage event contracts', () => {
  it('keeps the authenticated target when its display name is empty', () => {
    expect(TeamUsageOriginSchema.parse({ ...run, relatedObjectName: '' })).toEqual({
      ...run,
      relatedObjectName: undefined
    });
  });

  it('requires a matching channel and disallows ambiguous objects', () => {
    expect(TeamUsageOriginSchema.parse(run)).toEqual(run);
    expect(TeamUsageOriginSchema.safeParse({ ...run, skillId: id }).success).toBe(false);
    expect(TeamUsageOriginSchema.safeParse({ ...run, source: 'api' }).success).toBe(false);
    expect(TeamUsageOriginSchema.safeParse({ ...run, sourceChannel: 'fastgpt' }).success).toBe(
      false
    );
    expect(
      TeamUsageOriginSchema.safeParse({ ...run, source: 'pdfParse', sourceChannel: 'web' }).success
    ).toBe(true);
    expect(UsageCategoryReadSchema.parse('future')).toBeUndefined();
  });
  it('isolates platform titles from team writes and filters', () => {
    const title = {
      usageCategory: 'platform',
      usageScene: 'chatTitle',
      sourceChannel: 'internal',
      relatedObjectType: 'platform',
      totalPoints: 0,
      totalTokens: 0
    };
    expect(PlatformUsageOriginSchema.safeParse(title).success).toBe(true);
    expect(PlatformUsageOriginSchema.safeParse({ ...title, source: 'fastgpt' }).success).toBe(
      false
    );
    const row = { itemType: Item.chatTitle, modelId: 'title', amount: 0, totalTokens: 0 };
    expect(PlatformUsageMeterSchema.safeParse(row).success).toBe(true);
    expect(PlatformUsageMeterSchema.safeParse({ ...row, teamId: id }).success).toBe(false);
    expect(UsageMeterWriteSchema.safeParse(row).success).toBe(false);
    expect(UsageCommonFiltersSchema.safeParse({ usageCategory: 'platform' }).success).toBe(false);
    expect(validUsageCategories({ usageCategory: 'debug', usageScenes: ['appUsage'] })).toBe(false);
  });
  it('allows audio units with tokens and rejects unrelated meters', () => {
    expect(
      UsageMeterWriteSchema.safeParse({ ...chat, itemType: Item.stt, duration: 3, totalTokens: 0 })
        .success
    ).toBe(true);
    for (const row of [
      { ...chat, pages: 1 },
      { ...chat, cacheReadTokens: 5 },
      { ...chat, itemType: 999 },
      { itemType: Item.toolCall, relatedObjectType: 'tool', relatedObjectId: 't', inputTokens: 0 }
    ]) {
      expect(UsageMeterWriteSchema.safeParse(row).success).toBe(false);
    }
  });
  it('checks origin and meter together even when the source is a legacy value', () => {
    const event = { detailMode: 'create', teamId: id, eventId: id, occurredAt: new Date() };
    const usage = {
      ...run,
      appName: 'test',
      totalPoints: 0,
      list: [{ ...chat, moduleName: 'test', amount: 0 }]
    };
    expect(SubmitUsageSchema.safeParse({ ...event, usage }).success).toBe(true);
    expect(
      SubmitUsageSchema.safeParse({
        ...event,
        usage: { ...usage, usageCategory: 'tts', usageScene: undefined, tmbId: id }
      }).success
    ).toBe(false);
  });
  it('allows image parsing in application runs and app debug without admitting training-only charges', () => {
    const create = (usageCategory: string, usageScene: string, itemType: Item) =>
      SubmitUsageSchema.safeParse({
        detailMode: 'create',
        teamId: id,
        eventId: id,
        occurredAt: new Date(),
        usage: {
          ...run,
          usageCategory,
          usageScene,
          appName: 'test',
          totalPoints: 0,
          list: [{ ...chat, itemType, moduleName: 'parser', amount: 0, totalTokens: 3 }]
        }
      }).success;
    expect(create('appRun', 'appUsage', Item.training_imageParse)).toBe(true);
    expect(create('debug', 'app', Item.training_imageParse)).toBe(true);
    expect(create('debug', 'node', Item.training_imageParse)).toBe(false);
    expect(create('debug', 'app', Item.training_imageIndex)).toBe(false);
  });

  it.each([Item.training_audioParse, Item.training_videoParse])(
    'requires a model for both append and aggregate of published media item %i',
    (itemType) => {
      const event = { teamId: id, eventId: id, usageId: id, occurredAt: new Date() };
      const media = { itemType, amount: 0, moduleName: 'media', modelId: 'model' };
      for (const detailMode of ['append', 'aggregate']) {
        expect(
          SubmitUsageSchema.safeParse({
            ...event,
            detailMode,
            items: [{ ...media, modelId: undefined }]
          }).success
        ).toBe(false);
      }
      expect(
        SubmitUsageSchema.safeParse({ ...event, detailMode: 'append', items: [media] }).success
      ).toBe(true);
      const aggregate = (type: Item) =>
        SubmitUsageSchema.safeParse({
          ...event,
          detailMode: 'aggregate',
          items: [{ itemType: type, amount: 0, modelId: 'model' }]
        }).success;
      expect(aggregate(itemType)).toBe(true);
      expect(aggregate(Item.chat)).toBe(false);
      expect(aggregate(Item.agentCall)).toBe(false);
    }
  );

  it('rejects unclassified orders, untyped charges and mismatched totals before registration', () => {
    const event = { eventId: id, teamId: id, occurredAt: new Date() };
    const base = { moduleName: 'Chat', amount: 1 };
    const usage = { appName: 'App', tmbId: id, source: 'fastgpt', totalPoints: 1 };
    for (const input of [
      { detailMode: 'create', usage },
      {
        detailMode: 'create',
        usage: { ...usage, ...run, totalPoints: 0, list: [{ ...base, ...chat }] }
      },
      { detailMode: 'append', usageId: id, items: [base] },
      { detailMode: 'append', usageId: id, items: [{ ...base, ...chat, model: 'alias' }] }
    ])
      expect(SubmitUsageSchema.safeParse({ ...event, ...input }).success).toBe(false);
  });

  it('uses per-call totals and preserves explicit zero', () => {
    expect(sumUsageTokens([{}, { inputTokens: 0 }, { outputTokens: 0 }])).toBeUndefined();
    expect(sumUsageTokens([{}, { inputTokens: 0, itemType: Item.embedding }])).toBe(0);
    expect(
      sumUsageTokens([
        { inputTokens: 1, outputTokens: 2, totalTokens: 100 },
        { outputTokens: 2 },
        { totalTokens: 3 },
        { inputTokens: 5, outputTokens: 0, cacheReadTokens: 4, cacheCreationTokens: 1 }
      ])
    ).toBe(108);
    expect(getUsedCacheTokens(0)).toBe(0);
    expect(getUsedCacheTokens()).toBeUndefined();
  });

  it('never joins partial calls into a synthetic total across nested summaries', () => {
    const base = { ...chat, totalPoints: 0, moduleName: 'step' };
    const partial = summarizeUsage([
      { ...base, inputTokens: 4 },
      { ...base, outputTokens: 7 }
    ]);
    expect(partial).toEqual({ modelId: 'model', inputTokens: 4, outputTokens: 7 });
    const child = { ...base, ...partial, itemType: Item.appCall };
    expect(usageTokens(child)).toBeUndefined();
    expect(summarizeUsage([child, { ...base, modelId: 'B', totalTokens: 5 }, base])).toEqual({
      modelId: '__multiple__',
      inputTokens: 4,
      outputTokens: 7,
      totalTokens: 5
    });
  });

  it('checks object identity, model scope and speech quantities', () => {
    expect(
      TeamUsageOriginSchema.safeParse({ ...run, relatedObjectId: '68ad85a7463006c963799a07' })
        .success
    ).toBe(false);
    expect(UsageMeterWriteSchema.safeParse({ ...chat, itemType: Item.tts }).success).toBe(true);
    expect(
      UsageMeterWriteSchema.safeParse({
        ...chat,
        itemType: Item.chat,
        modelId: '__multiple__'
      }).success
    ).toBe(false);
    expect(
      UsageMeterWriteSchema.safeParse({ itemType: Item.evaluation_generateAnswer, amount: 2 })
        .success
    ).toBe(true);
    expect(
      UsageMeterWriteSchema.safeParse({ ...chat, inputTokens: 8, totalTokens: 12 }).success
    ).toBe(true);
    const upperId = id.toUpperCase();
    expect(
      TeamUsageOriginSchema.parse({
        usageCategory: 'debug',
        usageScene: 'tool',
        sourceChannel: 'web',
        source: 'fastgpt',
        relatedObjectType: 'tool',
        relatedObjectId: upperId,
        appId: upperId
      })
    ).toMatchObject({ appId: id, relatedObjectId: id });
    expect(
      UsageMeterWriteSchema.parse({
        ...chat,
        itemType: Item.appCall,
        relatedObjectType: 'app',
        relatedObjectId: upperId
      })
    ).toMatchObject({ relatedObjectId: id });
  });
});
