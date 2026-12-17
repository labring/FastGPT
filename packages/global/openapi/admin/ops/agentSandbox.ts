import z from 'zod';
import { MAX_OPS_EVENT_KEYWORD_LENGTH } from '../../../common/opsEvent/constants';
import {
  OpsEventLevelReadSchema,
  OpsEventLevelWriteSchema,
  OpsEventTimeRangeSchema
} from '../../../common/opsEvent/type';
import { BoolSchema } from '../../../common/zod';
import { fallbackEnum, strictEnum } from '../../../common/zod/enum';
import { createPaginationSchema, PaginationResponseSchema } from '../../api';
import { sandboxInstanceStatusList } from '../../../core/ai/sandbox/constants';
import {
  OpenSandboxRuntimeReadSchema,
  SandboxArchiveRunSchema,
  SandboxDiskUsageSnapshotSchema,
  SandboxErrorCategoryReadSchema,
  SandboxErrorCategoryWriteSchema,
  SandboxEventOperationReadSchema,
  SandboxEventOperationWriteSchema,
  SandboxInstanceStatusReadSchema,
  SandboxLimitSchema,
  SandboxMetricsSchema,
  SandboxOperationTypeReadSchema,
  SandboxRemoteStateReadSchema,
  SandboxSourceTypeOptionalReadSchema,
  SandboxSourceTypeReadSchema,
  SandboxSourceTypeWriteSchema,
  SandboxStableStatusReadSchema
} from '../../../core/ai/sandbox/type';

const nonNegInt = (description: string, example: number) =>
  z.number().int().nonnegative().meta({ description, example });

const SandboxIdInputSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .meta({ description: '逻辑沙盒 ID', example: 'app-0123456789abcdef' });

/* ============================================================================
 * API: 获取 Agent 沙盒运维总览
 * Route: GET /api/admin/ops/agentSandbox/overview
 * Method: GET
 * Description: 聚合统计 Agent 沙盒全局与团队配额水位、状态与异常计数、S3 归档占用、旧镜像实例数及 Top 占用团队
 * Tags: ['Admin', 'Ops', 'AgentSandbox', 'Read']
 * ============================================================================ */

export const AgentSandboxOpsTopTeamItemSchema = z.object({
  teamId: z.string().meta({ description: '团队 ID', example: '68ad85a7463006c963799a01' }),
  teamName: z
    .string()
    .nullable()
    .meta({ description: '团队名称（缺失为 null）', example: '核心研发' }),
  activeCount: nonNegInt('计入配额的活跃实例数', 8),
  totalCount: nonNegInt('该团队全部沙盒实例数', 24)
});
export type AgentSandboxOpsTopTeamItem = z.infer<typeof AgentSandboxOpsTopTeamItemSchema>;

export const AgentSandboxOpsEventCategoryCountSchema = z.object({
  category: SandboxErrorCategoryReadSchema,
  count: nonNegInt('该错误分类出现次数', 12)
});
export type AgentSandboxOpsEventCategoryCount = z.infer<
  typeof AgentSandboxOpsEventCategoryCountSchema
>;

