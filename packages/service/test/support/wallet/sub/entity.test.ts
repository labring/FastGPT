import { afterEach, describe, expect, it, vi } from 'vitest';
import { StandardSubLevelEnum, SubTypeEnum } from '@fastgpt/global/support/wallet/sub/constants';
import {
  findActiveTeamStandardPlans,
  hasPaidTeamSubscription
} from '@fastgpt/service/support/wallet/sub/entity';
import { MongoTeamSub } from '@fastgpt/service/support/wallet/sub/schema';

afterEach(() => vi.restoreAllMocks());

describe('findActiveTeamStandardPlans', () => {
  it('reads only the owning team active standard subscriptions from the primary', async () => {
    const teamId = '507f1f77bcf86cd799439011';
    const [active] = await MongoTeamSub.create([
      {
        teamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.basic,
        expiredTime: new Date('2099-01-01')
      },
      {
        teamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.advanced,
        expiredTime: new Date('2000-01-01')
      },
      {
        teamId: '507f1f77bcf86cd799439012',
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.basic,
        expiredTime: new Date('2099-01-01')
      },
      {
        teamId,
        type: SubTypeEnum.extraPoints,
        expiredTime: new Date('2099-01-01')
      }
    ]);
    const find = vi.spyOn(MongoTeamSub, 'find');

    const result = await findActiveTeamStandardPlans(teamId);

    expect(result.map((plan) => String(plan._id))).toEqual([String(active._id)]);
    expect(find).toHaveBeenCalledWith(
      { teamId, type: SubTypeEnum.standard, expiredTime: { $gt: expect.any(Date) } },
      undefined,
      { readPreference: 'primary' }
    );
  });

  it('returns an empty array when the team has no active standard subscription', async () => {
    expect(await findActiveTeamStandardPlans('507f1f77bcf86cd799439011')).toEqual([]);
  });
});

describe('hasPaidTeamSubscription', () => {
  it('returns false when a team has no subscription records or only a free standard plan', async () => {
    const emptyTeamId = '507f1f77bcf86cd799439021';
    const freeTeamId = '507f1f77bcf86cd799439022';
    await MongoTeamSub.create({
      teamId: freeTeamId,
      type: SubTypeEnum.standard,
      currentSubLevel: StandardSubLevelEnum.free,
      expiredTime: new Date('2099-01-01')
    });
    const findOne = vi.spyOn(MongoTeamSub, 'findOne');

    expect(await hasPaidTeamSubscription(emptyTeamId)).toBe(false);
    expect(await hasPaidTeamSubscription(freeTeamId)).toBe(false);
    expect(findOne).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: emptyTeamId }),
      { _id: 1 },
      { readPreference: 'primary' }
    );
  });

  it('returns true for any non-free standard plan or extra resource pack regardless of expiry', async () => {
    const paidTeamId = '507f1f77bcf86cd799439023';
    const extraTeamId = '507f1f77bcf86cd799439024';
    await MongoTeamSub.create([
      {
        teamId: paidTeamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.basic,
        expiredTime: new Date('2000-01-01')
      },
      {
        teamId: extraTeamId,
        type: SubTypeEnum.standard,
        currentSubLevel: StandardSubLevelEnum.free,
        expiredTime: new Date('2099-01-01')
      },
      {
        teamId: extraTeamId,
        type: SubTypeEnum.extraPoints,
        expiredTime: new Date('2000-01-01')
      }
    ]);

    expect(await hasPaidTeamSubscription(paidTeamId)).toBe(true);
    expect(await hasPaidTeamSubscription(extraTeamId)).toBe(true);
  });
});
