import z from 'zod';
import {
  OpsEventLevelReadSchema,
  OpsEventLevelWriteSchema,
  type OpsEventDomain,
  type OpsEventLevel
} from '@fastgpt/global/common/opsEvent/type';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import {
  OpsQueueErrorCategoryReadSchema,
  OpsQueueErrorCategoryWriteSchema,
  OpsQueueEventOperationReadSchema,
  OpsQueueEventOperationWriteSchema,
  OpsQueueRefTypeOptionalReadSchema,
  OpsQueueRefTypeWriteSchema
} from '@fastgpt/global/common/opsQueue/type';
import type {
  OpsQueueErrorCategory,
  OpsQueueEventOperation
} from '@fastgpt/global/common/opsQueue/constants';
import {
  SandboxErrorCategoryReadSchema,
  SandboxErrorCategoryWriteSchema,
  SandboxEventOperationReadSchema,
  SandboxEventOperationWriteSchema,
  SandboxSourceTypeOptionalReadSchema,
  SandboxSourceTypeWriteSchema,
  type SandboxErrorCategory,
  type SandboxEventOperation
} from '@fastgpt/global/core/ai/sandbox/type';
import {
  nullishToDefault,
  omitUndefinedFields,
  OptionalDisplayStringSchema,
  PersistedDateSchema
} from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 运维异常事件分页查询默认每页条数。 */
export const DEFAULT_OPS_EVENT_PAGE_SIZE = 20;
/** 单资源近期异常事件默认返回条数。 */
export const DEFAULT_OPS_EVENT_RECENT_LIMIT = 20;
/** 单资源近期异常事件最大返回条数。 */
export const MAX_OPS_EVENT_RECENT_LIMIT = 100;

const isSafeStageKey = (key: string): boolean =>
  key.length > 0 &&
  !key.startsWith('$') &&
  !key.includes('.') &&
  key !== '__proto__' &&
  key !== 'constructor' &&
  key !== 'prototype';

/**
 * Zod v4 的 `z.record` 可能静默跳过 JSON 解析产出的自有 `__proto__` 属性；
 * 在预校验入口显式遍历自有属性名，阻断原型污染与路径注入键。
 */
const hasSafeOwnStageKeys = (value: unknown): boolean => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  return Object.getOwnPropertyNames(value).every(isSafeStageKey);
};

const optionalNonNegativeInt = z.preprocess(
  (value) =>
    typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined,
  z.number().int().nonnegative().optional()
);

const optionalNonNegativeFiniteNumber = z.preprocess(
  (value) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined,
  z.number().nonnegative().optional()
);