export const GetAgentSandboxOpsOverviewResponseSchema = z.object({
  config: z
    .object({
      enabled: z.boolean().meta({ description: 'Agent 沙盒全局开关', example: true }),
      runtime: OpenSandboxRuntimeReadSchema,
      currentImage: z.string().meta({
        description: '当前默认容器镜像',
        example: 'registry.cn-hangzhou.aliyuncs.com/fastgpt/fastgpt-agent-sandbox:v0.5.0'
      })
    })
    .meta({ description: 'Agent 沙盒关键配置摘要' }),
  quota: z
    .object({
      activeCount: nonNegInt('全站活跃实例总数', 13),
      maxEditDebug: nonNegInt('全局活跃配额上限', 100),
      maxPerTeam: z
        .number()
        .int()
        .positive()
        .nullable()
        .meta({ description: '单团队活跃配额上限（null 不限）', example: 10 }),
      teamsAtLimitCount: nonNegInt('达到单团队上限的团队数', 1)
    })
    .meta({ description: '全局与团队配额水位' }),
  statusCounts: z
    .object({
      total: nonNegInt('实例总数', 129),
      running: nonNegInt('运行中实例数', 12),
      stopped: nonNegInt('已暂停实例数', 35),
      archived: nonNegInt('已归档实例数', 80),
      transitional: nonNegInt('过渡态实例总数', 2),
      errorCount: nonNegInt('异常或心跳超时过渡态实例数', 1)
    })
    .meta({ description: '生命周期状态分布' }),
  storage: z
    .object({
      totalArchiveSizeBytes: nonNegInt('S3 归档总压缩字节数', 536870912),
      warmVolumeCount: nonNegInt('持有持久卷实例数', 48)
    })
    .meta({ description: '持久卷与 S3 归档占用' }),
  outdatedImageCount: nonNegInt('旧镜像 running/stopped 实例数', 4),
  topTeams: z.array(AgentSandboxOpsTopTeamItemSchema).meta({ description: 'Top 活跃占用团队' }),
  recentEvents24hCount: nonNegInt('近 24 小时沙盒异常事件总数（日志库异常时降级返回 0）', 18)
});
export type GetAgentSandboxOpsOverviewResponse = z.infer<
  typeof GetAgentSandboxOpsOverviewResponseSchema
>;

/* ============================================================================
 * API: 分页查询 Agent 沙盒实例列表
 * Route: GET /api/admin/ops/agentSandbox/list
 * Method: GET
 * Description: 基于 Mongo v3 实例集合分页检索 Agent 沙盒，支持按状态、来源类型、团队、关键词、异常态与旧镜像筛选，并批量补充业务展示名称
 * Tags: ['Admin', 'Ops', 'AgentSandbox', 'Read']
 * ============================================================================ */

export const AgentSandboxOpsStatusFilterValues = [
  ...sandboxInstanceStatusList,
  'transitional'
] as const;

export const AgentSandboxOpsStatusFilterSchema = strictEnum(AgentSandboxOpsStatusFilterValues, {
  reason:
    '沙盒实例列表查询状态筛选入参强校验，拒绝非法状态值并由 parseApiInput 返回 400，避免静默放宽筛选范围'
}).meta({ description: '状态筛选（8 态或 transitional）', example: 'running' });
export type AgentSandboxOpsStatusFilter = z.infer<typeof AgentSandboxOpsStatusFilterSchema>;

export const GetAgentSandboxOpsListQuerySchema = createPaginationSchema({
  status: AgentSandboxOpsStatusFilterSchema.optional().meta({
    description: '生命周期状态筛选',
    example: 'running'
  }),
  sourceType: SandboxSourceTypeWriteSchema.optional().meta({
    description: '来源类型筛选',
    example: 'app'
  }),
  teamId: z.string().trim().min(1).max(64).optional().meta({
    description: '团队 ID 精确筛选',
    example: '68ad85a7463006c963799a01'
  }),
  keyword: z.string().trim().min(1).max(MAX_OPS_EVENT_KEYWORD_LENGTH).optional().meta({
    description: '关键词（sandboxId/sourceId/精确登录用户名）',
    example: 'app-a1b2c3d4'
  }),
  onlyError: BoolSchema.optional().meta({ description: '仅筛选异常过渡态实例', example: false }),
  onlyOutdatedImage: BoolSchema.optional().meta({ description: '仅筛选旧镜像实例', example: false })
});
export type GetAgentSandboxOpsListQueryInput = z.input<typeof GetAgentSandboxOpsListQuerySchema>;
export type GetAgentSandboxOpsListQuery = z.infer<typeof GetAgentSandboxOpsListQuerySchema>;

