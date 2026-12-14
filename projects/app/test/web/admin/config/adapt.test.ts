import { describe, expect, it } from 'vitest';
import { formatSubPlansStore2FormSchema } from '@/web/admin/config/adapt';

describe('formatSubPlansStore2FormSchema', () => {
  it('fills default empty fields when subPlans is undefined and maps populated plans', () => {
    expect(formatSubPlansStore2FormSchema(undefined)).toEqual({
      planDescriptionUrl: '',
      appRegistrationUrl: '',
      communitySupportTip: '',
      activityExpirationTime: undefined,
      standard: undefined,
      extraDatasetSizePrice: 0,
      extraPointsPackages: []
    });

    const activityExpirationTime = new Date('2026-12-01T00:00:00Z');
    const standard = {
      basic: {
        name: '基础版',
        price: 99,
        totalPoints: 4000,
        maxTeamMember: 5,
        maxAppAmount: 50,
        maxDatasetAmount: 30,
        maxDatasetSize: 6000,
        chatHistoryStoreDuration: 180
      }
    };
    expect(
      formatSubPlansStore2FormSchema({
        planDescriptionUrl: 'https://example.com/plan',
        appRegistrationUrl: 'https://example.com/register',
        communitySupportTip: '支持说明',
        activityExpirationTime,
        standard,
        extraDatasetSize: { price: 12 },
        extraPoints: { packages: [{ points: 1000, month: 1, price: 15 }] }
      })
    ).toEqual({
      planDescriptionUrl: 'https://example.com/plan',
      appRegistrationUrl: 'https://example.com/register',
      communitySupportTip: '支持说明',
      activityExpirationTime,
      standard,
      extraDatasetSizePrice: 12,
      extraPointsPackages: [{ points: 1000, month: 1, price: 15 }]
    });
  });
});
