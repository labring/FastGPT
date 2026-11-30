import type { DbSession } from '@fastgpt/dal/db/types';
import type { ClientSession } from '../../mongo';
import { bridgeClientSessionToDbSession } from '../../mongo/sessionRun';
import { countLimitService, type CountLimitIncrementResult } from './service';
import type { CountLimitTypeEnum } from './type';

/**
 * Update the count limit for a specific type and key.
 * 兼容存量 `session` 调用方与超限 reject 字符串契约；新代码请直接使用 `countLimitService`。
 */
export const updateCountLimit = async ({
  type,
  key,
  update,
  tx,
  session
}: {
  type: CountLimitTypeEnum;
  key: string;
  update: number;
  tx?: DbSession;
  session?: ClientSession;
}): Promise<CountLimitIncrementResult> => {
  const result = await countLimitService.tryIncrement({
    type,
    key,
    update,
    tx: tx ?? bridgeClientSessionToDbSession(session, 'main')
  });
  if (result === null) {
    return Promise.reject(`Max Count Reached, type: ${type}, key: ${key}`);
  }
  return result;
};

/** Clean the count limit records for the specified teamId. */
export const cleanCountLimit = async ({
  teamId,
  tx,
  session
}: {
  teamId: string;
  tx?: DbSession;
  session?: ClientSession;
}): Promise<number> =>
  countLimitService.cleanTeamLimits({
    teamId,
    tx: tx ?? bridgeClientSessionToDbSession(session, 'main')
  });