export const AgentSandboxOpsOperationSchema = z.object({
  type: SandboxOperationTypeReadSchema.meta({ description: '过渡态操作类型', example: 'archive' }),
  phase: z.string().meta({ description: '当前推进阶段', example: 'claimed' }),
  previousStatus: SandboxStableStatusReadSchema.optional().meta({
    description: '进入过渡态前的稳定状态',
    example: 'stopped'
  }),
  startedAt: z.string().meta({ description: '开始时间 ISO', example: '2026-11-30T01:00:00.000Z' }),
  heartbeatAt: z
    .string()
    .meta({ description: '心跳时间 ISO', example: '2026-11-30T01:00:30.000Z' }),
  failedAt: z
    .string()
    .optional()
    .meta({ description: '失败时间 ISO', example: '2026-11-30T01:01:00.000Z' }),
  retryAfter: z
    .string()
    .optional()
    .meta({ description: '最早恢复时间 ISO', example: '2026-11-30T01:01:00.000Z' }),
  error: z
    .string()
    .optional()
    .meta({ description: '脱敏错误诊断文本', example: 'IDE Agent /archive/pack failed (502)' }),
  isStale: z.boolean().meta({ description: '是否已超时或到达 retryAfter', example: false })
});
export type AgentSandboxOpsOperation = z.infer<typeof AgentSandboxOpsOperationSchema>;

export const AgentSandboxOpsArchiveSummarySchema = z.object({
  sizeBytes: nonNegInt('.tar.zst 压缩归档字节数', 10485760),
  archivedAt: z.string().meta({ description: '归档时间 ISO', example: '2026-11-28T12:00:00.000Z' }),
  objectKey: z.string().optional().meta({
    description: 'S3 归档对象键（仅详情返回）',
    example: 'sandbox/archive-v2/app-0123456789abcdef/a1b2c3d4e5f6.tar.zst'
  })
});
export type AgentSandboxOpsArchiveSummary = z.infer<typeof AgentSandboxOpsArchiveSummarySchema>;

export const AgentSandboxOpsInstanceItemSchema = z.object({
  sandboxId: z.string().meta({ description: '逻辑沙盒 ID', example: 'app-0123456789abcdef' }),
  instanceId: z
    .string()
    .optional()
    .meta({ description: '远端物理容器 ID', example: 'sbx-9f8e7d6c' }),
  sourceType: SandboxSourceTypeReadSchema.meta({ description: '业务来源类型', example: 'app' }),
  sourceId: z.string().meta({ description: '应用或技能 ID', example: '68ad85a7463006c963799a05' }),
  sourceName: z
    .string()
    .nullable()
    .meta({ description: '应用或技能名称', example: '数据分析助手' }),
  sourceDeleted: z.boolean().meta({ description: '源应用或技能是否已删除', example: false }),
  teamId: z
    .string()
    .optional()
    .meta({ description: '团队 ID', example: '68ad85a7463006c963799a01' }),
  teamName: z.string().nullable().meta({ description: '团队名称', example: '核心研发团队' }),
  userId: z.string().meta({ description: '逻辑用户标识', example: '68ad85a7463006c963799a02' }),
  userName: z.string().nullable().meta({ description: '系统用户名', example: 'alice' }),
  status: SandboxInstanceStatusReadSchema.meta({ description: '生命周期状态', example: 'running' }),
  image: z.string().optional().meta({
    description: '实例容器镜像',
    example: 'registry.cn-hangzhou.aliyuncs.com/fastgpt/fastgpt-agent-sandbox:v0.5.0'
  }),
  isOutdatedImage: z.boolean().meta({ description: '是否旧镜像', example: false }),
  limit: SandboxLimitSchema.optional().meta({ description: '实例资源配额' }),
  claimName: z.string().optional().meta({
    description: '持久卷 claimName',
    example: 'fastgpt-session-app-0123456789abcdef-0'
  }),
  mountPath: z.string().optional().meta({ description: '挂载路径', example: '/home/sandbox' }),
  archive: AgentSandboxOpsArchiveSummarySchema.optional().meta({ description: 'S3 归档元数据' }),
  operation: AgentSandboxOpsOperationSchema.optional().meta({ description: '过渡态操作诊断信息' }),
  lastActiveAt: z
    .string()
    .meta({ description: '最近活跃时间 ISO', example: '2026-11-30T01:30:00.000Z' }),
  createdAt: z.string().meta({ description: '创建时间 ISO', example: '2026-11-25T08:00:00.000Z' })
});
export type AgentSandboxOpsInstanceItem = z.infer<typeof AgentSandboxOpsInstanceItemSchema>;

