import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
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

  it('forwards optional tx, preserves Pro rejection string on limit reached, and returns deleted count', async () => {
    const explicitTx = createTestDbSession();
    const teamId = createEntityId();
    const limitType = CountLimitTypeEnum.enum['notice:30PercentPoints'];

    const incrementSpy = vi
      .spyOn(countLimitService, 'tryIncrement')
      .mockResolvedValueOnce({ maxCount: 3, nowCount: 1, remain: 2 })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ maxCount: 3, nowCount: 2, remain: 1 });
    const cleanSpy = vi
      .spyOn(countLimitService, 'cleanTeamLimits')
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(1);

    await expect(
      updateCountLimit({
        type: limitType,
        key: teamId,
        update: 1,
        tx: explicitTx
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
      updateCountLimit({
        type: limitType,
        key: teamId,
        update: 1
      })
    ).resolves.toEqual({
      maxCount: 3,
      nowCount: 2,
      remain: 1
    });
    expect(incrementSpy).toHaveBeenNthCalledWith(3, {
      type: limitType,
      key: teamId,
      update: 1,
      tx: undefined
    });

    await expect(
      cleanCountLimit({
        teamId,
        tx: explicitTx
      })
    ).resolves.toBe(2);
    expect(cleanSpy).toHaveBeenNthCalledWith(1, {
      teamId,
      tx: explicitTx
    });

    await expect(cleanCountLimit({ teamId })).resolves.toBe(1);
    expect(cleanSpy).toHaveBeenNthCalledWith(2, {
      teamId,
      tx: undefined
    });
  });

  it('executes updateCountLimit and cleanCountLimit end-to-end against MongoDB including runInTransaction', async () => {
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
    await runInTransaction(async (tx) => {
      expect(await updateCountLimit({ type: limitType, key: teamId, update: 1, tx })).toEqual({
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
