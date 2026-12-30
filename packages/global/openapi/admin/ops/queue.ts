import z from 'zod';
import { MAX_OPS_EVENT_KEYWORD_LENGTH } from '../../../common/opsEvent/constants';
import {
  OpsEventLevelReadSchema,
  OpsEventLevelWriteSchema,
  OpsEventTimeRangeSchema
} from '../../../common/opsEvent/type';
import {
  OPS_QUEUE_DEFAULT_PAGE_SIZE,
  OPS_QUEUE_MAX_PAGE_SIZE
} from '../../../common/opsQueue/constants';
import {
  OpsQueueDeliverySemanticsReadSchema,
  OpsQueueDomainReadSchema,
  OpsQueueEditionReadSchema,
  OpsQueueErrorCategoryReadSchema,
  OpsQueueErrorCategoryWriteSchema,
  OpsQueueEventOperationReadSchema,
  OpsQueueEventOperationWriteSchema,
  OpsQueueJobMetaFieldSchema,
  OpsQueueJobStateReadSchema,
  OpsQueueJobStateWriteSchema,
  OpsQueueJobTargetRefSchema,
  OpsQueueNameReadSchema,
  OpsQueueNameWriteSchema,
  OpsQueueRefTypeOptionalReadSchema
} from '../../../common/opsQueue/type';
import { IntSchema } from '../../../common/zod';
import { createPaginationSchema, PaginationResponseSchema } from '../../api';

const nonNegInt = (description: string, example: number) =>
  z.number().int().nonnegative().meta({ description, example });

const QueueOpsPageSizeSchema = IntSchema.positive()
  .max(OPS_QUEUE_MAX_PAGE_SIZE)
  .default(OPS_QUEUE_DEFAULT_PAGE_SIZE)
  .meta({
    example: OPS_QUEUE_DEFAULT_PAGE_SIZE,
    description: `每页条数（默认 ${OPS_QUEUE_DEFAULT_PAGE_SIZE}，硬上限 ${OPS_QUEUE_MAX_PAGE_SIZE}）`
  });

/* ============================================================================
 * API: 获取后台任务（BullMQ 队列）运维总览
 * Route: GET /api/admin/ops/queue/overview
 * Method: GET
 * Description: 单连接 O(1) 巡检当前版本可见的全部受管 BullMQ 队列实时计数、最长排队等待时长与近 24 小时异常事件汇总
 * Tags: ['Admin', 'Ops', 'Queue', 'Read']
 * ============================================================================ */

export const AdminOpsQueueCountsSchema = z.object({
  waiting: nonNegInt('等待执行任务数（含 prioritized 与 paused）', 4),
  active: nonNegInt('执行中任务数', 2),
  delayed: nonNegInt('延迟调度任务数', 6),
  failed: nonNegInt('失败任务数', 1),
  completed: nonNegInt('保留中的已完成任务数', 0),
  waitingChildren: nonNegInt('等待子任务完成数', 0)
});
export type AdminOpsQueueCounts = z.infer<typeof AdminOpsQueueCountsSchema>;

export const AdminOpsQueueSummaryItemSchema = z.object({
  queueName: OpsQueueNameReadSchema,
  domain: OpsQueueDomainReadSchema,
  edition: OpsQueueEditionReadSchema,
  deprecated: z.boolean().meta({
    description: '是否为废弃队列（仅在 Redis 仍存在残留数据时展示）',
    example: false
  }),
  deliverySemantics: OpsQueueDeliverySemanticsReadSchema,
  removesFailedJob: z.boolean().meta({
    description: '队列失败后是否立即清理 Redis 任务（为 true 时失败留痕主要见异常事件流）',
    example: false
  }),
  isPaused: z.boolean().meta({ description: '队列当前是否处于暂停态', example: false }),
  counts: AdminOpsQueueCountsSchema.meta({ description: '各状态实时任务计数' }),
  schedulerCount: nonNegInt('定时规则（Job Scheduler）总数', 3),
  oldestWaitingMs: nonNegInt('队头等待任务的最长排队时长（ms，已扣除预设 delay）', 12400),
  lagWarnMs: nonNegInt('队列排队滞留警告阈值（ms）', 300000),
  lagErrorMs: nonNegInt('队列排队滞留严重阈值（ms）', 1800000)
});
export type AdminOpsQueueSummaryItem = z.infer<typeof AdminOpsQueueSummaryItemSchema>;

export const AdminOpsQueueLongestLagSchema = z.object({
  queueName: OpsQueueNameReadSchema,
  domain: OpsQueueDomainReadSchema,
  waitingCount: nonNegInt('该队列等待任务数', 12),
  oldestWaitingMs: nonNegInt('该队列队头最长排队时长（ms）', 222000)
});
export type AdminOpsQueueLongestLag = z.infer<typeof AdminOpsQueueLongestLagSchema>;

