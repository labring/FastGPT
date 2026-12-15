import { DelayedError } from 'bullmq';
import type { ModelIssueStatus } from '@fastgpt/global/core/ai/model/issue';
import { LeaseCache, RedisLeaseUnavailableError, type RedisLeaseContext } from '../../caches';
import { bullMQ, type BullMQBinding } from '../binding';
import { QueueNames } from '../names';
import { defaultJobOptions, defaultWorkerOptions } from '../options';
import type { Job, Queue, Worker } from '../types';

const MODEL_ISSUE_SCAN_DELAY_MS = 60 * 60 * 1000;
const ENQUEUE_LEASE_TTL_MS = 15_000;
const RUN_LEASE_TTL_MS = 120_000;
const RUN_RETRY_DELAY_MS = 60_000;

type ModelIssueScanScope = { scope: 'system' } | { scope: 'team'; teamId: string };
type ModelStatus = 'active' | ModelIssueStatus;

type PendingModelChange = {
  initialStatus: Exclude<ModelStatus, 'invalid'>;
  modelScope: 'system' | 'team';
  wasActive?: boolean;
  window?: { firstRevision: number; lastRevision: number; nextStatus: ModelStatus };
};

export type ModelStatusChange = Pick<PendingModelChange, 'initialStatus' | 'modelScope'> & {
  modelId: string;
  revision: number;
  nextStatus: ModelStatus;
};

type ModelChanges = Record<string, PendingModelChange>;

export type ModelIssueScanData = ModelIssueScanScope & { changes: ModelChanges };

type ScanWindow = { dueAt: number; changes: ModelChanges };
type DeltaWindow = ScanWindow & { reconciliations?: ModelChanges };

export type ModelIssueScanJobData = ModelIssueScanScope & { deliveredRevision?: number } & (
    | { delta: DeltaWindow; reconciliation?: ScanWindow }
    | { delta?: undefined; reconciliation: ScanWindow }
  );

type ModelIssueScanProcessor = (
  data: ModelIssueScanData,
  assertActive: RedisLeaseContext['assertValid']
) => Promise<void>;

const getDedupId = (scope: ModelIssueScanScope) =>
  scope.scope === 'system' ? 'system' : `team:${scope.teamId}`;

const getScanDelay = () => {
  const configuredDelay = process.env.MODEL_ISSUE_SCAN_DELAY_MS;
  if (configuredDelay === undefined) return MODEL_ISSUE_SCAN_DELAY_MS;

  const delay = Number(configuredDelay);
  if (!Number.isSafeInteger(delay) || delay <= 0) {
    throw new Error('MODEL_ISSUE_SCAN_DELAY_MS must be a positive integer');
  }
  return delay;
};

/** 目录修订号给出提交顺序。抵消净变更后仍需核对窗口内资源同步写入的标记。 */
const mergeChanges = (current: DeltaWindow, events: readonly ModelStatusChange[]): DeltaWindow => {
  const changes = new Map(Object.entries(current.changes));
  const reconciliations = new Map(Object.entries(current.reconciliations ?? {}));
  for (const { initialStatus, modelScope, modelId, nextStatus, revision } of events) {
    if (initialStatus === nextStatus) continue;
    const previous = changes.get(modelId) ?? reconciliations.get(modelId);
    const firstRevision = previous?.window?.firstRevision ?? revision;
    const start = previous && firstRevision <= revision ? previous.initialStatus : initialStatus;
    const last = previous?.window;
    const end =
      last && last.lastRevision > revision ? last : { lastRevision: revision, nextStatus };
    const merged = {
      initialStatus: start,
      modelScope,
      wasActive:
        previous?.wasActive ||
        previous?.initialStatus === 'active' ||
        initialStatus === 'active' ||
        nextStatus === 'active',
      window: {
        firstRevision: Math.min(firstRevision, revision),
        lastRevision: end.lastRevision,
        nextStatus: end.nextStatus
      }
    };
    if (start === end.nextStatus) {
      changes.delete(modelId);
      reconciliations.set(modelId, merged);
    } else {
      reconciliations.delete(modelId);
      changes.set(modelId, merged);
    }
  }
  return {
    ...current,
    changes: Object.fromEntries(changes),
    reconciliations: reconciliations.size ? Object.fromEntries(reconciliations) : undefined
  };
};

/** 合并到期工作，保留任一窗口经过启用状态时按引用补标记的依据。 */
const mergeScanChanges = (earlier: ModelChanges | undefined, later: ModelChanges): ModelChanges => {
  const work = new Map(Object.entries(earlier ?? {}));
  for (const [modelId, change] of Object.entries(later)) {
    if (!work.get(modelId)?.wasActive) work.set(modelId, change);
  }
  return Object.fromEntries(work);
};

