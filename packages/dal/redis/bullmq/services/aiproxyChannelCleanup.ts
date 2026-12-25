import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { bullMQ, type BullMQBinding } from '../binding';
import { addOrRequeueFailedJob } from '../job-recovery';
import { QueueNames } from '../names';
import { defaultJobOptions, defaultWorkerOptions } from '../options';
import type { Processor, Queue, Worker } from '../types';

export type AiproxyChannelCleanupScope = { scope: 'system' } | { scope: 'team'; teamId: string };

export type AiproxyChannelCleanupJobData = {
  scope: AiproxyChannelCleanupScope;
  groupId: string;
};

const aiproxyChannelCleanupQueueOptions = {
  defaultJobOptions
};

const normalizeCleanupScope = (scope: AiproxyChannelCleanupScope): AiproxyChannelCleanupScope =>
  scope.scope === 'system'
    ? { scope: 'system' }
    : { scope: 'team', teamId: normalizeEntityId(String(scope.teamId)) };

const getCleanupJobId = (groupId: string) => `aiproxy-cleanup-${encodeURIComponent(groupId)}`;

/** AI Proxy 分组渠道异步清理队列的业务合同与生命周期入口。 */
export class AiproxyChannelCleanupMQService {
  constructor(private readonly binding: BullMQBinding = bullMQ) {}

  /** 获取 AI Proxy 渠道清理队列；队列对象由 binding 按名称懒加载并复用。 */
  getQueue(): Queue<AiproxyChannelCleanupJobData> {
    return this.binding.getQueue<AiproxyChannelCleanupJobData>(
      QueueNames.aiproxyChannelCleanup,
      aiproxyChannelCleanupQueueOptions
    );
  }

  /** 创建 AI Proxy 渠道清理 Worker，使用统一失败保留策略与 4 并发上限。 */
  getWorker(
    processor: Processor<AiproxyChannelCleanupJobData>
  ): Worker<AiproxyChannelCleanupJobData> {
    return this.binding.getWorker<AiproxyChannelCleanupJobData>(
      QueueNames.aiproxyChannelCleanup,
      processor,
      {
        concurrency: 4,
        ...defaultWorkerOptions
      }
    );
  }

  /** 按 groupId 去重投递清理任务，若同 ID 历史任务已失败则自动复投。 */
  addJob(data: AiproxyChannelCleanupJobData) {
    const groupId = data.groupId.trim();
    const normalizedData: AiproxyChannelCleanupJobData = {
      scope: normalizeCleanupScope(data.scope),
      groupId
    };
    return addOrRequeueFailedJob({
      queue: this.getQueue(),
      name: 'cleanup_aiproxy_channel_group',
      data: normalizedData,
      opts: {
        jobId: getCleanupJobId(groupId)
      }
    });
  }
}

export const aiproxyChannelCleanupMQService = new AiproxyChannelCleanupMQService();
