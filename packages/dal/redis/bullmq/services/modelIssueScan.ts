import { DelayedError } from 'bullmq';
import type { PendingModelIssueScan } from '@fastgpt/dal/db/repos/aiModelCatalog/repo.type';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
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
/** 单次确认的修订号分批上限，避免单条 DELETE 参数无界增长。 */
const MODEL_ISSUE_SCAN_ACK_CHUNK_SIZE = 400;

type ModelIssueScanScope = { scope: 'system' } | { scope: 'team'; teamId: string };
type ModelStatus = 'active' | ModelIssueStatus;

type PendingModelChange = {
  initialStatus: Exclude<ModelStatus, 'invalid'>;
  modelScope: 'system' | 'team';
  wasActive?: boolean;
  window?: { firstRevision: number; lastRevision: number; nextStatus: ModelStatus };
};

export type ModelStatusChange = PendingModelIssueScan['changes'][number];

type ModelChanges = Record<string, PendingModelChange>;

export type ModelIssueScanData = ModelIssueScanScope & { changes: ModelChanges };

/** 每个窗口只确认自己实际扫描的批次。旧任务没有 revisions，沿用其扫描载荷。 */
type ScanWindow = { dueAt: number; changes: ModelChanges; revisions?: number[] };
type ScanOutbox = {
  load: () => Promise<readonly PendingModelIssueScan[]>;
  acknowledge: (revisions: readonly number[]) => Promise<void>;
};
type DeltaWindow = ScanWindow & { reconciliations?: ModelChanges };

export type ModelIssueScanJobData = ModelIssueScanScope & { deliveredRevision?: number } & (
    | { delta: DeltaWindow; reconciliation?: ScanWindow }
    | { delta?: undefined; reconciliation: ScanWindow }
  );

type ModelIssueScanProcessor = (
  data: ModelIssueScanData,
  assertActive: RedisLeaseContext['assertValid']
) => Promise<void>;

const getRevisions = (data?: ModelIssueScanJobData) => [
  ...(data?.reconciliation?.revisions ?? []),
  ...(data?.delta?.revisions ?? [])
];

const getJobId = (dedupId: string, revision: number) =>
  `scan-${encodeURIComponent(dedupId)}-${revision}`;

const normalizeScanScope = (scope: ModelIssueScanScope): ModelIssueScanScope =>
  scope.scope === 'system'
    ? { scope: 'system' }
    : { scope: 'team', teamId: normalizeEntityId(String(scope.teamId)) };

const getDedupId = (scope: ModelIssueScanScope) => {
  const normalized = normalizeScanScope(scope);
  return normalized.scope === 'system' ? 'system' : `team:${normalized.teamId}`;
};