export const GetAgentSandboxOpsListResponseSchema = PaginationResponseSchema(
  AgentSandboxOpsInstanceItemSchema
);
export type GetAgentSandboxOpsListResponse = z.infer<typeof GetAgentSandboxOpsListResponseSchema>;

/* ============================================================================
 * API: 分页查询 Agent 沙盒异常事件列表
 * Route: GET /api/admin/ops/agentSandbox/events
 * Method: GET
 * Description: 按有界时间范围与级别、操作类型、错误分类、团队、沙盒 ID 及关键词分页检索沙盒异常事件，并返回分类计数汇总
 * Tags: ['Admin', 'Ops', 'AgentSandbox', 'Read']
 * ============================================================================ */

export const AgentSandboxOpsEventItemSchema = z.object({
  id: z.string().meta({ description: '事件记录 ID', example: '68ad85a7463006c963799a10' }),
  createdAt: z.string().meta({
    description: '事件发生时间 ISO',
    example: '2026-11-30T01:30:00.000Z'
  }),
  level: OpsEventLevelReadSchema,
  operation: SandboxEventOperationReadSchema,
  phase: z.string().optional().meta({
    description: '发生异常时的生命周期阶段',
    example: 'volumeAssigned'
  }),
  previousStatus: z.string().optional().meta({
    description: '操作前的实例状态',
    example: 'stopped'
  }),
  errorCategory: SandboxErrorCategoryReadSchema,
  upstreamStatus: z.number().int().nonnegative().optional().meta({
    description: '上游服务 HTTP 状态码',
    example: 504
  }),
  upstreamCode: z.string().optional().meta({
    description: '上游错误码',
    example: 'KUBERNETES::POD_READY_TIMEOUT'
  }),
  message: z.string().meta({
    description: '脱敏后的诊断错误说明',
    example: 'Failed to create sandbox: KUBERNETES::POD_READY_TIMEOUT'
  }),
  sandboxId: z.string().optional().meta({
    description: '逻辑沙盒 ID（孤儿或全局事件可能缺失）',
    example: 'app-0123456789abcdef'
  }),
  instanceId: z.string().optional().meta({
    description: '远端物理容器 ID',
    example: 'sbx-9f8e7d6c'
  }),
  claimName: z.string().optional().meta({
    description: '持久卷 claimName',
    example: 'fastgpt-session-app-0123456789abcdef-0'
  }),
  sourceType: SandboxSourceTypeOptionalReadSchema.meta({
    description: '业务来源类型（全局、孤儿或跨版本未知来源可能缺失）',
    example: 'app'
  }),
  sourceId: z.string().optional().meta({
    description: '应用或技能 ID',
    example: '68ad85a7463006c963799a05'
  }),
  sourceName: z.string().nullable().meta({
    description: '应用或技能名称（缺失或已删除时为 null）',
    example: '数据分析助手'
  }),
  sourceDeleted: z.boolean().meta({
    description: '源应用或技能是否已删除（无 sourceId 时为 false）',
    example: false
  }),
  teamId: z.string().optional().meta({
    description: '团队 ID',
    example: '68ad85a7463006c963799a01'
  }),
  teamName: z.string().nullable().meta({
    description: '团队名称（缺失为 null）',
    example: '核心研发团队'
  }),
  userId: z.string().optional().meta({
    description: '逻辑用户标识',
    example: '68ad85a7463006c963799a02'
  }),
  userName: z.string().nullable().meta({
    description: '系统用户名（缺失为 null）',
    example: 'alice'
  }),
  durationMs: z.number().nonnegative().optional().meta({
    description: '本次操作总耗时（ms）',
    example: 120450
  }),
  stages: z
    .record(z.string(), z.number().nonnegative())
    .optional()
    .meta({
      description: '关键阶段耗时拆解（ms）',
      example: { ensure_volume: 180, provider_ensure: 120120 }
    }),
  traceId: z.string().optional().meta({
    description: '关联 OpenTelemetry Trace ID',
    example: '4bf92f3577b34da6a3ce929d0e0e4736'
  })
});
export type AgentSandboxOpsEventItem = z.infer<typeof AgentSandboxOpsEventItemSchema>;

