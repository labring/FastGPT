import { GET } from '@/web/common/api/request';
import {
  assertResponseObject,
  normalizeArrayResponse,
  normalizeListResponse
} from '@/web/common/api/readBoundary';
import { OpsEventLevelReadSchema } from '@fastgpt/global/common/opsEvent/type';
import {
  OpsQueueDeliverySemanticsReadSchema,
  OpsQueueDomainReadSchema,
  OpsQueueEditionReadSchema,
  OpsQueueErrorCategoryReadSchema,
  OpsQueueEventOperationReadSchema,
  OpsQueueJobStateReadSchema,
  OpsQueueNameReadSchema,
  OpsQueueRefTypeOptionalReadSchema,
  OpsQueueRefTypeReadSchema,
  type OpsQueueErrorCategoryRead,
  type OpsQueueJobMetaField,
  type OpsQueueJobTargetRef
} from '@fastgpt/global/common/opsQueue/type';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import type {
  AdminOpsQueueEventItem,
  AdminOpsQueueJobItem,
  AdminOpsQueueSchedulerItem,
  AdminOpsQueueSummaryItem,
  GetAdminOpsQueueEventsQueryInput,
  GetAdminOpsQueueEventsResponse,
  GetAdminOpsQueueJobsQueryInput,
  GetAdminOpsQueueJobsResponse,
  GetAdminOpsQueueOverviewResponse,
  GetAdminOpsQueueSchedulersQueryInput,
  GetAdminOpsQueueSchedulersResponse
} from '@fastgpt/global/openapi/admin/ops/queue';

/** 归一化白名单资源定位引用，未知实体类型降级为 unknown。 */
const normalizeQueueJobRef = (item: OpsQueueJobTargetRef): OpsQueueJobTargetRef => {
  const valid = assertResponseObject(item, 'queue job ref');
  return {
    ...valid,
    type: OpsQueueRefTypeReadSchema.parse(valid.type)
  };
};

/** 归一化白名单标量元数据条目。 */
const normalizeQueueJobMeta = (item: OpsQueueJobMetaField): OpsQueueJobMetaField =>
  assertResponseObject(item, 'queue job meta');

/** 归一化单个队列实时快照枚举字段，防止跨版本新增队列/业务域击穿前端。 */
const normalizeQueueSummaryItem = (item: AdminOpsQueueSummaryItem): AdminOpsQueueSummaryItem => {
  const valid = assertResponseObject(item, 'queue overview item');
  return {
    ...valid,
    queueName: OpsQueueNameReadSchema.parse(valid.queueName),
    domain: OpsQueueDomainReadSchema.parse(valid.domain),
    edition: OpsQueueEditionReadSchema.parse(valid.edition),
    deliverySemantics: OpsQueueDeliverySemanticsReadSchema.parse(valid.deliverySemantics),
    counts: assertResponseObject(valid.counts, 'queue overview item counts')
  };
};

/** 归一化单条只读任务记录。 */
const normalizeQueueJobItem = (item: AdminOpsQueueJobItem): AdminOpsQueueJobItem => {
  const valid = assertResponseObject(item, 'queue job item');
  return {
    ...valid,
    state: OpsQueueJobStateReadSchema.parse(valid.state),
    stacktrace: normalizeArrayResponse(valid.stacktrace, (line) =>
      typeof line === 'string' ? line : String(line)
    ),
    refs: normalizeArrayResponse(valid.refs, normalizeQueueJobRef),
    meta: normalizeArrayResponse(valid.meta, normalizeQueueJobMeta)
  };
};

/** 归一化单条定时调度规则记录。 */
const normalizeQueueSchedulerItem = (
  item: AdminOpsQueueSchedulerItem
): AdminOpsQueueSchedulerItem => {
  const valid = assertResponseObject(item, 'queue scheduler item');
  return {
    ...valid,
    refs: normalizeArrayResponse(valid.refs, normalizeQueueJobRef),
    meta: normalizeArrayResponse(valid.meta, normalizeQueueJobMeta)
  };
};