/** 记录真实变更时间，重放时按原截止时间划分窗口，避免延迟配置变更影响既有任务。 */
export const getModelIssueScanTiming = () => {
  const createdAt = Date.now();
  const delay = Number(process.env.MODEL_ISSUE_SCAN_DELAY_MS);
  const duration = Number.isSafeInteger(delay) && delay > 0 ? delay : MODEL_ISSUE_SCAN_DELAY_MS;
  return { createdAt, dueAt: createdAt + duration };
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

  /** 去重键只指向尚可合并的任务。接手后的任务按首个修订号定位，包含退避中的重试。 */
  async deliverPending(rawScope: ModelIssueScanScope, outbox: Pick<ScanOutbox, 'load'>) {
    const scope = normalizeScanScope(rawScope);
    const dedupId = getDedupId(scope);
    await this.withEnqueueLease(dedupId, async (lease) => {
      const batches = await outbox.load();
      if (!batches.length) return;

      const queue = this.getQueue();
      const pendingId = await queue.getDeduplicationJobId(dedupId);
      const pending = pendingId ? await queue.getJob(pendingId) : undefined;
      if (pendingId && !pending) {
        // 任务丢失后残留的去重键会让 BullMQ 接受入队请求却不创建任务。
        lease.assertValid();
        await queue.removeDeduplicationKey(dedupId);
      }
      const pendingRevisions = getRevisions(pending?.data);
      const covered = new Set(pendingRevisions);
      const now = Date.now();
      let restored: ModelIssueScanJobData | undefined;
      let data = pending?.data;
      for (const batch of batches) {
        if (covered.has(batch.revision)) continue;
        // 已排队且尚未被 Worker 接手的窗口仍可合并新变更。
        if (pending && batch.revision >= (pendingRevisions[0] ?? 0)) {
          data = this.mergeWindow({ scope, current: data, batch });
          continue;
        }

        // 即使所有任务都丢失，也不能让旧窗口的补跑提前确认之后才发生的变更。
        const window = restored?.delta ?? restored?.reconciliation;
        if (
          restored &&
          window &&
          batch.createdAt !== undefined &&
          batch.createdAt >= window.dueAt
        ) {
          lease.assertValid();
          await this.enqueue({ queue, dedupId, data: restored, now, deduplicate: false });
          restored = undefined;
        }
        // 已接手的任务按首个修订号定位，一次跳过整个窗口。
        if (!restored) {
          const claimed = await queue.getJob(getJobId(dedupId, batch.revision));
          if (claimed) {
            if ((await claimed.getState()) === 'failed') {
              lease.assertValid();
              await claimed.retry('failed');
            }
            for (const revision of getRevisions(claimed.data)) covered.add(revision);
            continue;
          }
        }
        restored = this.mergeWindow({ scope, current: restored, batch });
      }
      if (restored) {
        lease.assertValid();
        await this.enqueue({ queue, dedupId, data: restored, now, deduplicate: !pending });
      }
      if (pending && data && data !== pending.data) {
        lease.assertValid();
        await pending.updateData(data);
      }
    });
  }

  private mergeWindow({
    scope,
    current,
    batch
  }: {
    scope: ModelIssueScanScope;
    current?: ModelIssueScanJobData;
    batch: PendingModelIssueScan;
  }): ModelIssueScanJobData | undefined {
    const delta = mergeChanges(
      // 旧登记无截止时间，按已到期处理，避免用补建时间把后续新批次并入旧窗口。
      current?.delta ?? { dueAt: batch.dueAt ?? 0, changes: {} },
      batch.changes
    );
    delta.revisions = [...(delta.revisions ?? []), batch.revision];
    const reconciliation = current?.reconciliation;

    // 净差量归零后保留原截止时间；后续差量在同一 Job 中开启自己的窗口。
    if (Object.keys(delta.changes).length > 0) return { ...scope, delta, reconciliation };
    if (!delta.reconciliations) return current;
    return {
      ...scope,
      reconciliation: {
        dueAt: reconciliation?.dueAt ?? delta.dueAt,
        revisions: [...(reconciliation?.revisions ?? []), ...delta.revisions],
        changes: mergeScanChanges(reconciliation?.changes, delta.reconciliations)
      }
    };
  }

  /** 持有本作用域及适用的系统租约时执行扫描。争用时延后一分钟，不消耗 attempts。 */
  getWorker(
    processor: ModelIssueScanProcessor,
    getOutbox: (scope: ModelIssueScanScope) => ScanOutbox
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

            const { delta, reconciliation } = current.data;
            const scope: ModelIssueScanScope = normalizeScanScope(current.data);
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
              enqueueLease.assertValid();
              await queue.removeDeduplicationKey(dedupId);
            }
            if (pendingDelta && reconciliation) {
              // 接力失败期间若已有新窗口，按旧差量自己的 ID 独立补排，不能抢占新窗口的去重键。
              enqueueLease.assertValid();
              await this.enqueue({
                queue,
                dedupId,
                data: { ...scope, delta: pendingDelta },
                now,
                deduplicate: !pendingId || pendingId === job.id
              });
              enqueueLease.assertValid();
              await current.updateData({ ...scope, reconciliation });
            }
            const revisions = pendingDelta
              ? (reconciliation?.revisions ?? [])
              : getRevisions(current.data);
            return { scope, data, revisions };
          });
        const run = async (
          work: Awaited<ReturnType<typeof claim>>,
          assertActive: RedisLeaseContext['assertValid']
        ) => {
          if (!work) return;
          const { data, revisions } = work;
          // 扫描成功但确认回执丢失时，重试应跳过已经确认的批次。
          const outbox = getOutbox(work.scope);
          if (revisions.length && job.attemptsMade > 0) {
            const pending = new Set((await outbox.load()).map(({ revision }) => revision));
            if (!revisions.some((revision) => pending.has(revision))) return;
          }
          assertActive();
          await processor(data, assertActive);
          assertActive();
          // 从尾部按上限确认，把窗口首修订号留到最后：补建投递器按首修订号定位已接手任务，
          // 首修订号仍待确认时即可识别整个窗口已被接手，避免分批间隙误建仅含尾批的新任务导致重复扫描。
          const chunks: number[][] = [];
          for (let end = revisions.length; end > 0; end -= MODEL_ISSUE_SCAN_ACK_CHUNK_SIZE) {
            chunks.push(revisions.slice(Math.max(0, end - MODEL_ISSUE_SCAN_ACK_CHUNK_SIZE), end));
          }
          for (const [index, chunk] of chunks.entries()) {
            if (index > 0) assertActive();
            await outbox.acknowledge(chunk);
          }
        };
        try {
          await this.withRunLease(dedupId, async (lease) => {
            const work = await claim(false);
            if (work) return run(work, lease.assertValid);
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

  private enqueue({
    queue,
    dedupId,
    data,
    now,
    deduplicate = true
  }: {
    queue: Queue<Job<ModelIssueScanJobData>>;
    dedupId: string;
    data: ModelIssueScanJobData;
    now: number;
    deduplicate?: boolean;
  }) {
    const dueAt = data.reconciliation?.dueAt ?? data.delta?.dueAt;
    if (dueAt === undefined) throw new Error('Model issue scan window is missing');
    const [firstRevision] = getRevisions(data);
    return queue.add(QueueNames.modelIssueScan, data, {
      timestamp: now,
      delay: Math.max(0, dueAt - now),
      jobId: firstRevision ? getJobId(dedupId, firstRevision) : undefined,
      deduplication: deduplicate ? { id: dedupId } : undefined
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