export const GetAgentSandboxOpsEventsQuerySchema = createPaginationSchema({
  range: OpsEventTimeRangeSchema.default('24h').meta({
    description: '查询时间范围（最长 7 天），默认 24h',
    example: '24h'
  }),
  level: OpsEventLevelWriteSchema.optional().meta({
    description: '事件级别筛选',
    example: 'error'
  }),
  operation: SandboxEventOperationWriteSchema.optional().meta({
    description: '触发异常的操作类型筛选',
    example: 'provision'
  }),
  errorCategory: SandboxErrorCategoryWriteSchema.optional().meta({
    description: '错误分类筛选',
    example: 'pod_ready_timeout'
  }),
  teamId: z.string().trim().min(1).max(64).optional().meta({
    description: '团队 ID 精确筛选',
    example: '68ad85a7463006c963799a01'
  }),
  sandboxId: SandboxIdInputSchema.optional(),
  keyword: z.string().trim().min(1).max(MAX_OPS_EVENT_KEYWORD_LENGTH).optional().meta({
    description: '关键词（sandboxId/sourceId/精确登录用户名/message）',
    example: 'POD_READY_TIMEOUT'
  })
});
export type GetAgentSandboxOpsEventsQueryInput = z.input<
  typeof GetAgentSandboxOpsEventsQuerySchema
>;
export type GetAgentSandboxOpsEventsQuery = z.infer<typeof GetAgentSandboxOpsEventsQuerySchema>;

export const GetAgentSandboxOpsEventsResponseSchema = PaginationResponseSchema(
  AgentSandboxOpsEventItemSchema
).extend({
  summaryByCategory: z.array(AgentSandboxOpsEventCategoryCountSchema).meta({
    description: '当前筛选条件下（忽略 errorCategory 自身筛选）各错误分类计数汇总'
  })
});
export type GetAgentSandboxOpsEventsResponse = z.infer<
  typeof GetAgentSandboxOpsEventsResponseSchema
>;

/* ============================================================================
 * API: 获取单个 Agent 沙盒实例详情与实时探针
 * Route: GET /api/admin/ops/agentSandbox/detail
 * Method: GET
 * Description: 获取单个沙盒完整元数据，并按需并发探测远端容器状态、实时 CPU/内存指标、磁盘用量与持久卷状态
 * Tags: ['Admin', 'Ops', 'AgentSandbox', 'Read']
 * ============================================================================ */

export const GetAgentSandboxOpsDetailQuerySchema = z.object({ sandboxId: SandboxIdInputSchema });
export type GetAgentSandboxOpsDetailQuery = z.infer<typeof GetAgentSandboxOpsDetailQuerySchema>;

const AgentSandboxProbeStatusValues = ['ok', 'skipped', 'error'] as const;
/** 单路探针结果状态读契约（跨版本未知状态安全回退为 `'unknown'`）。 */
export const AgentSandboxProbeStatusReadSchema = fallbackEnum(AgentSandboxProbeStatusValues).meta({
  description: '单路探针结果状态',
  example: 'ok'
});
export type AgentSandboxProbeStatus = (typeof AgentSandboxProbeStatusValues)[number];
export type AgentSandboxProbeStatusRead = z.infer<typeof AgentSandboxProbeStatusReadSchema>;

const createProbeResultSchema = <T extends z.ZodTypeAny>(dataSchema: T, description: string) =>
  z
    .object({
      status: AgentSandboxProbeStatusReadSchema,
      data: dataSchema.optional(),
      error: z.string().optional().meta({ description: '脱敏错误说明', example: 'Probe timed out' })
    })
    .meta({ description });

