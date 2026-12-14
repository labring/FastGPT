import z from 'zod';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import {
  SandboxErrorCategoryReadSchema,
  SandboxErrorCategoryWriteSchema,
  SandboxEventLevelReadSchema,
  SandboxEventLevelWriteSchema,
  SandboxEventOperationReadSchema,
  SandboxEventOperationWriteSchema,
  SandboxSourceTypeOptionalReadSchema,
  SandboxSourceTypeSchema,
  type SandboxErrorCategory,
  type SandboxEventLevel,
  type SandboxEventOperation
} from '@fastgpt/global/core/ai/sandbox/type';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 异常事件分页查询默认每页条数。 */
export const DEFAULT_SANDBOX_EVENT_PAGE_SIZE = 20;
/** 单沙盒近期异常事件默认返回条数。 */
export const DEFAULT_SANDBOX_EVENT_RECENT_LIMIT = 20;
/** 单沙盒近期异常事件最大返回条数。 */
export const MAX_SANDBOX_EVENT_RECENT_LIMIT = 100;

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
    if (typeof rawMs === 'number' && Number.isFinite(rawMs) && rawMs >= 0) {
      normalized[key] = rawMs;
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
};

const SandboxEventStagesReadSchema = z.preprocess(
  normalizeReadStages,
  z.record(z.string(), z.number().nonnegative()).optional()
);

const SandboxEventStageKeySchema = z
  .string()
  .min(1)
  .refine(
    (key) =>
      !key.startsWith('$') &&
      !key.includes('.') &&
      key !== '__proto__' &&
      key !== 'constructor' &&
      key !== 'prototype',
    'Invalid sandbox event stage key'
  );

/**
 * Agent Sandbox 异常事件读模型契约（`agent_sandbox_events`，读宽写严）：
 * - 持久化日期严格走 `PersistedDateSchema`；
 * - 枚举字段复用全局 `*ReadSchema`（`fallbackEnum` / `optionalFallbackEnum`），跨版本未知枚举安全降级为 `'unknown'` / `undefined`；
 * - 归属与诊断可选字段宽容历史 `null`/缺省/脏数值，避免单条异常记录阻断整页列表。
 */
export const SandboxEventReadSchema = z.object({
  _id: EntityIdSchema,
  createdAt: PersistedDateSchema,
  expireAt: PersistedDateSchema,
  level: SandboxEventLevelReadSchema,
  operation: SandboxEventOperationReadSchema,
  phase: optionalNullToUndefined(z.string()),
  previousStatus: optionalNullToUndefined(z.string()),
  errorCategory: SandboxErrorCategoryReadSchema,
  upstreamStatus: optionalNonNegativeInt,
  upstreamCode: optionalNullToUndefined(z.string()),
  message: nullishToDefault(z.string(), ''),
  sandboxId: optionalNullToUndefined(z.string()),
  instanceId: optionalNullToUndefined(z.string()),
  claimName: optionalNullToUndefined(z.string()),
  sourceType: SandboxSourceTypeOptionalReadSchema,
  sourceId: optionalNullToUndefined(z.string()),
  teamId: optionalNullToUndefined(z.string()),
  userId: optionalNullToUndefined(z.string()),
  durationMs: optionalNonNegativeFiniteNumber,
  stages: SandboxEventStagesReadSchema,
  traceId: optionalNullToUndefined(z.string())
});
export type SandboxEventDTO = z.infer<typeof SandboxEventReadSchema>;

/**
 * Agent Sandbox 异常事件严格写契约：
 * - `createdAt` 缺省时由写入边界填充当前时间，`expireAt` 缺省时按 14 天 TTL 自动推导；
 * - 归属字段全部可选，便于孤儿对账与全局异常事件安全落库。
 */
export const CreateSandboxEventWriteSchema = z.object({
  createdAt: PersistedDateSchema.optional(),
  expireAt: PersistedDateSchema.optional(),
  level: SandboxEventLevelWriteSchema,
  operation: SandboxEventOperationWriteSchema,
  phase: z.string().min(1).optional(),
  previousStatus: z.string().min(1).optional(),
  errorCategory: SandboxErrorCategoryWriteSchema,
  upstreamStatus: z.number().int().nonnegative().optional(),
  upstreamCode: z.string().min(1).optional(),
  message: z.string().min(1),
  sandboxId: z.string().min(1).optional(),
  instanceId: z.string().min(1).optional(),
  claimName: z.string().min(1).optional(),
  sourceType: SandboxSourceTypeSchema.optional(),
  sourceId: z.string().min(1).optional(),
  teamId: z.string().min(1).optional(),
  userId: z.string().min(1).optional(),
  durationMs: z.number().nonnegative().finite().optional(),
  stages: z.record(SandboxEventStageKeySchema, z.number().nonnegative().finite()).optional(),
  traceId: z.string().min(1).optional()
});
export type CreateSandboxEventWriteInput = z.input<typeof CreateSandboxEventWriteSchema>;

export type SandboxEventCategoryCountDTO = {
  category: SandboxErrorCategory;
  count: number;
};

export type FindSandboxOpsEventsPageInput = {
  since: Date;
  level?: SandboxEventLevel;
  operation?: SandboxEventOperation;
  errorCategory?: SandboxErrorCategory;
  teamId?: string;
  sandboxId?: string;
  keyword?: string;
  /** 由上层按用户名解析出的候选用户/成员 ID 列表，纳入关键词 `$or` 精确匹配 `userId`。 */
  matchedUserIds?: readonly string[];
  offset: number;
  pageSize: number;
};

export type FindRecentSandboxEventsBySandboxIdInput = {
  sandboxId: string;
  limit?: number;
};

/** Agent Sandbox 异常事件（`agent_sandbox_events`）领域仓储契约。 */
export type SandboxEventRepository = {
  /** 单条写入沙盒异常事件（调用方自行做非阻塞与 fail-open 隔离）。 */
  create(params: { data: CreateSandboxEventWriteInput } & DbWriteOptions): Promise<SandboxEventDTO>;

  /** 统计指定时间下界以来的异常事件总数（直接命中 `fg_sandbox_evt_ct_id` 索引，默认读从库）。 */
  countRecent(params: { since: Date } & DbReadOptions): Promise<number>;

  /**
   * 按有界时间范围分页检索沙盒异常事件（固定按 `createdAt: -1, _id: -1` 排序，默认读从库），
   * 并返回应用除 `errorCategory` 外其余全部筛选条件的 `summaryByCategory` 聚合计数。
   */
  findOpsEventsPage(params: FindSandboxOpsEventsPageInput & DbReadOptions): Promise<{
    total: number;
    list: SandboxEventDTO[];
    summaryByCategory: SandboxEventCategoryCountDTO[];
  }>;

  /** 按 `createdAt: -1, _id: -1` 返回单个沙盒实例的近期异常事件（默认 limit 20，默认读从库）。 */
  findRecentBySandboxId(
    params: FindRecentSandboxEventsBySandboxIdInput & DbReadOptions
  ): Promise<SandboxEventDTO[]>;
};