export const GetAdminOpsQueueOverviewResponseSchema = z.object({
  isProService: z.boolean().meta({
    description: '当前部署是否接入商业版（决定是否展示 Pro 专属队列）',
    example: true
  }),
  generatedAt: z.string().meta({
    description: '巡检快照生成时间 ISO',
    example: '2026-12-30T08:00:00.000Z'
  }),
  totals: z
    .object({
      waiting: nonNegInt('全站等待中任务总数', 18),
      active: nonNegInt('全站执行中任务总数', 5),
      delayed: nonNegInt('全站延迟调度任务总数', 12),
      failed: nonNegInt('全站失败任务总数', 2),
      totalQueues: nonNegInt('当前展示的队列总数', 24),
      attentionQueuesCount: nonNegInt('存在失败、暂停或排队滞留超阈值的队列数', 2),
      maxQueueLagMs: nonNegInt('全站最长排队等待时长（ms）', 222000)
    })
    .meta({ description: '全局实时任务水位汇总' }),
  attention: z
    .object({
      longestLagQueue: AdminOpsQueueLongestLagSchema.nullable().meta({
        description: '当前排队等待最久的队列（全部队列无等待任务时为 null）'
      }),
      recentEvents24hCount: nonNegInt('近 24 小时后台任务异常事件总数（日志库异常时降级返回 0）', 7)
    })
    .meta({ description: '顶部需要关注焦点摘要' }),
  queues: z.array(AdminOpsQueueSummaryItemSchema).meta({
    description: '按 5 大业务域排序的受管队列实时快照列表'
  })
});
export type GetAdminOpsQueueOverviewResponse = z.infer<
  typeof GetAdminOpsQueueOverviewResponseSchema
>;

/* ============================================================================
 * API: 分页查询指定队列的只读脱敏任务列表
 * Route: GET /api/admin/ops/queue/jobs
 * Method: GET
 * Description: 按状态（failed/waiting/active/delayed）只读分页查看队列任务，严格按队列白名单脱敏并安全回表资源名称
 * Tags: ['Admin', 'Ops', 'Queue', 'Read']
 * ============================================================================ */

export const GetAdminOpsQueueJobsQuerySchema = createPaginationSchema({
  queueName: OpsQueueNameWriteSchema,
  state: OpsQueueJobStateWriteSchema,
  pageSize: QueueOpsPageSizeSchema.optional()
});
export type GetAdminOpsQueueJobsQueryInput = z.input<typeof GetAdminOpsQueueJobsQuerySchema>;
export type GetAdminOpsQueueJobsQuery = z.infer<typeof GetAdminOpsQueueJobsQuerySchema>;

export const AdminOpsQueueJobItemSchema = z.object({
  id: z.string().meta({ description: 'BullMQ 任务 ID', example: 'collection-update-68ad85a7' }),
  name: z.string().meta({ description: '任务名称', example: 'updateCollection' }),
  state: OpsQueueJobStateReadSchema,
  attemptsMade: nonNegInt('已执行尝试次数', 3),
  maxAttempts: z.number().int().positive().meta({ description: '最大尝试次数上限', example: 3 }),
  stalledCount: nonNegInt('停滞检测次数', 0),
  timestamp: z.string().optional().meta({
    description: '任务创建时间 ISO',
    example: '2026-12-30T07:55:00.000Z'
  }),
  delayMs: nonNegInt('预设延迟时长（ms）', 5000),
  delayUntil: z.string().optional().meta({
    description: '延迟任务预计触发时间 ISO（仅 delayed 态）',
    example: '2026-12-30T08:05:00.000Z'
  }),
  processedOn: z.string().optional().meta({
    description: '开始执行时间 ISO',
    example: '2026-12-30T07:55:05.000Z'
  }),
  finishedOn: z.string().optional().meta({
    description: '结束或失败时间 ISO',
    example: '2026-12-30T07:55:12.000Z'
  }),
  failedReason: z.string().optional().meta({
    description: '脱敏后的失败原因摘要',
    example: 'MongoServerSelectionError: connection timed out'
  }),
  stacktrace: z
    .array(z.string())
    .meta({
      description: '脱敏且截断后的错误堆栈列表',
      example: ['Error: timeout at worker.ts:42']
    }),
  repeatJobKey: z.string().optional().meta({
    description: '关联定时规则键（仅由 Job Scheduler 派生的任务）',
    example: '68ad85a7463006c963799a05'
  }),
  traceId: z.string().optional().meta({
    description: '关联 OpenTelemetry Trace ID（白名单透出）',
    example: '4bf92f3577b34da6a3ce929d0e0e4736'
  }),
  refs: z.array(OpsQueueJobTargetRefSchema).meta({
    description: '白名单定位资源及安全回表名称列表（不含敏感正文与密文）'
  }),
  meta: z.array(OpsQueueJobMetaFieldSchema).meta({
    description: '白名单非敏感标量元数据列表'
  })
});
export type AdminOpsQueueJobItem = z.infer<typeof AdminOpsQueueJobItemSchema>;

