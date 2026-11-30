import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import type { DbSession } from '../../types';

/** 存量 MongoDB 后台 TTL 兜底过期秒数（30 天，原样冻结不改既有索引选项）。 */
export const COUNT_LIMIT_TTL_SECONDS = 60 * 60 * 24 * 30;
/** 计数限制窗口 TTL（30 天，单位：毫秒）。 */
export const COUNT_LIMIT_TTL_MS = COUNT_LIMIT_TTL_SECONDS * 1000;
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

/** 非空白字符串校验（保留原始字符不做隐式 trim，统一读/写/删对纯空白标识的判定口径）。 */
const NonBlankStringSchema = z
  .string()
  .refine((value) => value.trim().length > 0, { message: 'Must be a non-blank string' });

/** CountLimit 读路径归一化基准 Schema。 */
export const CountLimitDomainReadSchema = z.object({
  _id: EntityIdSchema,
  type: NonBlankStringSchema,
  key: NonBlankStringSchema,
  count: z.number().finite(),
  createTime: RequiredPersistedDateSchema
});
export type CountLimitDomainDTO = z.infer<typeof CountLimitDomainReadSchema>;

/** 原子增量/过期重置写契约。 */
export const TryIncrementCountLimitWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  type: NonBlankStringSchema,
  key: NonBlankStringSchema,
  delta: z.number().finite().positive(),
  maxCount: z.number().finite(),
  /** 用于创建或重置过期窗口的参考当前时间；省略时使用调用时刻 `new Date()`。 */
  now: RequiredPersistedDateSchema.optional(),
  /** 窗口过期截止时间：当持久化记录 `createTime <= expiredBefore` 时视为已过期并原地重置。 */
  expiredBefore: RequiredPersistedDateSchema
});
export type TryIncrementCountLimitWriteInput = z.input<typeof TryIncrementCountLimitWriteSchema>;

export type CountLimitRepository = {
  findById: (params: { id: string; tx?: DbSession }) => Promise<CountLimitDomainDTO | null>;
  findByTypeAndKey: (params: {
    type: string;
    key: string;
    /** 若提供，仅返回 `createTime > minCreateTime` 的未过期记录。 */
    minCreateTime?: Date;
    tx?: DbSession;
  }) => Promise<CountLimitDomainDTO | null>;
  findByKey: (params: {
    key: string;
    /** 若提供，仅返回 `createTime > minCreateTime` 的未过期记录。 */
    minCreateTime?: Date;
    tx?: DbSession;
  }) => Promise<CountLimitDomainDTO[]>;
  /**
   * 原子尝试递增计数限制：
   * - `maxCount <= 0` 时直接返回 `null`；
   * - 记录已过期（`createTime <= expiredBefore`）时原地重置 `count = delta` 与 `createTime = now`（保留原 `_id`）并返回 DTO；
   * - 活跃记录且 `count < maxCount` 时原子 `$inc: delta` 并返回更新后 DTO；
   * - 活跃记录且 `count >= maxCount` 时保持原记录不变并返回 `null`；
   * - 记录不存在时创建新记录并返回 DTO。
   */
  tryIncrement: (params: {
    data: TryIncrementCountLimitWriteInput;
    tx?: DbSession;
  }) => Promise<CountLimitDomainDTO | null>;
  deleteByKey: (params: { key: string; tx?: DbSession }) => Promise<number>;
  deleteExpiredBefore: (params: {
    /** 删除 `createTime <= before` 的过期计数记录；省略 `limit` 时默认按 `DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT`（500）分批删除。 */
    before: Date;
    limit?: number;
    tx?: DbSession;
  }) => Promise<number>;
};
