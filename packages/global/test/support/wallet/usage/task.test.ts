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
import { sumUsageTokens } from '@fastgpt/global/support/wallet/usage/tools';
import {
  UsageCommonFiltersSchema,
  validUsageCategories
} from '@fastgpt/global/support/wallet/usage/filter';

const id = '68ad85a7463006c963799a06';
const run = { appId: id, usageCategory: 'appRun', usageSubcategory: 'online', source: 'fastgpt' };
const chat = { itemType: Item.chat, modelId: 'model' };
describe('usage event contracts', () => {
  it('requires a matching channel and disallows ambiguous objects', () => {
    expect(TeamUsageOriginSchema.parse(run)).toEqual(run);
    expect(TeamUsageOriginSchema.safeParse({ ...run, skillId: id }).success).toBe(false);
    expect(TeamUsageOriginSchema.safeParse({ ...run, source: 'api' }).success).toBe(false);
    expect(TeamUsageOriginSchema.safeParse({ ...run, sourceChannel: 'fastgpt' }).success).toBe(
      false
    );
    expect(
      TeamUsageOriginSchema.safeParse({ ...run, source: 'pdfParse', sourceChannel: 'fastgpt' })
        .success
    ).toBe(true);
    expect(UsageCategoryReadSchema.parse('future')).toBeUndefined();
  });
  it('isolates platform titles from team writes and filters', () => {
    const title = {
      usageCategory: 'platform',
      usageSubcategory: 'chatTitle',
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
    expect(validUsageCategories({ usageCategory: 'debug', usageSubcategories: ['online'] })).toBe(
      false
    );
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
      { itemType: Item.toolFee, toolId: 't', inputTokens: 0 }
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
        usage: { ...usage, usageCategory: 'tts', usageSubcategory: undefined, tmbId: id }
      }).success
    ).toBe(false);
  });
  it('counts known directions once, including zero but excluding missing amounts', () => {
    expect(sumUsageTokens([{}])).toBeUndefined();
    expect(sumUsageTokens([{}, { inputTokens: 0 }])).toBe(0);
    expect(
      sumUsageTokens([
        { inputTokens: 1, totalTokens: 100 },
        { outputTokens: 2 },
        { totalTokens: 3 }
      ])
    ).toBe(6);
  });
});