export const GetAdminOpsQueueJobsResponseSchema = PaginationResponseSchema(
  AdminOpsQueueJobItemSchema
);
export type GetAdminOpsQueueJobsResponse = z.infer<typeof GetAdminOpsQueueJobsResponseSchema>;

/* ============================================================================
 * API: 分页查询指定队列的只读定时规则（Job Schedulers）
 * Route: GET /api/admin/ops/queue/schedulers
 * Method: GET
 * Description: 按下次触发时间升序只读分页查看队列的 BullMQ 定时调度规则，模板数据经白名单脱敏并安全回表资源名称
 * Tags: ['Admin', 'Ops', 'Queue', 'Read']
 * ============================================================================ */

export const GetAdminOpsQueueSchedulersQuerySchema = createPaginationSchema({
  queueName: OpsQueueNameWriteSchema,
  pageSize: QueueOpsPageSizeSchema.optional()
});
export type GetAdminOpsQueueSchedulersQueryInput = z.input<
  typeof GetAdminOpsQueueSchedulersQuerySchema
>;
export type GetAdminOpsQueueSchedulersQuery = z.infer<typeof GetAdminOpsQueueSchedulersQuerySchema>;

export const AdminOpsQueueSchedulerItemSchema = z.object({
  key: z.string().meta({
    description: 'Job Scheduler 唯一键',
    example: '68ad85a7463006c963799a05'
  }),
  name: z.string().meta({
    description: '调度任务名称',
    example: '68ad85a7463006c963799a05'
  }),
  nextRunAt: z.string().optional().meta({
    description: '下次预计执行时间 ISO',
    example: '2026-12-31T00:00:00.000Z'
  }),
  pattern: z.string().optional().meta({
    description: 'Cron 表达式（与 everyMs 互斥）',
    example: '0 2 * * *'
  }),
  everyMs: nonNegInt('固定周期毫秒间隔（可选）', 86400000).optional(),
  tz: z.string().optional().meta({ description: '调度时区', example: 'Asia/Shanghai' }),
  iterationCount: nonNegInt('已触发次数', 12).optional(),
  limit: nonNegInt('最大触发次数限制', 100).optional(),
  endDate: z.string().optional().meta({
    description: '调度终止时间 ISO',
    example: '2027-01-01T00:00:00.000Z'
  }),
  refs: z.array(OpsQueueJobTargetRefSchema).meta({
    description: '模板数据白名单定位资源及安全回表名称列表'
  }),
  meta: z.array(OpsQueueJobMetaFieldSchema).meta({
    description: '模板数据白名单非敏感标量元数据'
  })
});
export type AdminOpsQueueSchedulerItem = z.infer<typeof AdminOpsQueueSchedulerItemSchema>;

export const GetAdminOpsQueueSchedulersResponseSchema = PaginationResponseSchema(
  AdminOpsQueueSchedulerItemSchema
);
export type GetAdminOpsQueueSchedulersResponse = z.infer<
  typeof GetAdminOpsQueueSchedulersResponseSchema
>;

/* ============================================================================
 * API: 分页查询后台任务历史异常事件流（ops_events, domain: 'queue'）
 * Route: GET /api/admin/ops/queue/events
 * Method: GET
 * Description: 按有界时间范围、队列名、级别、操作类型、错误分类及关键词分页检索后台任务异常事件，并返回分类计数汇总
 * Tags: ['Admin', 'Ops', 'Queue', 'Read']
 * ============================================================================ */

export const AdminOpsQueueEventCategoryCountSchema = z.object({
  category: OpsQueueErrorCategoryReadSchema,
  count: nonNegInt('该异常分类出现次数', 5)
});
export type AdminOpsQueueEventCategoryCount = z.infer<typeof AdminOpsQueueEventCategoryCountSchema>;

