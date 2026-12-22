import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

export const TMP_DATA_DEFAULT_QUERY_LIMIT = 100;
export const TMP_DATA_MAX_QUERY_LIMIT = 1000;

const FORBIDDEN_MATCH_FIELD_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

/** TmpData 读路径归一化基准 Schema（`_id` 兼容 ObjectId 与十六进制字符串，`data` 允许 `null`/对象/缺省）。 */
export const TmpDataReadSchema = z.object({
  _id: EntityIdSchema,
  dataId: z.string(),
  data: z.unknown().optional(),
  expireAt: PersistedDateSchema
});
export type TmpDataDTO = z.infer<typeof TmpDataReadSchema>;

export const CreateTmpDataWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  dataId: z.string().min(1),
  data: z.unknown().optional(),
  /** 临时记录有效时长（正有限毫秒，上限 `MAX_UTC_TIMESTAMP_OFFSET_MS`；超界在双引擎统一抛 `RangeError`）。 */
  ttlMs: z.number().finite().positive()
});
export type CreateTmpDataWriteInput = z.input<typeof CreateTmpDataWriteSchema>;

export const UpdateTmpDataIfActiveWriteSchema = z.object({
  dataId: z.string().min(1),
  data: z.unknown().optional(),
  /** 临时记录续期时长（正有限毫秒，上限 `MAX_UTC_TIMESTAMP_OFFSET_MS`；超界在双引擎统一抛 `RangeError`）。 */
  ttlMs: z.number().finite().positive()
});
export type UpdateTmpDataIfActiveWriteInput = z.input<typeof UpdateTmpDataIfActiveWriteSchema>;

export const IncrementTmpDataAttemptsWriteSchema = z.object({
  dataId: z.string().min(1),
  maxAttempts: z.number().int().positive()
});
export type IncrementTmpDataAttemptsWriteInput = z.input<
  typeof IncrementTmpDataAttemptsWriteSchema
>;

/** 严格限定 match 字段名为单段标识符，防止 `$` 操作符、点号路径注入及原型污染。 */
export const TmpDataFieldNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9_]+$/, 'TmpData match field must match /^[A-Za-z0-9_]+$/')
  .refine((field) => !FORBIDDEN_MATCH_FIELD_NAMES.has(field), 'Forbidden TmpData match field');

/** DB 无关的 TmpData `data.<field>` 匹配谓词，隔离底层查询操作符差异。 */
export const TmpDataFieldConditionSchema = z.union([
  z.object({
    op: z.literal('eq'),
    value: z
      .unknown()
      .refine((val) => val !== undefined, 'TmpData eq match value must not be undefined')
  }),
  z.object({
    op: z.literal('exists'),
    exists: z.boolean()
  })
]);
export type TmpDataFieldCondition = z.infer<typeof TmpDataFieldConditionSchema>;

export const TmpDataDataMatchSchema = z.record(TmpDataFieldNameSchema, TmpDataFieldConditionSchema);
export type TmpDataDataMatch = z.infer<typeof TmpDataDataMatchSchema>;

export type TmpDataUpdateIfActiveResult = {
  matchedCount: number;
  modifiedCount: number;
};

export type DeleteTmpDataByPrefixParams =
  | {
      prefix: string;
      maxRows?: undefined;
      tx?: DbSession;
    }
  | {
      prefix: string;
      maxRows: number;
      tx: DbSession;
    };

export type TmpDataRepository = {
  create: (params: { data: CreateTmpDataWriteInput; tx?: DbSession }) => Promise<TmpDataDTO>;
  /** 若 `dataId` 无活跃记录则创建或覆盖已过期记录并返回落库记录；仍处于有效期内返回 `null`。 */
  createIfInactive: (params: {
    data: CreateTmpDataWriteInput;
    tx?: DbSession;
  }) => Promise<TmpDataDTO | null>;
  upsert: (params: { data: CreateTmpDataWriteInput; tx?: DbSession }) => Promise<TmpDataDTO>;
  updateIfActive: (params: {
    data: UpdateTmpDataIfActiveWriteInput;
    tx?: DbSession;
  }) => Promise<TmpDataUpdateIfActiveResult>;
  findActiveByDataId: (params: {
    dataId: string;
    match?: TmpDataDataMatch;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<TmpDataDTO | null>;
  findActiveDataIds: (params: {
    dataIds: string[];
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<string[]>;
  deleteActiveByDataId: (params: {
    dataId: string;
    match?: TmpDataDataMatch;
    tx?: DbSession;
  }) => Promise<number>;
  /**
   * 按字面量前缀批量删除临时数据，返回实际删除条数；`prefix` 为空时安全返回 `0`。
   * 传入正安全整数 `maxRows` 时必须同时传入活跃 `tx`（否则在任何读写及空前缀短路前抛 `RangeError`）：
   * 累计删除行数超过预算时抛出 `DbBoundedDeleteBudgetError`（`code: 'DB_OPERATION_FAILED'`），
   * 交由外层事务整体回滚（零部分提交），避免单笔事务持锁或回滚量无界增长。
   */
  deleteByDataIdPrefix: (params: DeleteTmpDataByPrefixParams) => Promise<number>;
  incrementActiveAttempts: (params: {
    data: IncrementTmpDataAttemptsWriteInput;
    tx?: DbSession;
  }) => Promise<TmpDataDTO | null>;
};