/** 在 BullMQ job.data 中按作用域合并变更，并串行执行同作用域的扫描。 */
export class ModelIssueScanMQService {
  constructor(
    private readonly binding: BullMQBinding = bullMQ,
    private readonly leaseCache: LeaseCache = new LeaseCache()
  ) {}

  getQueue(): Queue<Job<ModelIssueScanJobData>> {
    return this.binding.getQueue<Job<ModelIssueScanJobData>>(QueueNames.modelIssueScan, {
      defaultJobOptions
    });
  }

  /** 租约内读取已提交的批次并确认投递，按目录修订号跳过此前已写入 Job 的批次。 */
  async deliverPending(
    scope: ModelIssueScanScope,
    outbox: {
      load: () => Promise<readonly { revision: number; changes: readonly ModelStatusChange[] }[]>;
      acknowledge: (revision: number) => Promise<void>;
    }
  ) {
    const dedupId = getDedupId(scope);
    await this.withEnqueueLease(dedupId, async (lease) => {
      const batches = await outbox.load();
      const latest = batches.at(-1);
      if (!latest) return;

      const queue = this.getQueue();
      const pending = await this.getPending(queue, dedupId);
      const deliveredRevision = pending?.data.deliveredRevision ?? 0;
      const now = Date.now();
      let data = pending?.data;
      for (const { revision, changes } of batches) {
        if (revision <= deliveredRevision) continue;
        data = this.mergeWindow({ scope, current: data, changes, now });
      }
      if (data && latest.revision > deliveredRevision) {
        await this.savePending({
          queue,
          dedupId,
          pending,
          data: { ...data, deliveredRevision: latest.revision },
          now,
          lease
        });
      }
      lease.assertValid();
      await outbox.acknowledge(latest.revision);
    });
  }

  private mergeWindow({
    scope,
    current,
    changes,
    now
  }: {
    scope: ModelIssueScanScope;
    current?: ModelIssueScanJobData;
    changes: readonly ModelStatusChange[];
    now: number;
  }): ModelIssueScanJobData | undefined {
    const delta = mergeChanges(
      current?.delta ?? { dueAt: now + getScanDelay(), changes: {} },
      changes
    );
    const reconciliation = current?.reconciliation;
    const deliveredRevision = current?.deliveredRevision;
    const base = deliveredRevision === undefined ? scope : { ...scope, deliveredRevision };

    // 净差量归零后保留原截止时间；后续差量在同一 Job 中开启自己的窗口。
    if (Object.keys(delta.changes).length > 0) return { ...base, delta, reconciliation };
    if (!delta.reconciliations) return current;
    return {
      ...base,
      reconciliation: {
        dueAt: reconciliation?.dueAt ?? delta.dueAt,
        changes: mergeScanChanges(reconciliation?.changes, delta.reconciliations)
      }
    };
  }

  private async getPending(
    queue: ReturnType<ModelIssueScanMQService['getQueue']>,
    dedupId: string
  ) {
    const pendingId = await queue.getDeduplicationJobId(dedupId);
    return pendingId ? queue.getJob(pendingId) : undefined;
  }

  private async savePending({
    queue,
    dedupId,
    pending,
    data,
    now,
    lease
  }: {
    queue: ReturnType<ModelIssueScanMQService['getQueue']>;
    dedupId: string;
    pending: Awaited<ReturnType<ModelIssueScanMQService['getPending']>>;
    data: ModelIssueScanJobData;
    now: number;
    lease: RedisLeaseContext;
  }) {
    lease.assertValid();
    if (pending) await pending.updateData(data);
    else await this.enqueue(queue, dedupId, data, now);
    lease.assertValid();
  }

