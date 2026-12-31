/**
 * 后台任务（BullMQ 队列）只读运维业务服务：
 * - 总览与明细严格复用单连接 `BullMQOpsInspector`（绝不遍历 `bullMQ.getQueue()` 创建空闲连接）；
 * - 按 `isProService`（服务端权威 `PRO_URL` 判定）自动隔离开源版（17 队列）与商业版（24 队列），废弃队列 `websiteSync` 仅残留时展示；
 * - 所有任务与定时规则载荷均经白名单脱敏投影输出，跨集合回表名称由上层编排层完成。
 */
import { injectRepo } from '@fastgpt/dal/db/container';
import { OpsEventRepoToken } from '@fastgpt/dal/db/repos/opsEvent/repo';
import type { QueueOpsEventDTO } from '@fastgpt/dal/db/repos/opsEvent/repo.type';
import {
  bullMQOpsInspector,
  type BullMQOpsInspector
} from '@fastgpt/dal/redis/bullmq/ops/inspector';
import { OPS_EVENT_TIME_RANGE_MS_MAP } from '@fastgpt/global/common/opsEvent/constants';
import type { OpsEventLevel, OpsEventTimeRange } from '@fastgpt/global/common/opsEvent/type';
import {
  getInspectableOpsQueueNames,
  isOpsQueueAllowedForEdition,
  isOpsQueueName,
  OPS_QUEUE_METADATA_MAP,
  type OpsQueueErrorCategory,
  type OpsQueueEventOperation,
  type OpsQueueJobState,
  type OpsQueueName
} from '@fastgpt/global/common/opsQueue/constants';
import type {
  AdminOpsQueueEventCategoryCount,
  AdminOpsQueueEventItem,
  AdminOpsQueueJobItem,
  AdminOpsQueueLongestLag,
  AdminOpsQueueSchedulerItem,
  AdminOpsQueueSummaryItem,
  GetAdminOpsQueueOverviewResponse
} from '@fastgpt/global/openapi/admin/ops/queue';
import { ApiHttpError } from '../http/apiError';
import { getLogger, LogCategories } from '../logger';
import {
  projectQueueJobData,
  sanitizeQueueErrorText,
  sanitizeQueueJobId,
  sanitizeQueueStacktrace,
  type RawOpsQueueTargetRef
} from './redactor';

const logger = getLogger(LogCategories.INFRA.QUEUE);

export type RawAdminOpsQueueJobItem = Omit<AdminOpsQueueJobItem, 'refs'> & {
  refs: RawOpsQueueTargetRef[];
};

export type RawAdminOpsQueueSchedulerItem = Omit<AdminOpsQueueSchedulerItem, 'refs'> & {
  refs: RawOpsQueueTargetRef[];
};

export type RawAdminOpsQueueEventItem = Omit<
  AdminOpsQueueEventItem,
  'sourceName' | 'sourceDeleted' | 'teamName' | 'userName'
>;

