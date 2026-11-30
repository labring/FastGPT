import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import type { DbSession } from '../../types';

/** 计数限制窗口 TTL（30 天，单位：毫秒）。 */
export const COUNT_LIMIT_TTL_MS = 60 * 60 * 24 * 30 * 1000;
/** 单次分批清理过期计数限制记录的默认上限，防止缺省调用触发全表无界删除。 */
export const DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT = 500;

/**
 * 持久化必填日期校验 Schema：
 * 仅接受有效 BSON/JS `Date` 实例（与存量 Mongoose `Date` 定义及 30 天 TTL 索引一致），
 * 明确拒绝字符串日期、`null`、`undefined`、`NaN` 等异常表示。
 */
export const RequiredPersistedDateSchema = z
  .date()
  .refine((date) => !Number.isNaN(date.getTime()), { message: 'Invalid date' });

/** 写路径非空白字符串校验（仅约束新写入，保留原始字符不做隐式 trim）。 */
const NonBlankStringSchema = z
  .string()
  .refine((value) => value.trim().length > 0, { message: 'Must be a non-blank string' });

/** CountLimit 读路径归一化基准 Schema（宽出兼容历史旧写入的纯空白 key，仍拒绝空串）。 */
export const CountLimitDomainReadSchema = z.object({
  _id: EntityIdSchema,
  type: z.string().min(1),
  key: z.string().min(1),
  count: z.number().finite(),
  createTime: RequiredPersistedDateSchema
});
export type CountLimitDomainDTO = z.infer<typeof CountLimitDomainReadSchema>;

/** 原子增量/过期重置写契约（过期判定与窗口重置时间统一由数据库服务端时钟计算）。 */
export const TryIncrementCountLimitWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  type: NonBlankStringSchema,
  key: NonBlankStringSchema,
  delta: z.number().finite().positive(),
  maxCount: z.number().finite(),
  /** 计数窗口有效时长（正整数毫秒），当 `createTime <= dbNow - ttlMs` 时由数据库服务端时钟原地重置窗口。 */
  ttlMs: z.number().int().positive()
});
export type TryIncrementCountLimitWriteInput = z.input<typeof TryIncrementCountLimitWriteSchema>;

export type CountLimitRepository = {
  findById: (params: { id: string; tx?: DbSession }) => Promise<CountLimitDomainDTO | null>;
  findByTypeAndKey: (params: {
    type: string;
    key: string;
    /** 若提供，按数据库服务端时钟仅返回 `createTime > dbNow - ttlMs` 的未过期记录。 */
    ttlMs?: number;
    tx?: DbSession;
  }) => Promise<CountLimitDomainDTO | null>;
  findByKey: (params: {
    key: string;
    /** 若提供，按数据库服务端时钟仅返回 `createTime > dbNow - ttlMs` 的未过期记录。 */
    ttlMs?: number;
    tx?: DbSession;
  }) => Promise<CountLimitDomainDTO[]>;
  /**
   * 原子尝试递增计数限制（窗口过期判定与新窗口起点完全基于数据库服务端时钟）：
   * - `maxCount <= 0` 时直接返回 `null`；
   * - 记录已过期（`createTime <= dbNow - ttlMs`）时原地重置 `count = delta` 与 `createTime = dbNow`（保留原 `_id`）并返回 DTO；
   * - 活跃记录且 `count < maxCount` 时原子 `$inc: delta` 并返回更新后 DTO；
   * - 活跃记录且 `count >= maxCount` 时保持原记录不变并返回 `null`；
   * - 记录不存在时创建新记录（`createTime = dbNow`）并返回 DTO。
   */
  tryIncrement: (params: {
    data: TryIncrementCountLimitWriteInput;
    tx?: DbSession;
  }) => Promise<CountLimitDomainDTO | null>;
  deleteByKey: (params: { key: string; tx?: DbSession }) => Promise<number>;
  deleteExpiredBefore: (params?: {
    /** 删除 `createTime <= before` 的过期计数记录；省略 `before` 时按数据库服务端时钟 `dbNow - (ttlMs ?? COUNT_LIMIT_TTL_MS)` 判定；省略 `limit` 时默认按 `DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT`（500）分批删除。 */
    before?: Date;
    ttlMs?: number;
    limit?: number;
    tx?: DbSession;
  }) => Promise<number>;
};
