import { injectRepo } from '@fastgpt/dal/db/container';
import { UsageTaskRepoToken } from '@fastgpt/dal/db/repos/usageTask/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import { usageSettlementMQService } from '@fastgpt/dal/redis/bullmq/services/usageSettlement';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import type { CreateUsageProps } from '@fastgpt/global/support/wallet/usage/api';
import {
  SubmitUsageSchema,
  type SubmitUsageInput
} from '@fastgpt/global/support/wallet/usage/task';
import { getLogger, LogCategories } from '../../../common/logger';
import { retryFn } from '@fastgpt/global/common/system/utils';
import { isProVersion } from '../../../common/system/constants';

const logger = getLogger(LogCategories.MODULE.WALLET.USAGE);

/** 在可重试的业务事务外创建，事务重试复用同一事件。 */
export const newUsageEvent = () => ({ eventId: createEntityId(), occurredAt: new Date() });

export const enqueueUsageSettlement = async (teamId: string) => {
  try {
    await usageSettlementMQService.enqueue(teamId);
  } catch (error) {
    logger.error('Usage wakeup failed, pending task retained', { teamId, error });
  }
};

/** Mongo 是消费凭据。只有提交后才能唤醒 Worker，登记错误必须返回调用方。 */
export const submitUsage = async (input: SubmitUsageInput, { tx }: { tx?: DbSession } = {}) => {
  if (!isProVersion()) return;
  const event = SubmitUsageSchema.parse(input);
  const register = () => injectRepo(UsageTaskRepoToken).register(event, tx);
  const pending = await (tx ? register() : retryFn(register));
  if (!pending) return;
  const enqueue = () => enqueueUsageSettlement(event.teamId);
  if (tx) tx.afterCommit(enqueue);
  else await enqueue();
};

export const submitNewUsage = ({ teamId, source, ...usage }: CreateUsageProps) =>
  submitUsage({ ...newUsageEvent(), teamId, detailMode: 'create', usage: { ...usage, source } });