const toOptionalIso = (ms: number | undefined): string | undefined => {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return undefined;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

const assertQueueVisibleForEdition = ({
  queueName,
  isProService
}: {
  queueName: OpsQueueName;
  isProService: boolean;
}) => {
  if (!isOpsQueueAllowedForEdition({ queueName, isProService })) {
    throw new ApiHttpError(
      403,
      `Queue ${queueName} is not available in current deployment edition`
    );
  }
};

/** 获取后台任务队列实时总览与近 24h 异常事件计数（日志库故障时异常计数 fail-open 降级为 0）。 */
export async function getAdminOpsQueueOverviewData({
  isProService,
  inspector = bullMQOpsInspector,
  now = new Date()
}: {
  isProService: boolean;
  inspector?: Pick<BullMQOpsInspector, 'inspectQueues'>;
  now?: Date;
}): Promise<GetAdminOpsQueueOverviewResponse> {
  // 巡检时一并探测废弃队列 websiteSync 残留数据，有数据才露出，无数据自动隐藏。
  const candidateNames = getInspectableOpsQueueNames({
    isProService,
    includeDeprecated: true
  });
  const since24h = new Date(now.getTime() - OPS_EVENT_TIME_RANGE_MS_MAP['24h']);

  const [rawSnapshots, recentEvents24hCount] = await Promise.all([
    inspector.inspectQueues(candidateNames),
    (async (): Promise<number> => {
      try {
        const repo = injectRepo(OpsEventRepoToken);
        if (!repo.countRecentQueueEvents) {
          return 0;
        }
        return await repo.countRecentQueueEvents({ since: since24h });
      } catch (error) {
        logger.warn('Failed to load recent queue ops events count, falling back to 0', {
          error: sanitizeQueueErrorText(error, 300)
        });
        return 0;
      }
    })()
  ]);

  const queues: AdminOpsQueueSummaryItem[] = [];
  let waitingTotal = 0;
  let activeTotal = 0;
  let delayedTotal = 0;
  let failedTotal = 0;
  let attentionQueuesCount = 0;
  let maxQueueLagMs = 0;
  let longestLagQueue: AdminOpsQueueLongestLag | null = null;

  for (const snapshot of rawSnapshots) {
    if (!isOpsQueueName(snapshot.queueName)) continue;
    const meta = OPS_QUEUE_METADATA_MAP[snapshot.queueName];
    if (meta.deprecated && !snapshot.hasData) {
      continue;
    }

    const item: AdminOpsQueueSummaryItem = {
      queueName: meta.name,
      domain: meta.domain,
      edition: meta.edition,
      deprecated: meta.deprecated,
      deliverySemantics: meta.deliverySemantics,
      removesFailedJob: meta.removesFailedJob,
      isPaused: snapshot.isPaused,
      counts: snapshot.counts,
      schedulerCount: snapshot.schedulerCount,
      oldestWaitingMs: snapshot.oldestWaitingMs,
      lagWarnMs: meta.lagWarnMs,
      lagErrorMs: meta.lagErrorMs
    };
    queues.push(item);

    waitingTotal += snapshot.counts.waiting;
    activeTotal += snapshot.counts.active;
    delayedTotal += snapshot.counts.delayed;
    failedTotal += snapshot.counts.failed;

    const needsAttention =
      snapshot.counts.failed > 0 || snapshot.isPaused || snapshot.oldestWaitingMs >= meta.lagWarnMs;
    if (needsAttention) {
      attentionQueuesCount += 1;
    }

    if (
      snapshot.counts.waiting > 0 &&
      (longestLagQueue === null || snapshot.oldestWaitingMs > longestLagQueue.oldestWaitingMs)
    ) {
      maxQueueLagMs = Math.max(maxQueueLagMs, snapshot.oldestWaitingMs);
      longestLagQueue = {
        queueName: meta.name,
        domain: meta.domain,
        waitingCount: snapshot.counts.waiting,
        oldestWaitingMs: snapshot.oldestWaitingMs
      };
    }
  }

  return {
    isProService,
    generatedAt: now.toISOString(),
    totals: {
      waiting: waitingTotal,
      active: activeTotal,
      delayed: delayedTotal,
      failed: failedTotal,
      totalQueues: queues.length,
      attentionQueuesCount,
      maxQueueLagMs
    },
    attention: {
      longestLagQueue,
      recentEvents24hCount
    },
    queues
  };
}

/** 分页查询指定队列的只读白名单脱敏任务列表（资源展示名由上层编排层批量回表）。 */
export async function listAdminOpsQueueJobsData({
  isProService,
  queueName,
  state,
  offset,
  pageSize,
  inspector = bullMQOpsInspector
}: {
  isProService: boolean;
  queueName: OpsQueueName;
  state: OpsQueueJobState;
  offset: number;
  pageSize: number;
  inspector?: Pick<BullMQOpsInspector, 'listJobs'>;
}): Promise<{ total: number; list: RawAdminOpsQueueJobItem[] }> {
  assertQueueVisibleForEdition({ queueName, isProService });

  const page = await inspector.listJobs({
    queueName,
    state,
    offset,
    limit: pageSize
  });

  const list: RawAdminOpsQueueJobItem[] = page.list.map((job) => {
    const projected = projectQueueJobData(queueName, job.rawData);
    const failedReason = job.failedReason ? sanitizeQueueErrorText(job.failedReason) : undefined;
    return {
      id: sanitizeQueueJobId(queueName, job.id),
      name: job.name,
      state: job.state,
      attemptsMade: job.attemptsMade,
      maxAttempts: job.maxAttempts,
      stalledCount: job.stalledCount,
      ...(toOptionalIso(job.timestamp) ? { timestamp: toOptionalIso(job.timestamp) } : {}),
      delayMs: job.delay,
      ...(toOptionalIso(job.delayUntilMs) ? { delayUntil: toOptionalIso(job.delayUntilMs) } : {}),
      ...(toOptionalIso(job.processedOn) ? { processedOn: toOptionalIso(job.processedOn) } : {}),
      ...(toOptionalIso(job.finishedOn) ? { finishedOn: toOptionalIso(job.finishedOn) } : {}),
      ...(failedReason ? { failedReason } : {}),
      stacktrace: sanitizeQueueStacktrace(job.stacktrace),
      ...(job.repeatJobKey ? { repeatJobKey: job.repeatJobKey } : {}),
      ...(projected.traceId ? { traceId: projected.traceId } : {}),
      refs: projected.refs,
      meta: projected.meta
    };
  });

  return { total: page.total, list };
}

/** 分页查询指定队列的只读定时规则列表（资源展示名由上层编排层批量回表）。 */
export async function listAdminOpsQueueSchedulersData({
  isProService,
  queueName,
  offset,
  pageSize,
  inspector = bullMQOpsInspector
}: {
  isProService: boolean;
  queueName: OpsQueueName;
  offset: number;
  pageSize: number;
  inspector?: Pick<BullMQOpsInspector, 'listSchedulers'>;
}): Promise<{ total: number; list: RawAdminOpsQueueSchedulerItem[] }> {
  assertQueueVisibleForEdition({ queueName, isProService });

  const page = await inspector.listSchedulers({
    queueName,
    offset,
    limit: pageSize
  });

  const list: RawAdminOpsQueueSchedulerItem[] = page.list.map((scheduler) => {
    const projected = projectQueueJobData(queueName, scheduler.rawData);
    return {
      key: scheduler.key,
      name: scheduler.name,
      ...(toOptionalIso(scheduler.nextRunMs)
        ? { nextRunAt: toOptionalIso(scheduler.nextRunMs) }
        : {}),
      ...(scheduler.pattern ? { pattern: scheduler.pattern } : {}),
      ...(scheduler.everyMs !== undefined ? { everyMs: scheduler.everyMs } : {}),
      ...(scheduler.tz ? { tz: scheduler.tz } : {}),
      ...(scheduler.iterationCount !== undefined
        ? { iterationCount: scheduler.iterationCount }
        : {}),
      ...(scheduler.limit !== undefined ? { limit: scheduler.limit } : {}),
      ...(toOptionalIso(scheduler.endDateMs)
        ? { endDate: toOptionalIso(scheduler.endDateMs) }
        : {}),
      refs: projected.refs,
      meta: projected.meta
    };
  });

  return { total: page.total, list };
}

const formatRawQueueOpsEvent = (doc: QueueOpsEventDTO): RawAdminOpsQueueEventItem => {
  const { detail } = doc;
  const queueName = doc.resourceId && isOpsQueueName(doc.resourceId) ? doc.resourceId : undefined;
  return {
    id: doc._id,
    createdAt: doc.createdAt.toISOString(),
    level: doc.level,
    operation: doc.operation,
    category: doc.category,
    ...(queueName ? { queueName } : doc.resourceId ? { queueName: 'unknown' } : {}),
    message: sanitizeQueueErrorText(doc.message),
    ...(doc.sourceType ? { sourceType: doc.sourceType } : {}),
    ...(doc.sourceId ? { sourceId: doc.sourceId } : {}),
    ...(doc.teamId ? { teamId: doc.teamId } : {}),
    ...(doc.userId ? { userId: doc.userId } : {}),
    ...(detail.jobId ? { jobId: detail.jobId } : {}),
    ...(detail.jobName ? { jobName: detail.jobName } : {}),
    ...(detail.attemptsMade !== undefined ? { attemptsMade: detail.attemptsMade } : {}),
    ...(detail.maxAttempts !== undefined ? { maxAttempts: detail.maxAttempts } : {}),
    ...(detail.removeOnFail !== undefined ? { removeOnFail: detail.removeOnFail } : {}),
    ...(detail.durationMs !== undefined ? { durationMs: detail.durationMs } : {}),
    ...(detail.errorCode ? { errorCode: detail.errorCode } : {}),
    ...(detail.targetSummary ? { targetSummary: detail.targetSummary } : {}),
    ...(doc.traceId ? { traceId: doc.traceId } : {})
  };
};

/** 按有界时间范围分页查询后台任务异常事件流（`ops_events`, `domain: 'queue'`）。 */
export async function listAdminOpsQueueEventsData(params: {
  isProService: boolean;
  range: OpsEventTimeRange;
  queueName?: OpsQueueName;
  level?: OpsEventLevel;
  operation?: OpsQueueEventOperation;
  category?: OpsQueueErrorCategory;
  keyword?: string;
  offset: number;
  pageSize: number;
  now?: Date;
}): Promise<{
  total: number;
  list: RawAdminOpsQueueEventItem[];
  summaryByCategory: AdminOpsQueueEventCategoryCount[];
}> {
  if (params.queueName) {
    assertQueueVisibleForEdition({
      queueName: params.queueName,
      isProService: params.isProService
    });
  }

  const now = params.now ?? new Date();
  const since = new Date(now.getTime() - OPS_EVENT_TIME_RANGE_MS_MAP[params.range]);
  const repo = injectRepo(OpsEventRepoToken);
  if (!repo.findQueueEventsPage) {
    throw new ApiHttpError(
      501,
      'Queue ops events query is not implemented in current database dialect yet'
    );
  }

  const page = await repo.findQueueEventsPage({
    since,
    level: params.level,
    operation: params.operation,
    category: params.category,
    resourceId: params.queueName,
    keyword: params.keyword,
    offset: params.offset,
    pageSize: params.pageSize
  });

  return {
    total: page.total,
    list: page.list.map(formatRawQueueOpsEvent),
    summaryByCategory: page.summaryByCategory
  };
}