export const AdminOpsQueueEventItemSchema = z.object({
  id: z.string().meta({ description: '事件记录 ID', example: '68ad85a7463006c963799a10' }),
  createdAt: z.string().meta({
    description: '事件发生时间 ISO',
    example: '2026-12-30T07:55:12.000Z'
  }),
  level: OpsEventLevelReadSchema,
  operation: OpsQueueEventOperationReadSchema,
  category: OpsQueueErrorCategoryReadSchema,
  queueName: OpsQueueNameReadSchema.optional().meta({
    description: '所属队列名称（全局事件可缺省）',
    example: 'collectionUpdate'
  }),
  message: z.string().meta({
    description: '脱敏后的诊断异常说明',
    example: 'Collection update failed: write timeout'
  }),
  sourceType: OpsQueueRefTypeOptionalReadSchema.meta({
    description: '关联业务实体类型',
    example: 'collection'
  }),
  sourceId: z.string().optional().meta({
    description: '关联业务实体 ID',
    example: '68ad85a7463006c963799a05'
  }),
  sourceName: z.string().nullable().meta({
    description: '回表后的业务实体名称（缺失或已删除为 null）',
    example: '产品说明书.pdf'
  }),
  sourceDeleted: z.boolean().meta({
    description: '关联业务实体是否已删除',
    example: false
  }),
  teamId: z.string().optional().meta({
    description: '所属团队 ID',
    example: '68ad85a7463006c963799a01'
  }),
  teamName: z.string().nullable().meta({
    description: '回表后的团队名称（缺失为 null）',
    example: '核心研发团队'
  }),
  userId: z.string().optional().meta({
    description: '关联用户 ID',
    example: '68ad85a7463006c963799a02'
  }),
  userName: z.string().nullable().meta({
    description: '回表后的用户名（缺失为 null）',
    example: 'alice'
  }),
  jobId: z.string().optional().meta({
    description: '关联 BullMQ 任务 ID',
    example: 'collection-update-68ad85a7463006c963799a05'
  }),
  jobName: z.string().optional().meta({
    description: '任务名称',
    example: 'updateCollection'
  }),
  attemptsMade: nonNegInt('已执行尝试次数', 3).optional(),
  maxAttempts: nonNegInt('最大重试次数', 3).optional(),
  removeOnFail: z.boolean().optional().meta({
    description: '该失败任务是否被 BullMQ 立即从 Redis 清除',
    example: true
  }),
  durationMs: z.number().nonnegative().optional().meta({
    description: '任务执行耗时（ms）',
    example: 420
  }),
  errorCode: z.string().optional().meta({
    description: '结构化错误码',
    example: 'ETIMEDOUT'
  }),
  targetSummary: z.string().optional().meta({
    description: '白名单脱敏定位摘要',
    example: 'collectionId=68ad85a7463006c963799a05'
  }),
  traceId: z.string().optional().meta({
    description: '关联 OpenTelemetry Trace ID（用于下钻 SigNoz）',
    example: '4bf92f3577b34da6a3ce929d0e0e4736'
  })
});
export type AdminOpsQueueEventItem = z.infer<typeof AdminOpsQueueEventItemSchema>;

export const GetAdminOpsQueueEventsQuerySchema = createPaginationSchema({
  range: OpsEventTimeRangeSchema.default('24h').meta({
    description: '有界时间范围（最长 7 天），默认 24h',
    example: '24h'
  }),
  queueName: OpsQueueNameWriteSchema.optional().meta({
    description: '按队列名精确筛选',
    example: 'collectionUpdate'
  }),
  level: OpsEventLevelWriteSchema.optional().meta({
    description: '按事件级别筛选',
    example: 'error'
  }),
  operation: OpsQueueEventOperationWriteSchema.optional().meta({
    description: '按异常操作类型筛选',
    example: 'job_failed'
  }),
  category: OpsQueueErrorCategoryWriteSchema.optional().meta({
    description: '按异常错误分类筛选',
    example: 'job_transient_failed'
  }),
  keyword: z.string().trim().min(1).max(MAX_OPS_EVENT_KEYWORD_LENGTH).optional().meta({
    description: '关键词（匹配队列名、资源 ID 或异常摘要）',
    example: 'timeout'
  })
});
export type GetAdminOpsQueueEventsQueryInput = z.input<typeof GetAdminOpsQueueEventsQuerySchema>;
export type GetAdminOpsQueueEventsQuery = z.infer<typeof GetAdminOpsQueueEventsQuerySchema>;

export const GetAdminOpsQueueEventsResponseSchema = PaginationResponseSchema(
  AdminOpsQueueEventItemSchema
).extend({
  summaryByCategory: z.array(AdminOpsQueueEventCategoryCountSchema).meta({
    description: '当前筛选条件下（忽略 category 自身筛选）各异常分类计数汇总'
  })
});
export type GetAdminOpsQueueEventsResponse = z.infer<typeof GetAdminOpsQueueEventsResponseSchema>;