export const AgentSandboxRemoteInfoProbeDataSchema = z.object({
  exists: z.boolean().meta({ description: '远端容器是否存在', example: true }),
  id: z.string().optional().meta({ description: '远端物理容器 ID', example: 'sbx-9f8e7d6c' }),
  state: SandboxRemoteStateReadSchema.meta({ description: '远端规范化状态', example: 'Running' }),
  reason: z.string().optional().meta({ description: '状态原因码', example: 'Ready' }),
  message: z.string().optional().meta({ description: '状态附加说明', example: 'Running' }),
  image: z.string().optional().meta({
    description: '远端运行镜像',
    example: 'registry.cn-hangzhou.aliyuncs.com/fastgpt/fastgpt-agent-sandbox:v0.5.0'
  }),
  drifted: z.boolean().meta({ description: 'Mongo 与远端状态是否漂移', example: false })
});
export type AgentSandboxRemoteInfoProbeData = z.infer<typeof AgentSandboxRemoteInfoProbeDataSchema>;

export const AgentSandboxVolumeProbeDataSchema = z.object({
  claimName: z.string().meta({
    description: '持久卷名称',
    example: 'fastgpt-session-app-0123456789abcdef-0'
  }),
  exists: z.boolean().meta({ description: '持久卷是否存在', example: true })
});
export type AgentSandboxVolumeProbeData = z.infer<typeof AgentSandboxVolumeProbeDataSchema>;

export const AgentSandboxOpsDetailProbesSchema = z
  .object({
    remote: createProbeResultSchema(AgentSandboxRemoteInfoProbeDataSchema, '远端容器探针'),
    metrics: createProbeResultSchema(SandboxMetricsSchema, 'execd CPU/内存指标探针'),
    diskUsage: createProbeResultSchema(SandboxDiskUsageSnapshotSchema, '磁盘用量探针'),
    volume: createProbeResultSchema(AgentSandboxVolumeProbeDataSchema, '持久卷存在性探针')
  })
  .meta({ description: '四路独立实时探针结果' });
export type AgentSandboxOpsDetailProbes = z.infer<typeof AgentSandboxOpsDetailProbesSchema>;

export const GetAgentSandboxOpsDetailResponseSchema = z.object({
  instance: AgentSandboxOpsInstanceItemSchema.nullable().meta({
    description: '实例元数据（未激活或已回收时为 null）'
  }),
  probes: AgentSandboxOpsDetailProbesSchema.nullable().meta({
    description: '四路独立实时探针结果（实例不存在时为 null）'
  }),
  recentEvents: z.array(AgentSandboxOpsEventItemSchema).meta({
    description: '该沙盒近期异常事件列表（按时间倒序）'
  })
});
export type GetAgentSandboxOpsDetailResponse = z.infer<
  typeof GetAgentSandboxOpsDetailResponseSchema
>;

/* ============================================================================
 * API: 对单个 Agent 沙盒执行安全生命周期管控动作
 * Route: POST /api/admin/ops/agentSandbox/action
 * Method: POST
 * Description: 通过既有状态机与分布式租约执行单实例暂停（stop）或彻底删除（delete）
 * Tags: ['Admin', 'Ops', 'AgentSandbox', 'Write']
 * ============================================================================ */

export const AgentSandboxOpsActionTypeSchema = strictEnum(['stop', 'delete'], {
  reason: '运维单实例同步管控动作（stop/delete）为高危写操作，必须拒绝非法动作并返回 400'
}).meta({ description: '同步管控动作（暂停或删除）', example: 'stop' });
export type AgentSandboxOpsActionType = z.infer<typeof AgentSandboxOpsActionTypeSchema>;

/** 运维管控动作执行结果读契约（跨版本未知 outcome 安全回退为 `'unknown'`，避免前端误判为已完成并关闭抽屉）。 */
export const AgentSandboxOpsActionOutcomeReadSchema = fallbackEnum(['completed', 'skipped']).meta({
  description: '执行结果（completed/skipped，跨版本未知结果降级为 unknown）',
  example: 'completed'
});
export type AgentSandboxOpsActionOutcomeRead = z.infer<
  typeof AgentSandboxOpsActionOutcomeReadSchema
