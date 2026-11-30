import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import type { DbSession } from '../../types';

/** 存量 MongoDB 后台 TTL 兜底过期秒数（原样冻结，不改既有索引选项）。 */
export const TIMER_LOCK_MONGO_TTL_EXPIRE_AFTER_SECONDS = 5;
/** 单次分批清理过期定时锁的默认上限，防止缺省调用触发全表无界删除。 */
export const DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT = 500;

/**
 * 持久化必填日期归一化 Schema：
 * 仅接受有效 `Date` 或非空日期字符串，明确拒绝 `null`/`undefined`/空串/`NaN` 与非日期原始值，
 * 避免 `z.coerce.date()` 将 `null` 或 `''` 静默转为 Unix Epoch 掩盖损坏数据。
 */
const RequiredPersistedDateSchema = z.preprocess((value) => {
  if (value instanceof Date) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    return new Date(value);
  }
  return value;
}, z.date());

/** TimerLock 读路径归一化基准 Schema。 */
export const TimerLockDomainReadSchema = z.object({
  _id: EntityIdSchema,
  timerId: z.string().min(1),
  expiredTime: RequiredPersistedDateSchema
});
export type TimerLockDomainDTO = z.infer<typeof TimerLockDomainReadSchema>;

/** 抢占/创建定时锁写契约（允许 `expiredTime <= now` 边界，仅校验有效 `Date` 与非空 `timerId`）。 */
export const AcquireTimerLockWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  timerId: z.string().min(1),
  expiredTime: z.date(),
  /** 用于原子覆盖过期锁的参考当前时间；省略时使用调用时刻 `new Date()`。 */
  now: z.date().optional()
});
export type AcquireTimerLockWriteInput = z.input<typeof AcquireTimerLockWriteSchema>;

export type TimerLockRepository = {
  findById: (params: { id: string; tx?: DbSession }) => Promise<TimerLockDomainDTO | null>;
  findByTimerId: (params: {
    timerId: string;
    tx?: DbSession;
  }) => Promise<TimerLockDomainDTO | null>;
  /**
   * 原子尝试获取定时锁：
   * - 锁不存在时插入新记录并返回 DTO；
   * - 锁存在且已过期（`expiredTime <= now`）时原子覆盖 `expiredTime`（保留原 `_id`）并返回 DTO；
   * - 锁存在且未过期（`expiredTime > now`）时保持原记录不变并返回 `null`。
   */
  tryAcquire: (params: {
    data: AcquireTimerLockWriteInput;
    tx?: DbSession;
  }) => Promise<TimerLockDomainDTO | null>;
  deleteByTimerId: (params: { timerId: string; tx?: DbSession }) => Promise<number>;
  /** 按字面量后缀批量删除定时锁（用于清理指定 teamId 的告警/通知锁，`suffix` 为空时安全返回 `0`）。 */
  deleteByTimerIdSuffix: (params: { suffix: string; tx?: DbSession }) => Promise<number>;
  deleteExpiredBefore: (params: {
    /** 删除 `expiredTime <= before` 的过期锁记录；省略 `limit` 时默认按 `DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT`（500）分批删除。 */
    before: Date;
    limit?: number;
    tx?: DbSession;
  }) => Promise<number>;
};
