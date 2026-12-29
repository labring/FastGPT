import z from 'zod';
import {
  EntityIdSchema,
  EntityIdStringSchema,
  type EntityId
} from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import {
  EvaluationStatusReadSchema,
  EvaluationStatusWriteSchema
} from '@fastgpt/global/core/app/evaluation/type';
import { EvaluationStatusEnum } from '@fastgpt/global/core/app/evaluation/constants';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

/** 评测项默认最大重试次数。 */
export const DEFAULT_EVAL_ITEM_RETRY = 3;
/** 评测项原子抢占默认租约有效期（10 分钟）。 */
export const DEFAULT_EVAL_ITEM_CLAIM_LEASE_MS = 10 * 60 * 1000;
/** 评测项分页列表默认每页条数。 */
export const DEFAULT_EVAL_ITEM_PAGE_LIMIT = 20;
/** 评测项分页列表最大单页条数上限。 */
export const MAX_EVAL_ITEM_PAGE_LIMIT = 500;
/** 评测项导出 keyset 分批默认条数。 */
export const DEFAULT_EVAL_ITEM_EXPORT_BATCH_LIMIT = 500;
/** 评测项导出 keyset 分批最大条数上限。 */
export const MAX_EVAL_ITEM_EXPORT_BATCH_LIMIT = 1000;

/** 列表读路径状态归一化：保留历史缺省/null 归约 queuing 的兼容，跨版本未知数值回退为 `undefined` 避免列表丢行或误判。 */
const EvalItemListStatusReadSchema = z.preprocess(
  (value) => (value === null || value === undefined ? EvaluationStatusEnum.queuing : value),
  EvaluationStatusReadSchema
);

/**
 * EvalItem 读路径归一化基准 Schema（读宽写严，兼容历史缺省或为 null 的可选字段）。
 */
export const EvalItemReadSchema = z.object({
  _id: EntityIdSchema,
  evalId: EntityIdSchema,
  question: z.string(),
  expectedResponse: z.string(),
  history: optionalNullToUndefined(z.string()),
  globalVariables: optionalNullToUndefined(z.record(z.string(), z.unknown())),
  response: optionalNullToUndefined(z.string()),
  responseTime: optionalNullToUndefined(PersistedDateSchema),
  status: nullishToDefault(EvaluationStatusWriteSchema, EvaluationStatusEnum.queuing),
  retry: nullishToDefault(z.number(), DEFAULT_EVAL_ITEM_RETRY),
  finishTime: optionalNullToUndefined(PersistedDateSchema),
  accuracy: optionalNullToUndefined(z.number()),
  relevance: optionalNullToUndefined(z.number()),
  semanticAccuracy: optionalNullToUndefined(z.number()),
  score: optionalNullToUndefined(z.number()),
  errorMessage: optionalNullToUndefined(z.string())
});
export type EvalItemDTO = z.infer<typeof EvalItemReadSchema>;

/** 列表分页接口使用的 EvalItem 窄读取 DTO（省略 `history`、`responseTime`、`finishTime`）。 */
export const EvalItemListItemReadSchema = EvalItemReadSchema.pick({
  _id: true,
  evalId: true,
  retry: true,
  question: true,
  expectedResponse: true,
  response: true,
  globalVariables: true,
  errorMessage: true,
  accuracy: true,
  relevance: true,
  semanticAccuracy: true,
  score: true
}).extend({
  status: EvalItemListStatusReadSchema
});
export type EvalItemListItemDTO = z.infer<typeof EvalItemListItemReadSchema>;

/** 导出 CSV/XLSX 使用的 EvalItem 窄读取 DTO（与列表一致容错未知数字状态，避免列表可见但导出丢行）。 */
export const EvalItemExportReadSchema = EvalItemReadSchema.pick({
  _id: true,
  question: true,
  expectedResponse: true,
  globalVariables: true,
  response: true,
  score: true,
  errorMessage: true
}).extend({
  status: EvalItemListStatusReadSchema
});
export type EvalItemExportDTO = z.infer<typeof EvalItemExportReadSchema>;

export type EvalItemExportBatchResult = {
  items: EvalItemExportDTO[];
  nextCursor?: EntityId;
};

/** 评测任务维度汇总统计 DTO。 */
export const EvalItemStatsReadSchema = z.object({
  _id: EntityIdSchema,
  totalCount: z.number(),
  completedCount: z.number(),
  errorCount: z.number(),
  avgScore: optionalNullToUndefined(z.number())
});
export type EvalItemStatsDTO = z.infer<typeof EvalItemStatsReadSchema>;

/** 已完成有效项平均分聚合读取 DTO。 */
export const EvalItemCompletedAverageReadSchema = z.object({
  avgScore: z.number().finite()
});

/** 批量创建评测项单条严格写契约。 */
export const CreateEvalItemWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  evalId: EntityIdStringSchema,
  question: z.string(),
  expectedResponse: z.string(),
  history: z.string().optional(),
  globalVariables: z.record(z.string(), z.unknown()).optional(),
  status: EvaluationStatusWriteSchema.optional(),
  retry: z.number().int().nonnegative().optional(),
  response: z.string().optional(),
  responseTime: PersistedDateSchema.optional(),
  finishTime: PersistedDateSchema.optional(),
  accuracy: z.number().finite().optional(),
  relevance: z.number().finite().optional(),
  semanticAccuracy: z.number().finite().optional(),
  score: z.number().finite().optional(),
  errorMessage: z.string().optional()
});
export type CreateEvalItemWriteInput = z.input<typeof CreateEvalItemWriteSchema>;