/** 归一化单条队列异常事件记录，保留缺失的可选队列名与实体类型。 */
const normalizeQueueEventItem = (item: AdminOpsQueueEventItem): AdminOpsQueueEventItem => {
  const { queueName: rawQueueName, sourceType: rawSourceType, ...rest } = item;
  const sourceType = OpsQueueRefTypeOptionalReadSchema.parse(rawSourceType);
  return {
    ...rest,
    level: OpsEventLevelReadSchema.parse(item.level),
    operation: OpsQueueEventOperationReadSchema.parse(item.operation),
    category: OpsQueueErrorCategoryReadSchema.parse(item.category),
    ...(rawQueueName !== undefined
      ? { queueName: OpsQueueNameReadSchema.parse(rawQueueName) }
      : {}),
    ...(sourceType !== undefined ? { sourceType } : {})
  };
};

/** 获取后台任务（BullMQ 队列）运维实时总览（开源版与商业版通用，严格只读）。 */
export const getAdminOpsQueueOverview = async (): Promise<GetAdminOpsQueueOverviewResponse> => {
  const response = assertResponseObject(
    await GET<GetAdminOpsQueueOverviewResponse>({ url: '/admin/ops/queue/overview' }),
    'queue overview'
  );
  const totals = assertResponseObject(response.totals, 'queue overview totals');
  const attention = assertResponseObject(response.attention, 'queue overview attention');
  const longestLagQueue =
    attention.longestLagQueue === null
      ? null
      : (() => {
          const lag = assertResponseObject(
            attention.longestLagQueue,
            'queue overview longestLagQueue'
          );
          return {
            ...lag,
            queueName: OpsQueueNameReadSchema.parse(lag.queueName),
            domain: OpsQueueDomainReadSchema.parse(lag.domain)
          };
        })();

  return {
    ...response,
    totals,
    attention: {
      ...attention,
      longestLagQueue
    },
    queues: normalizeArrayResponse(response.queues, normalizeQueueSummaryItem)
  };
};

/** 分页查询指定队列的只读脱敏任务列表。 */
export const getAdminOpsQueueJobs = async (
  params: GetAdminOpsQueueJobsQueryInput
): Promise<GetAdminOpsQueueJobsResponse> => {
  const response = await GET<GetAdminOpsQueueJobsResponse>({
    url: '/admin/ops/queue/jobs',
    params
  });
  return normalizeListResponse(response, normalizeQueueJobItem);
};

/** 分页查询指定队列的只读定时规则列表。 */
export const getAdminOpsQueueSchedulers = async (
  params: GetAdminOpsQueueSchedulersQueryInput
): Promise<GetAdminOpsQueueSchedulersResponse> => {
  const response = await GET<GetAdminOpsQueueSchedulersResponse>({
    url: '/admin/ops/queue/schedulers',
    params
  });
  return normalizeListResponse(response, normalizeQueueSchedulerItem);
};

/** 分页查询后台任务历史异常事件流，并在读边界折叠未知分类计数。 */
export const getAdminOpsQueueEvents = async (
  params: GetAdminOpsQueueEventsQueryInput
): Promise<GetAdminOpsQueueEventsResponse> => {
  const response = await GET<GetAdminOpsQueueEventsResponse>({
    url: '/admin/ops/queue/events',
    params
  });
  const normalized = normalizeListResponse(response, normalizeQueueEventItem);
  const rawSummary = Array.isArray(normalized.summaryByCategory)
    ? normalized.summaryByCategory
    : [];
  const foldedCounts = new Map<OpsQueueErrorCategoryRead, number>();
  for (const entry of rawSummary) {
    if (!isPlainRecord(entry)) continue;
    const category = OpsQueueErrorCategoryReadSchema.parse(entry.category);
    const count =
      typeof entry.count === 'number' && Number.isFinite(entry.count) && entry.count >= 0
        ? entry.count
        : 0;
    foldedCounts.set(category, (foldedCounts.get(category) ?? 0) + count);
  }
  return {
    ...normalized,
    summaryByCategory: Array.from(foldedCounts.entries()).map(([category, count]) => ({
      category,
      count
    }))
  };
};
