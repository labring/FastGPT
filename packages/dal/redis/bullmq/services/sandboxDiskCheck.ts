import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { bullMQ, type BullMQBinding } from '../binding';
import { QueueNames } from '../names';
import { defaultWorkerOptions, fastRetryJobOptions } from '../options';
import type { Job, Processor, Queue, Worker, WorkerOptions } from '../types';

export type SandboxDiskCheckJobData = {
  sandboxId: string;
  claimName: string;
  sourceType?: ChatSourceTypeEnum;
};

export const SANDBOX_DISK_CHECK_JOB_NAME = 'sandbox_disk_check';
/** 写操作或 keepalive 后延迟 10s 执行检查，结合 simple-mode 去重键自动合并 10s 内高频写入。 */
export const SANDBOX_DISK_CHECK_DELAY_MS = 10_000;
export const SANDBOX_DISK_CHECK_DEFAULT_CONCURRENCY = 4;
/** K8s 后台在线扩容可能等待 kubelet `resize2fs`（最长约 65s），锁时长设为 120s（60s 自动续租）。 */
export const SANDBOX_DISK_CHECK_LOCK_DURATION_MS = 120_000;

const sandboxDiskCheckQueueOptions = {
  defaultJobOptions: fastRetryJobOptions
};

const normalizeRequiredField = (value: string, fieldName: 'sandboxId' | 'claimName'): string => {
  const normalized = value.trim();
  if (!normalized) {
    throw new Error(`Invalid sandbox disk check job data: ${fieldName} is required`);
  }
  return normalized;
};

/** Agent Sandbox 统一异步磁盘检查与扩容队列服务（Docker 刷新 Redis 红区，K8s 触发动态 PVC 在线扩容）。 */
export class SandboxDiskCheckMQService {
  constructor(private readonly binding: BullMQBinding = bullMQ) {}

  /** 获取沙盒磁盘检查队列；队列连接在首次调用时懒加载并复用。 */
  getQueue(): Queue<SandboxDiskCheckJobData> {
    return this.binding.getQueue<SandboxDiskCheckJobData>(
      QueueNames.sandboxDiskCheck,
      sandboxDiskCheckQueueOptions
    );
  }

  /**
   * 创建沙盒磁盘检查 Worker；具体运行时分支由 service 层注入。
   * 默认并发 4、`lockDuration` 120s（覆盖 K8s 后台 `resize2fs` 等待窗口）。
   */
  getWorker(
    processor: Processor<SandboxDiskCheckJobData>,
    opts?: Omit<WorkerOptions, 'connection'>
  ): Worker<SandboxDiskCheckJobData> {
    return this.binding.getWorker<SandboxDiskCheckJobData>(QueueNames.sandboxDiskCheck, processor, {
      ...defaultWorkerOptions,
      ...opts,
      concurrency: opts?.concurrency ?? SANDBOX_DISK_CHECK_DEFAULT_CONCURRENCY,
      lockDuration: opts?.lockDuration ?? SANDBOX_DISK_CHECK_LOCK_DURATION_MS
    });
  }

  /**
   * 按 `claimName` 投递 10s 延迟去重磁盘检查任务（BullMQ simple-mode `deduplication`，不占用固定 `jobId`）：
   * delayed / waiting / active 期间同 `claimName` 重复投递原子合并，到期一次性查最终盘量并由 `moveToFinished` 释放去重键。
   */
  addJob(data: SandboxDiskCheckJobData): Promise<Job<SandboxDiskCheckJobData>> {
    const sandboxId = normalizeRequiredField(data.sandboxId, 'sandboxId');
    const claimName = normalizeRequiredField(data.claimName, 'claimName');
    const payload: SandboxDiskCheckJobData = {
      sandboxId,
      claimName,
      ...(data.sourceType !== undefined ? { sourceType: data.sourceType } : {})
    };

    return this.getQueue().add(SANDBOX_DISK_CHECK_JOB_NAME, payload, {
      delay: SANDBOX_DISK_CHECK_DELAY_MS,
      deduplication: { id: claimName }
    });
  }
}

export const sandboxDiskCheckMQService = new SandboxDiskCheckMQService();
