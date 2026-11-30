import type { DbSession } from '@fastgpt/dal/db/types';
import { countLimitService, type CountLimitIncrementResult } from './service';
import type { CountLimitTypeEnum } from './type';

/**
 * Update the count limit for a specific type and key.
 * 兼容存量调用方超限 reject 字符串契约；新代码请直接使用 `countLimitService`。
 */
export const updateCountLimit = async ({
  type,
  key,
  update,
  tx
}: {
  type: CountLimitTypeEnum;
  key: string;
  update: number;
  tx?: DbSession;
}): Promise<CountLimitIncrementResult> => {
  const result = await countLimitService.tryIncrement({
    type,
    key,
    update,
    tx
  });
  if (result === null) {
    return Promise.reject(`Max Count Reached, type: ${type}, key: ${key}`);
  }
  return result;
};

/** Clean the count limit records for the specified teamId. */
export const cleanCountLimit = async ({
  teamId,
  tx
}: {
  teamId: string;
  tx?: DbSession;
}): Promise<number> =>
  countLimitService.cleanTeamLimits({
    teamId,
    tx
  });
