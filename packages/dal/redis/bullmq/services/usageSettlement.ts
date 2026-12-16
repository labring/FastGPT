import { EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { bullMQ } from '../binding';
import { QueueNames } from '../names';
import { fastRetryJobOptions } from '../options';
import type { Processor, Queue } from '../types';

type SettlementJob = { teamId: string };
const delay = 3000;
const getQueue = (): Queue<SettlementJob> =>
  bullMQ.getQueue<SettlementJob>(QueueNames.usageSettlement, {
    defaultJobOptions: fastRetryJobOptions
  });

// 仅合并等待窗口内的唤醒。执行中的 Job 不能挡住下一笔登记。
const enqueue = async (id: string): Promise<void> => {
  const teamId = EntityIdStringSchema.parse(id);
  await getQueue().add(
    QueueNames.usageSettlement,
    { teamId },
    { delay, deduplication: { id: teamId, ttl: delay } }
  );
};
const getWorker = (processor: Processor<SettlementJob>) =>
  bullMQ.getWorker(QueueNames.usageSettlement, processor, { concurrency: 5 });

export const usageSettlementMQService = { getQueue, enqueue, getWorker };
