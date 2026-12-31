import z from 'zod';
import {
  EntityIdSchema,
  EntityIdStringSchema,
  type EntityId
} from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 评测任务列表默认每页条数。 */
export const DEFAULT_EVALUATION_PAGE_LIMIT = 20;
/** 评测任务列表最大单页条数上限。 */
export const MAX_EVALUATION_PAGE_LIMIT = 500;
/** 按团队分批扫描评测任务 ID 的默认批次上限。 */
export const DEFAULT_EVALUATION_BATCH_LIMIT = 500;
/** 按团队分批扫描评测任务 ID 的最大批次上限。 */
export const MAX_EVALUATION_BATCH_LIMIT = 1000;

/**
 * Evaluation 读路径归一化基准 Schema（读宽写严，兼容历史缺省或为 null 的可选字段）。
 */
export const EvaluationReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  tmbId: EntityIdSchema,
  appId: EntityIdSchema,
  usageId: EntityIdSchema,
  evalModelId: optionalNullToUndefined(z.string()),
  evalModel: optionalNullToUndefined(z.string()),
  name: z.string(),
  createTime: PersistedDateSchema,
  finishTime: optionalNullToUndefined(PersistedDateSchema),
  score: optionalNullToUndefined(z.number()),
  errorMessage: optionalNullToUndefined(z.string()),
  dispatchPending: optionalNullToUndefined(z.boolean()),
  dispatchDigest: optionalNullToUndefined(z.string())
});
export type EvaluationDTO = z.infer<typeof EvaluationReadSchema>;

/** 鉴权链路使用的 Evaluation 窄读取 DTO。 */
export const EvaluationAuthReadSchema = EvaluationReadSchema.pick({
  _id: true,
  tmbId: true,
  appId: true,
  name: true
});
export type EvaluationAuthDTO = z.infer<typeof EvaluationAuthReadSchema>;

/** 批量回表评测任务名称使用的窄读取 DTO。 */
export const EvaluationNameReadSchema = EvaluationReadSchema.pick({
  _id: true,
  name: true
});
export type EvaluationNameDTO = z.infer<typeof EvaluationNameReadSchema>;

/** 列表分页接口使用的 Evaluation 窄读取 DTO（省略 `teamId` 与 `usageId`）。 */
export const EvaluationListItemReadSchema = EvaluationReadSchema.pick({
  _id: true,
  tmbId: true,
  appId: true,
  name: true,
  createTime: true,
  finishTime: true,
  evalModelId: true,
  evalModel: true,
  errorMessage: true,
  score: true
});
export type EvaluationListItemDTO = z.infer<typeof EvaluationListItemReadSchema>;

/** 仅读取主键 ID 时使用的极窄读取 DTO。 */
export const EvaluationIdReadSchema = EvaluationReadSchema.pick({
  _id: true
});

/** 创建评测任务的严格写契约。 */
export const CreateEvaluationWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema,
  appId: EntityIdStringSchema,
  usageId: EntityIdStringSchema,
  evalModelId: z.string().min(1).optional(),
  evalModel: z.string().min(1).optional(),
  name: z.string().min(1),
  createTime: PersistedDateSchema.optional(),
  dispatchPending: z.boolean().optional(),
  dispatchDigest: z.string().min(1).optional()
});
export type CreateEvaluationWriteInput = z.input<typeof CreateEvaluationWriteSchema>;

/** 完成评测任务并落盘总分与完成时间的写契约。 */
export const CompleteEvaluationWriteSchema = z.object({
  id: EntityIdStringSchema,
  score: z.number().finite(),
  finishTime: PersistedDateSchema.optional()
});
export type CompleteEvaluationWriteInput = z.input<typeof CompleteEvaluationWriteSchema>;

/** 设置评测任务错误信息的写契约。 */
export const SetEvaluationErrorWriteSchema = z.object({
  id: EntityIdStringSchema,
  errorMessage: z.string().min(1)
});
export type SetEvaluationErrorWriteInput = z.input<typeof SetEvaluationErrorWriteSchema>;

export type EvaluationRepository = {
  create: (params: CreateEvaluationWriteInput & DbWriteOptions) => Promise<EvaluationDTO>;
  findById: (params: { id: string } & DbReadOptions) => Promise<EvaluationDTO | null>;
  /**
   * 批量按 ID 返回 `{ _id, name }`（Type 2 可选能力，仅 MongoDB 实现；未实现时调用方应降级）。
   * - 无序返回，自动去重并忽略非法 ID；脏类型名称行在读侧校验时跳过（不抛错）；
   * - 空输入返回 `[]` 且不发起查询，但仍校验 `tx`（外方言或错误数据源事务抛 `DbConfigurationError`）。
   */
  listNamesByIds?: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<EvaluationNameDTO[]>;
  findAuthByIdAndTeamId: (
    params: {
      id: string;
      teamId: string;
    } & DbReadOptions
  ) => Promise<EvaluationAuthDTO | null>;
  findPage: (
    params: {
      teamId: string;
      tmbId?: string;
      searchKey?: string;
      offset?: number;
      limit?: number;
    } & DbReadOptions
  ) => Promise<{ total: number; list: EvaluationListItemDTO[] }>;
  hasRunningByTeamId: (params: { teamId: string } & DbReadOptions) => Promise<boolean>;
  findPendingDispatchByTeamId: (
    params: { teamId: string } & DbWriteOptions
  ) => Promise<EvaluationDTO | null>;
  markDispatched: (params: { id: string } & DbWriteOptions) => Promise<boolean>;
  findPausedIdsByTeamId: (
    params: {
      teamId: string;
      errorMessage: string;
      limit?: number;
    } & DbWriteOptions
  ) => Promise<EntityId[]>;
  findIdsByTeamAndAppIds: (
    params: {
      teamId: string;
      appIds: readonly string[];
    } & DbWriteOptions
  ) => Promise<EntityId[]>;
  findIdsBatchByTeamId: (
    params: {
      teamId: string;
      afterId?: string;
      limit?: number;
    } & DbWriteOptions
  ) => Promise<{ ids: EntityId[]; nextCursor?: EntityId }>;
  setErrorMessage: (params: SetEvaluationErrorWriteInput & DbWriteOptions) => Promise<boolean>;
  clearErrorMessage: (
    params: { id: string; expectedErrorMessage?: string } & DbWriteOptions
  ) => Promise<boolean>;
  complete: (params: CompleteEvaluationWriteInput & DbWriteOptions) => Promise<boolean>;
  deleteById: (params: { id: string } & DbWriteOptions) => Promise<number>;
  deleteByTeamId: (params: { teamId: string } & DbWriteOptions) => Promise<number>;
};