const normalizeReadStages = (value: unknown): Record<string, number> | undefined => {
  if (!isPlainRecord(value) || value instanceof Date) return undefined;
  const normalized: Record<string, number> = {};
  for (const [key, rawMs] of Object.entries(value)) {
    if (isSafeStageKey(key) && typeof rawMs === 'number' && Number.isFinite(rawMs) && rawMs >= 0) {
      normalized[key] = rawMs;
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
};

const SandboxOpsEventStagesReadSchema = z.preprocess(
  normalizeReadStages,
  z.record(z.string(), z.number().nonnegative()).optional()
);

const SandboxOpsEventStageKeySchema = z
  .string()
  .min(1)
  .refine(isSafeStageKey, 'Invalid sandbox ops event stage key');

const SandboxOpsEventStagesWriteSchema = z
  .custom<Record<string, number>>(hasSafeOwnStageKeys, {
    message: 'Invalid sandbox ops event stage key'
  })
  .pipe(z.record(SandboxOpsEventStageKeySchema, z.number().nonnegative().finite()));

const SandboxOpsEventDetailFieldsReadSchema = z.object({
  phase: OptionalDisplayStringSchema,
  previousStatus: OptionalDisplayStringSchema,
  upstreamStatus: optionalNonNegativeInt,
  upstreamCode: OptionalDisplayStringSchema,
  instanceId: OptionalDisplayStringSchema,
  claimName: OptionalDisplayStringSchema,
  durationMs: optionalNonNegativeFiniteNumber,
  stages: SandboxOpsEventStagesReadSchema
});

/** Sandbox 域诊断明细读契约：宽容 `null`/缺省/非对象/脏数值，并剔除 `undefined` 键保持洁净对象形态。 */
export const SandboxOpsEventDetailReadSchema = z
  .preprocess(
    (value) => (isPlainRecord(value) && !(value instanceof Date) ? value : {}),
    SandboxOpsEventDetailFieldsReadSchema
  )
  .transform((value) => omitUndefinedFields(value));
export type SandboxOpsEventDetailDTO = z.infer<typeof SandboxOpsEventDetailReadSchema>;

/** Sandbox 域诊断明细严格写契约：要求有限非负耗时、非负整数状态码与安全 `stages` 键。 */
export const SandboxOpsEventDetailWriteSchema = z.object({
  phase: z.string().min(1).optional(),
  previousStatus: z.string().min(1).optional(),
  upstreamStatus: z.number().int().nonnegative().optional(),
  upstreamCode: z.string().min(1).optional(),
  instanceId: z.string().min(1).optional(),
  claimName: z.string().min(1).optional(),
  durationMs: z.number().nonnegative().finite().optional(),
  stages: SandboxOpsEventStagesWriteSchema.optional()
});

const optionalBoolean = z.preprocess(
  (value) => (typeof value === 'boolean' ? value : undefined),
  z.boolean().optional()
);

const QueueOpsEventDetailFieldsReadSchema = z.object({
  jobId: OptionalDisplayStringSchema,
  jobName: OptionalDisplayStringSchema,
  attemptsMade: optionalNonNegativeInt,
  maxAttempts: optionalNonNegativeInt,
  removeOnFail: optionalBoolean,
  durationMs: optionalNonNegativeFiniteNumber,
  errorCode: OptionalDisplayStringSchema,
  targetSummary: OptionalDisplayStringSchema
});

/** Queue 域诊断明细读契约：宽容 `null`/缺省/非对象/脏数值，并剔除 `undefined` 键保持洁净对象形态。 */
export const QueueOpsEventDetailReadSchema = z
  .preprocess(
    (value) => (isPlainRecord(value) && !(value instanceof Date) ? value : {}),
    QueueOpsEventDetailFieldsReadSchema
  )
  .transform((value) => omitUndefinedFields(value));
export type QueueOpsEventDetailDTO = z.infer<typeof QueueOpsEventDetailReadSchema>;

/** Queue 域诊断明细严格写契约：仅承载白名单非敏感任务诊断字段（严禁写入裸 job.data）。 */
export const QueueOpsEventDetailWriteSchema = z.object({
  jobId: z.string().min(1).optional(),
  jobName: z.string().min(1).optional(),
  attemptsMade: z.number().int().nonnegative().optional(),
  maxAttempts: z.number().int().nonnegative().optional(),
  removeOnFail: z.boolean().optional(),
  durationMs: z.number().nonnegative().finite().optional(),
  errorCode: z.string().min(1).optional(),
  targetSummary: z.string().min(1).optional()
});

const OpsEventBaseReadSchema = z.object({
  _id: EntityIdSchema,
  schemaVersion: nullishToDefault(z.number().int(), 1),
  createdAt: PersistedDateSchema,
  expireAt: PersistedDateSchema,
  level: OpsEventLevelReadSchema,
  resourceType: optionalNullToUndefined(z.string()),
  resourceId: optionalNullToUndefined(z.string()),
  sourceId: optionalNullToUndefined(z.string()),
  teamId: optionalNullToUndefined(z.string()),
  userId: optionalNullToUndefined(z.string()),
  message: nullishToDefault(z.string(), ''),
  traceId: optionalNullToUndefined(z.string())
});

/** Sandbox 域运维异常事件读模型契约。 */
export const SandboxOpsEventReadSchema = OpsEventBaseReadSchema.extend({
  domain: z.literal('sandbox'),
  operation: SandboxEventOperationReadSchema,
  category: SandboxErrorCategoryReadSchema,
  sourceType: SandboxSourceTypeOptionalReadSchema,
  detail: SandboxOpsEventDetailReadSchema
});

/** Queue 域运维异常事件读模型契约。 */
export const QueueOpsEventReadSchema = OpsEventBaseReadSchema.extend({
  domain: z.literal('queue'),
  operation: OpsQueueEventOperationReadSchema,
  category: OpsQueueErrorCategoryReadSchema,
  sourceType: OpsQueueRefTypeOptionalReadSchema,
  detail: QueueOpsEventDetailReadSchema
});

/**
 * 通用运维异常事件（`ops_events`）读模型判别联合契约（原 mandatory 契约保持 `sandbox` 域零破坏）：
 * - 持久化日期严格走 `PersistedDateSchema`，枚举字段采用 `fallbackEnum` / `optionalFallbackEnum` 安全兼容滚动升级；
 * - `schemaVersion` 缺省或为 `null` 时默认归约为 `1`。
 */
export const OpsEventReadSchema = z.discriminatedUnion('domain', [SandboxOpsEventReadSchema]);
export type OpsEventDTO = z.infer<typeof OpsEventReadSchema>;
export type OpsEventByDomainDTO<D extends OpsEventDomain = OpsEventDomain> = Extract<
  OpsEventDTO,
  { domain: D }
>;
export type SandboxOpsEventDTO = OpsEventByDomainDTO<'sandbox'>;
export type QueueOpsEventDTO = z.infer<typeof QueueOpsEventReadSchema>;

const CreateOpsEventBaseWriteSchema = z.object({
  createdAt: PersistedDateSchema.optional(),
  expireAt: PersistedDateSchema.optional(),
  level: OpsEventLevelWriteSchema,
  resourceType: z.string().min(1).optional(),
  resourceId: z.string().min(1).optional(),
  sourceId: z.string().min(1).optional(),
  teamId: z.string().min(1).optional(),
  userId: z.string().min(1).optional(),
  message: z.string().min(1),
  traceId: z.string().min(1).optional()
});

/** Sandbox 域运维异常事件严格写契约。 */
export const CreateSandboxOpsEventWriteSchema = CreateOpsEventBaseWriteSchema.extend({
  domain: z.literal('sandbox'),
  operation: SandboxEventOperationWriteSchema,
  category: SandboxErrorCategoryWriteSchema,
  sourceType: SandboxSourceTypeWriteSchema.optional(),
  detail: SandboxOpsEventDetailWriteSchema.default(() => ({}))
});

/** Queue 域运维异常事件严格写契约。 */
export const CreateQueueOpsEventWriteSchema = CreateOpsEventBaseWriteSchema.extend({
  domain: z.literal('queue'),
  operation: OpsQueueEventOperationWriteSchema,
  category: OpsQueueErrorCategoryWriteSchema,
  sourceType: OpsQueueRefTypeWriteSchema.optional(),
  detail: QueueOpsEventDetailWriteSchema.default(() => ({}))
});
export type CreateQueueOpsEventWriteInput = z.input<typeof CreateQueueOpsEventWriteSchema>;

/**
 * 通用运维异常事件（`ops_events`）严格写契约（原 mandatory 契约保持 `sandbox` 域零破坏）：
 * - `createdAt` 缺省时由写入边界填充当前时间，`expireAt` 缺省时按 7 天 TTL 自动推导；
 * - 归属与资源字段全部可选，便于孤儿对账与全局异常事件安全落库。
 */
export const CreateOpsEventWriteSchema = z.discriminatedUnion('domain', [
  CreateSandboxOpsEventWriteSchema
]);
export type CreateOpsEventWriteInput = z.input<typeof CreateOpsEventWriteSchema>;

/** 各运维事件业务域允许的操作类型映射（后续新增域时同步扩展）。 */
export type OpsEventDomainOperationMap = {
  sandbox: SandboxEventOperation;
};

/** 各运维事件业务域允许的低基数错误分类映射（后续新增域时同步扩展）。 */
export type OpsEventDomainCategoryMap = {
  sandbox: SandboxErrorCategory;
};

export type OpsEventCategoryCountDTO<D extends OpsEventDomain = OpsEventDomain> = {
  category: OpsEventDomainCategoryMap[D];
  count: number;
};

export type QueueOpsEventCategoryCountDTO = {
  category: OpsQueueErrorCategory;
  count: number;
};

export type FindOpsEventsPageInput<D extends OpsEventDomain = OpsEventDomain> = {
  domain: D;
  since: Date;
  level?: OpsEventLevel;
  operation?: OpsEventDomainOperationMap[D];
  category?: OpsEventDomainCategoryMap[D];
  teamId?: string;
  resourceId?: string;
  keyword?: string;
  /** 由上层按用户名解析出的候选用户/成员 ID 列表，纳入关键词精确匹配 `userId`。 */
  matchedUserIds?: readonly string[];
  offset: number;
  pageSize: number;
};

export type FindQueueOpsEventsPageInput = {
  since: Date;
  level?: OpsEventLevel;
  operation?: OpsQueueEventOperation;
  category?: OpsQueueErrorCategory;
  resourceId?: string;
  keyword?: string;
  offset: number;
  pageSize: number;
};

export type ListRecentOpsEventsByResourceInput<D extends OpsEventDomain = OpsEventDomain> = {
  domain: D;
  resourceId: string;
  limit?: number;
};

/** 通用运维异常事件（`ops_events`）领域仓储契约。 */
export type OpsEventRepository = {
  /** 单条写入运维异常事件（调用方自行做非阻塞与 fail-open 隔离）。 */
  create(params: { data: CreateOpsEventWriteInput } & DbWriteOptions): Promise<OpsEventDTO>;

  /** 统计指定业务域在时间下界以来的异常事件总数（直接命中 `fg_ops_evt_dom_ct_id` 索引，默认读从库）。 */
  countRecent(params: { domain: OpsEventDomain; since: Date } & DbReadOptions): Promise<number>;

  /**
   * 按业务域与有界时间范围分页检索运维异常事件（固定按 `createdAt: -1, _id: -1` 排序，默认读从库），
   * 并返回应用除 `category` 外其余全部筛选条件的 `summaryByCategory` 聚合计数。
   */
  findPage<D extends OpsEventDomain = OpsEventDomain>(
    params: FindOpsEventsPageInput<D> & DbReadOptions
  ): Promise<{
    total: number;
    list: OpsEventByDomainDTO<D>[];
    summaryByCategory: OpsEventCategoryCountDTO<D>[];
  }>;

  /** 按业务域与 `resourceId` 倒序返回单资源近期异常事件（命中 `fg_ops_evt_dom_res_ct_id`，默认 limit 20，默认读从库）。 */
  listRecentByResource<D extends OpsEventDomain = OpsEventDomain>(
    params: ListRecentOpsEventsByResourceInput<D> & DbReadOptions
  ): Promise<OpsEventByDomainDTO<D>[]>;

  /* ---- Queue 域可选扩展（Type 2，仅 MongoDB 实现，OceanBase 待独立适配 PR 补齐） ---- */
  /**
   * 单条写入 `queue` 域运维异常事件（`createdAt` 缺省填当前时间，`expireAt` 缺省按 7 天 TTL 推导）。
   * 主键冲突统一归类为 `DbUniqueConflictError`（`table: 'ops_events'` 并保留原 `cause`）；
   * 外方言或错误数据源事务统一拒绝并抛 `DbConfigurationError`；未实现时写入侧应告警一次并跳过。
   */
  createQueueEvent?: (
    params: { data: CreateQueueOpsEventWriteInput } & DbWriteOptions
  ) => Promise<QueueOpsEventDTO>;
  /**
   * 统计 `queue` 域自 `since` 起的异常事件总数（默认读从库，命中 `fg_ops_evt_dom_ct_id` 索引）。
   * 仅计入 `domain = 'queue'` 且 `createdAt >= since` 的记录，不含 `sandbox` 域；
   * 传递外方言或错误数据源事务时抛 `DbConfigurationError`。
   */
  countRecentQueueEvents?: (params: { since: Date } & DbReadOptions) => Promise<number>;
  /**
   * 按 `queue` 域与有界时间范围分页检索异常事件（固定按 `createdAt: -1, _id: -1` 排序，默认读从库）。
   * `summaryByCategory` 应用除 `category` 外其余全部筛选条件（按 `count DESC, category ASC` 排序），
   * 未知枚举值在读侧统一归并至 `unknown`；无匹配时返回 `{ total: 0, list: [], summaryByCategory: [] }`；
   * 传递外方言或错误数据源事务时抛 `DbConfigurationError`；调用方在能力缺失时应显式返回 501。
   */
  findQueueEventsPage?: (params: FindQueueOpsEventsPageInput & DbReadOptions) => Promise<{
    total: number;
    list: QueueOpsEventDTO[];
    summaryByCategory: QueueOpsEventCategoryCountDTO[];
  }>;
};