  /** 持有本作用域及适用的系统租约时执行扫描。争用时延后一分钟，不消耗 attempts。 */
  getWorker(
    processor: ModelIssueScanProcessor,
    acknowledge?: (scope: ModelIssueScanScope, revision: number) => Promise<void>
  ): Worker<ModelIssueScanJobData> {
    return this.binding.getWorker<ModelIssueScanJobData>(
      QueueNames.modelIssueScan,
      async (job, token) => {
        const dedupId = getDedupId(job.data);
        const claim = (hasSystemLease: boolean) =>
          this.withEnqueueLease(dedupId, async (enqueueLease) => {
            const queue = this.getQueue();
            const current = job.id && (await queue.getJob(job.id));
            if (!current) throw new Error('Running model issue scan job is missing');

            const { delta, reconciliation, deliveredRevision, ...scope } = current.data;
            const now = Date.now();
            // BullMQ 已按最早截止时间激活 Job；只有后续窗口需要单独判断。
            const pendingDelta = reconciliation && delta && delta.dueAt > now ? delta : undefined;
            const dueDelta = pendingDelta ? {} : { ...delta?.reconciliations, ...delta?.changes };
            const data = { ...scope, changes: mergeScanChanges(reconciliation?.changes, dueDelta) };
            if (
              data.scope === 'team' &&
              !hasSystemLease &&
              Object.values(data.changes).some(({ modelScope }) => modelScope === 'system')
            ) {
              return;
            }

            // BullMQ 先激活 Job；获得运行租约后才接手数据并释放自己的去重键。
            const pendingId = await queue.getDeduplicationJobId(dedupId);
            if (pendingId === job.id) {
              // 投递方确认失败时由 Worker 补确认；释放去重键后，这批事件不能再被重投。
              if (deliveredRevision !== undefined) {
                if (!acknowledge) throw new Error('Model issue scan acknowledgement is missing');
                enqueueLease.assertValid();
                await acknowledge(scope, deliveredRevision);
              }
              enqueueLease.assertValid();
              await queue.removeDeduplicationKey(dedupId);
            }
            if (pendingDelta && reconciliation) {
              if (pendingId && pendingId !== job.id) {
                // 先前接力可能已经成功，也可能由新事件占用了去重键。两种情况都要保留旧差量。
                const pending = await queue.getJob(pendingId);
                if (!pending) throw new Error('Pending model issue scan job is missing');
                const earlier = pending.data.reconciliation;
                const recovered = {
                  dueAt: Math.min(earlier?.dueAt ?? pendingDelta.dueAt, pendingDelta.dueAt),
                  changes: mergeScanChanges(earlier?.changes, {
                    ...pendingDelta.reconciliations,
                    ...pendingDelta.changes
                  })
                };
                enqueueLease.assertValid();
                await pending.updateData({ ...pending.data, reconciliation: recovered });
                if ((await pending.getState()) === 'delayed') {
                  enqueueLease.assertValid();
                  await pending.changeDelay(Math.max(0, recovered.dueAt - Date.now()));
                }
              } else {
                enqueueLease.assertValid();
                await this.enqueue(queue, dedupId, { ...scope, delta: pendingDelta }, now);
              }

              // 接力完成后才裁去当前 Job 的差量。失败时保留原数据供重试。
              enqueueLease.assertValid();
              await current.updateData({ ...scope, reconciliation });
            }
            return data;
          });
        const run = async (
          data: ModelIssueScanData | undefined,
          assertActive: RedisLeaseContext['assertValid']
        ) => {
          if (!data) return;
          assertActive();
          await processor(data, assertActive);
        };
        try {
          await this.withRunLease(dedupId, async (lease) => {
            const data = await claim(false);
            if (data) return run(data, lease.assertValid);
            await this.withRunLease('system', async (systemLease) =>
              run(await claim(true), () => {
                lease.assertValid();
                systemLease.assertValid();
              })
            );
          });
        } catch (error) {
          if (error instanceof RedisLeaseUnavailableError && token) {
            // 等待运行租约的 Job 保留去重归属，延期期间仍可合并。
            return this.withEnqueueLease(dedupId, async (lease) => {
              lease.assertValid();
              await job.moveToDelayed(Date.now() + RUN_RETRY_DELAY_MS, token);
              throw new DelayedError();
            });
          }
          throw error;
        }
      },
      { ...defaultWorkerOptions, concurrency: 2 }
    );
  }

  private enqueue(
    queue: Queue<Job<ModelIssueScanJobData>>,
    dedupId: string,
    data: ModelIssueScanJobData,
    now: number
  ) {
    const dueAt = data.reconciliation?.dueAt ?? data.delta?.dueAt;
    if (dueAt === undefined) throw new Error('Model issue scan window is missing');
    return queue.add(QueueNames.modelIssueScan, data, {
      timestamp: now,
      delay: Math.max(0, dueAt - now),
      deduplication: { id: dedupId }
    });
  }

  private withEnqueueLease<T>(dedupId: string, fn: (lease: RedisLeaseContext) => Promise<T>) {
    return this.leaseCache.withConcurrency({
      key: `model-issue-scan:enqueue:${dedupId}`,
      label: QueueNames.modelIssueScan,
      concurrency: 1,
      ttlMs: ENQUEUE_LEASE_TTL_MS,
      waitTimeoutMs: ENQUEUE_LEASE_TTL_MS,
      fn
    });
  }

  private withRunLease<T>(dedupId: string, fn: (lease: RedisLeaseContext) => Promise<T>) {
    return this.leaseCache.withLease({
      key: `model-issue-scan:run:${dedupId}`,
      label: QueueNames.modelIssueScan,
      ttlMs: RUN_LEASE_TTL_MS,
      fn
    });
  }
}

export const modelIssueScanMQService = new ModelIssueScanMQService();