/** 原子抢占下一个可执行评测项的判别结果。 */
export type ClaimEvalItemResult =
  | { status: 'claimed'; item: EvalItemDTO; claimToken: string }
  | { status: 'corrupted'; itemId: EntityId; claimToken: string; errorMessage: string }
  | { status: 'leased'; retryAfterMs: number }
  | { status: 'empty' };

/** 保存应用生成回答的写契约。 */
export const SaveEvalItemResponseWriteSchema = z.object({
  id: EntityIdStringSchema,
  claimToken: z.string().min(1),
  response: z.string(),
  responseTime: PersistedDateSchema.optional()
});
export type SaveEvalItemResponseWriteInput = z.input<typeof SaveEvalItemResponseWriteSchema>;

/** 完成评测项并落盘评分的写契约。 */
export const CompleteEvalItemWriteSchema = z.object({
  id: EntityIdStringSchema,
  claimToken: z.string().min(1),
  accuracy: z.number().finite().optional(),
  relevance: z.number().finite().optional(),
  semanticAccuracy: z.number().finite().optional(),
  score: z.number().finite(),
  finishTime: PersistedDateSchema.optional()
});
export type CompleteEvalItemWriteInput = z.input<typeof CompleteEvalItemWriteSchema>;

/** 记录可重试异常的写契约。 */
export const RecordEvalItemRetryErrorWriteSchema = z.object({
  id: EntityIdStringSchema,
  claimToken: z.string().min(1),
  errorMessage: z.string()
});
export type RecordEvalItemRetryErrorWriteInput = z.input<
  typeof RecordEvalItemRetryErrorWriteSchema
>;

/** 模型配置不可用等场景永久终止当前项的写契约。 */
export const FailEvalItemPermanentlyWriteSchema = z.object({
  id: EntityIdStringSchema,
  claimToken: z.string().min(1),
  errorMessage: z.string(),
  finishTime: PersistedDateSchema.optional()
});
export type FailEvalItemPermanentlyWriteInput = z.input<typeof FailEvalItemPermanentlyWriteSchema>;

/** 在途执行 Worker 延长当前租约有效期的写契约。 */
export const RenewEvalItemLeaseWriteSchema = z.object({
  id: EntityIdStringSchema,
  claimToken: z.string().min(1),
  leaseMs: z.number().int().positive().default(DEFAULT_EVAL_ITEM_CLAIM_LEASE_MS)
});
export type RenewEvalItemLeaseWriteInput = z.input<typeof RenewEvalItemLeaseWriteSchema>;

/** 重置/编辑并重新入队评测项的写契约。 */
export const ResetEvalItemForRetryWriteSchema = z.object({
  id: EntityIdStringSchema,
  question: z.string().optional(),
  expectedResponse: z.string().optional(),
  globalVariables: z.record(z.string(), z.unknown()).optional(),
  retry: z.number().int().positive().optional()
});
export type ResetEvalItemForRetryWriteInput = z.input<typeof ResetEvalItemForRetryWriteSchema>;

export type EvalItemRepository = {
  /** 按导出的 _id 升序分页仅读取变量名，空页返回空列表，非法评测或游标 ID 抛错。 */
  findExportKeysByEvalId?: (params: {
    evalId: string;
    cursor?: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<{ items: { keys: string[] }[]; nextCursor?: string }>;
  createMany: (params: {
    items: readonly CreateEvalItemWriteInput[];
    tx?: DbSession;
  }) => Promise<number>;
  findById: (params: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<EvalItemDTO | null>;
  /** 仅投影并校验所属 `evalId`（用于重试/编辑鉴权，避免坏记录阻断管理员修复或重新入队）。 */
  findEvalIdById: (params: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<EntityId | null>;
  findPageByEvalId: (params: {
    evalId: string;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<{ total: number; list: EvalItemListItemDTO[] }>;
  findExportBatchByEvalId: (params: {
    evalId: string;
    cursor?: string;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<EvalItemExportBatchResult>;
  getStatsByEvalIds: (params: {
    evalIds: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<EvalItemStatsDTO[]>;
  getCompletedAverageScore: (params: {
    evalId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<number>;
  claimNextRunnableItem: (params: {
    evalId: string;
    leaseMs?: number;
    tx?: DbSession;
  }) => Promise<ClaimEvalItemResult>;
  renewItemLease: (params: RenewEvalItemLeaseWriteInput & { tx?: DbSession }) => Promise<boolean>;
  saveItemResponse: (
    params: SaveEvalItemResponseWriteInput & { tx?: DbSession }
  ) => Promise<boolean>;
  completeItem: (params: CompleteEvalItemWriteInput & { tx?: DbSession }) => Promise<boolean>;
  recordItemRetryError: (
    params: RecordEvalItemRetryErrorWriteInput & { tx?: DbSession }
  ) => Promise<boolean>;
  failItemPermanently: (
    params: FailEvalItemPermanentlyWriteInput & { tx?: DbSession }
  ) => Promise<boolean>;
  resetForRetry: (params: ResetEvalItemForRetryWriteInput & { tx?: DbSession }) => Promise<boolean>;
  deleteByIdAndEvalId: (params: { id: string; evalId: string; tx?: DbSession }) => Promise<number>;
  deleteByEvalIds: (params: { evalIds: readonly string[]; tx?: DbSession }) => Promise<number>;
};
