import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { unwrapMongoSession } from '@fastgpt/dal/db/mongo/base';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import type { ClientSession } from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import {
  cleanCountLimit,
  updateCountLimit
} from '@fastgpt/service/common/system/countLimit/controller';
import { countLimitService } from '@fastgpt/service/common/system/countLimit/service';
import { CountLimitTypeEnum } from '@fastgpt/service/common/system/countLimit/type';

const createTestDbSession = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

describe('countLimit controller compatibility wrappers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forwards explicit tx, preserves Pro rejection string on limit reached, and returns deleted count', async () => {
    const explicitTx = createTestDbSession();
    const fallbackSession = {} as unknown as ClientSession;
    const teamId = createEntityId();
    const limitType = CountLimitTypeEnum.enum['notice:30PercentPoints'];

    const incrementSpy = vi
      .spyOn(countLimitService, 'tryIncrement')
      .mockResolvedValueOnce({ maxCount: 3, nowCount: 1, remain: 2 })
      .mockResolvedValueOnce(null);
    const cleanSpy = vi.spyOn(countLimitService, 'cleanTeamLimits').mockResolvedValueOnce(2);

    await expect(
      updateCountLimit({
        type: limitType,
        key: teamId,
        update: 1,
        tx: explicitTx,
        session: fallbackSession
      })
    ).resolves.toEqual({
      maxCount: 3,
      nowCount: 1,
      remain: 2
    });
    expect(incrementSpy).toHaveBeenNthCalledWith(1, {
      type: limitType,
      key: teamId,
      update: 1,
      tx: explicitTx
    });

    await expect(
      updateCountLimit({
        type: limitType,
        key: teamId,
        update: 1,
        tx: explicitTx
      })
    ).rejects.toBe(`Max Count Reached, type: ${limitType}, key: ${teamId}`);
    expect(incrementSpy).toHaveBeenNthCalledWith(2, {
      type: limitType,
      key: teamId,
      update: 1,
      tx: explicitTx
    });

    await expect(
      cleanCountLimit({
        teamId,
        tx: explicitTx,
        session: fallbackSession
      })
    ).resolves.toBe(2);
    expect(cleanSpy).toHaveBeenCalledWith({
      teamId,
      tx: explicitTx
    });
  });

  it('bridges legacy ClientSession into a main Mongo DbSession when tx is omitted', async () => {
    const fakeSession = {} as unknown as ClientSession;
    const teamId = createEntityId();
    const limitType = CountLimitTypeEnum.enum['notice:10PercentPoints'];

    const incrementSpy = vi
      .spyOn(countLimitService, 'tryIncrement')
      .mockResolvedValue({ maxCount: 5, nowCount: 1, remain: 4 });
    const cleanSpy = vi.spyOn(countLimitService, 'cleanTeamLimits').mockResolvedValue(1);

    await updateCountLimit({
      type: limitType,
      key: teamId,
      update: 1,
      session: fakeSession
    });
    const incrementTx = incrementSpy.mock.calls[0]?.[0]?.tx;
    expect(incrementTx?.dialect).toBe('mongo');
    expect(incrementTx?.datasource).toBe('main');
    expect(unwrapMongoSession(incrementTx, 'main')).toBe(fakeSession);

    await cleanCountLimit({
      teamId,
      session: fakeSession
    });
    const cleanTx = cleanSpy.mock.calls[0]?.[0]?.tx;
    expect(cleanTx?.dialect).toBe('mongo');
    expect(cleanTx?.datasource).toBe('main');
    expect(unwrapMongoSession(cleanTx, 'main')).toBe(fakeSession);

    await updateCountLimit({
      type: limitType,
      key: teamId,
      update: 1
    });
    expect(incrementSpy.mock.calls[1]?.[0]?.tx).toBeUndefined();

    await cleanCountLimit({ teamId });
    expect(cleanSpy.mock.calls[1]?.[0]?.tx).toBeUndefined();
  });

  it('executes updateCountLimit and cleanCountLimit end-to-end against MongoDB including session transactions', async () => {
    const teamId = createEntityId();
    const limitType = CountLimitTypeEnum.enum['notice:30PercentPoints'];

    expect(await updateCountLimit({ type: limitType, key: teamId, update: 1 })).toEqual({
      maxCount: 3,
      nowCount: 1,
      remain: 2
    });
    expect(await updateCountLimit({ type: limitType, key: teamId, update: 1 })).toEqual({
      maxCount: 3,
      nowCount: 2,
      remain: 1
    });
    await mongoSessionRun(async (session) => {
      expect(await updateCountLimit({ type: limitType, key: teamId, update: 1, session })).toEqual({
        maxCount: 3,
        nowCount: 3,
        remain: 0
      });
    });

    await expect(updateCountLimit({ type: limitType, key: teamId, update: 1 })).rejects.toBe(
      `Max Count Reached, type: ${limitType}, key: ${teamId}`
    );

    expect(await cleanCountLimit({ teamId })).toBe(1);
    expect(await updateCountLimit({ type: limitType, key: teamId, update: 1 })).toEqual({
      maxCount: 3,
      nowCount: 1,
      remain: 2
    });
  });
});
