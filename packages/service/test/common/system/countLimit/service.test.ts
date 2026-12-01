import { describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { countLimitService } from '@fastgpt/service/common/system/countLimit/service';
import { CountLimitTypeEnum } from '@fastgpt/service/common/system/countLimit/type';

describe('countLimitService live MongoDB integration', () => {
  it('enforces maxCount, participates in runInTransaction commit/rollback, and resets after cleanTeamLimits', async () => {
    const teamId = createEntityId();
    const limitType = CountLimitTypeEnum.enum['notice:30PercentPoints'];

    expect(
      await countLimitService.tryIncrement({ type: limitType, key: teamId, update: 1 })
    ).toEqual({
      maxCount: 3,
      nowCount: 1,
      remain: 2
    });

    // 事务异常回滚不得污染已提交计数
    await expect(
      runInTransaction(async (tx) => {
        expect(
          await countLimitService.tryIncrement({ type: limitType, key: teamId, update: 1, tx })
        ).toEqual({
          maxCount: 3,
          nowCount: 2,
          remain: 1
        });
        throw new Error('rollback countLimit');
      })
    ).rejects.toThrow('rollback countLimit');

    expect(
      await countLimitService.tryIncrement({ type: limitType, key: teamId, update: 1 })
    ).toEqual({
      maxCount: 3,
      nowCount: 2,
      remain: 1
    });

    await runInTransaction(async (tx) => {
      expect(
        await countLimitService.tryIncrement({ type: limitType, key: teamId, update: 1, tx })
      ).toEqual({
        maxCount: 3,
        nowCount: 3,
        remain: 0
      });
    });

    expect(
      await countLimitService.tryIncrement({ type: limitType, key: teamId, update: 1 })
    ).toBeNull();

    expect(await countLimitService.cleanTeamLimits({ teamId })).toBe(1);
    expect(
      await countLimitService.tryIncrement({ type: limitType, key: teamId, update: 1 })
    ).toEqual({
      maxCount: 3,
      nowCount: 1,
      remain: 2
    });
  });
});