>;

export const AgentSandboxOpsActionBodySchema = z.object({
  sandboxId: SandboxIdInputSchema,
  action: AgentSandboxOpsActionTypeSchema
});
export type AgentSandboxOpsActionBody = z.infer<typeof AgentSandboxOpsActionBodySchema>;

export const AgentSandboxOpsActionResponseSchema = z.object({
  sandboxId: z.string().meta({ description: '目标逻辑沙盒 ID', example: 'app-0123456789abcdef' }),
  action: AgentSandboxOpsActionTypeSchema,
  outcome: AgentSandboxOpsActionOutcomeReadSchema,
  status: SandboxInstanceStatusReadSchema.optional().meta({
    description: '操作后权威状态（删除成功时省略）',
    example: 'stopped'
  }),
  reason: z.string().optional().meta({ description: '跳过原因', example: 'Sandbox lease is held' })
});
export type AgentSandboxOpsActionResponse = z.infer<typeof AgentSandboxOpsActionResponseSchema>;

/* ============================================================================
 * API: 异步派发 Agent 沙盒冷归档（单实例或批量）
 * Route: POST /api/admin/ops/agentSandbox/archive
 * Method: POST
 * Description: 统一通过分布式租约在后台异步派发单实例或批量冷归档任务，并返回权威运行快照
 * Tags: ['Admin', 'Ops', 'AgentSandbox', 'Write']
 * ============================================================================ */

export const AgentSandboxOpsArchiveBodySchema = z.discriminatedUnion('scope', [
  z
    .object({
      scope: z.literal('instance').meta({ description: '单实例范围', example: 'instance' }),
      sandboxId: SandboxIdInputSchema
    })
    .meta({ description: '单实例冷归档参数' }),
  z
    .object({
      scope: z.literal('batch').meta({ description: '批量范围', example: 'batch' }),
      includeRunning: z.boolean().meta({ description: '是否包含运行中实例', example: false })
    })
    .meta({ description: '批量冷归档参数' })
]);
export type AgentSandboxOpsArchiveBody = z.infer<typeof AgentSandboxOpsArchiveBodySchema>;

export const AgentSandboxOpsArchiveResponseSchema = z.discriminatedUnion('outcome', [
  z
    .object({
      outcome: z.literal('dispatched').meta({ description: '已异步派发', example: 'dispatched' }),
      run: SandboxArchiveRunSchema.meta({ description: '初始运行快照' })
    })
    .meta({ description: '派发成功响应' }),
  z
    .object({
      outcome: z.literal('empty').meta({ description: '无符合条件的实例', example: 'empty' })
    })
    .meta({ description: '无匹配候选响应' }),
  z
    .object({
      outcome: z.literal('busy').meta({ description: '归档租约已被占用', example: 'busy' })
    })
    .meta({ description: '租约占用响应' })
]);
export type AgentSandboxOpsArchiveResponse = z.infer<typeof AgentSandboxOpsArchiveResponseSchema>;

/* ============================================================================
 * API: 查询 Agent 沙盒异步冷归档运行进度与终态
 * Route: GET /api/admin/ops/agentSandbox/archiveRun
 * Method: GET
 * Description: 按 runId 读取服务端权威异步归档运行快照；未知、已过期或执行进程异常中断时返回 404
 * Tags: ['Admin', 'Ops', 'AgentSandbox', 'Read']
 * ============================================================================ */

export const GetAgentSandboxOpsArchiveRunQuerySchema = z.object({
  runId: z.string().trim().min(1).max(128).meta({
    description: '异步归档任务 ID',
    example: '8c89c9e2-71c8-4c11-8e62-75d5bc39f6e1'
  })
});
export type GetAgentSandboxOpsArchiveRunQuery = z.infer<
  typeof GetAgentSandboxOpsArchiveRunQuerySchema
>;
