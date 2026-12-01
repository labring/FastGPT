import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { ModelStatusProbeStatusSchema } from '@fastgpt/global/core/ai/model/status';
import { ModelStatusProbeRecordSchema } from '@fastgpt/global/openapi/admin/system/model/status';
import type { DbSession } from '../../types';

/** 模型探测记录保留 TTL（30 天，单位：秒）。 */
export const MODEL_STATUS_PROBE_RECORD_TTL_SECONDS = 30 * 24 * 60 * 60;
/** 模型探测记录保留 TTL（30 天，单位：毫秒）。 */
export const MODEL_STATUS_PROBE_RECORD_TTL_MS = MODEL_STATUS_PROBE_RECORD_TTL_SECONDS * 1000;
/** 单次分批清理过期探测记录的默认上限，防止缺省调用触发全表无界删除。 */
export const DEFAULT_MODEL_STATUS_PROBE_RECORD_DELETE_BATCH_LIMIT = 500;

/**
 * 必填持久化时间校验 Schema：仅接受有效 `Date` 实例，
 * 显式拒绝字符串日期、`null`、空字符串 `''`、`NaN` 及无效 `Date`，确保读取、时间范围筛选与排序口径完全一致。
 */
export const RequiredPersistedDateSchema = z
  .date()
  .refine((date) => !Number.isNaN(date.getTime()), { message: 'Invalid date' });

const MODEL_TYPE_VALUES = Object.values(ModelTypeEnum) as [
  `${ModelTypeEnum}`,
  ...`${ModelTypeEnum}`[]
];
const PersistedModelTypeSchema = z.enum(MODEL_TYPE_VALUES);

/**
 * ModelStatusProbeRecord 读路径归一化基准 Schema。
 *
 * 复用 `@fastgpt/global` 模型类型、状态与 OpenAPI 字段契约；`modelId` 按字符串标识校验
 * （系统模型 ID 可能为非 24-hex 字符串），可选 `latencyMs`/`error` 将历史 `null` 归一为 `undefined`。
 */
export const ModelStatusProbeRecordDomainReadSchema = z.object({
  _id: EntityIdSchema,
  modelId: z.string().min(1),
  name: ModelStatusProbeRecordSchema.shape.name,
  model: ModelStatusProbeRecordSchema.shape.model,
  provider: ModelStatusProbeRecordSchema.shape.provider,
  type: PersistedModelTypeSchema,
  status: ModelStatusProbeStatusSchema,
  latencyMs: optionalNullToUndefined(z.number().finite().nonnegative()),
  attempts: z.number().int().min(1).max(4),
  error: optionalNullToUndefined(z.string()),
  startedAt: RequiredPersistedDateSchema,
  requestStartedAt: RequiredPersistedDateSchema,
  requestEndedAt: RequiredPersistedDateSchema
});
export type ModelStatusProbeRecordDomainDTO = z.infer<
  typeof ModelStatusProbeRecordDomainReadSchema
>;

/** 严格写契约：`requestEndedAt` 必须由调用方显式提供，`startedAt` 缺省时由写入边界填充当前时间。 */
export const CreateModelStatusProbeRecordWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  modelId: z.string().min(1),
  name: z.string().min(1),
  model: z.string().min(1),
  provider: z.string().min(1),
  type: PersistedModelTypeSchema,
  status: ModelStatusProbeStatusSchema,
  latencyMs: z.number().finite().nonnegative().optional(),
  attempts: z.number().int().min(1).max(4),
  error: z.string().optional(),
  startedAt: RequiredPersistedDateSchema.optional(),
  requestStartedAt: RequiredPersistedDateSchema,
  requestEndedAt: RequiredPersistedDateSchema
});
export type CreateModelStatusProbeRecordWriteInput = z.input<
  typeof CreateModelStatusProbeRecordWriteSchema
>;

export type ModelStatusProbeRecordRepository = {
  findById: (params: {
    id: string;
    /** 若提供，仅返回 `requestEndedAt > minRequestEndedAt` 的未过期记录（跨引擎内联 TTL 过滤）。 */
    minRequestEndedAt?: Date;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<ModelStatusProbeRecordDomainDTO | null>;
  create: (params: {
    data: CreateModelStatusProbeRecordWriteInput;
    tx?: DbSession;
  }) => Promise<ModelStatusProbeRecordDomainDTO>;
  findByModelIdsSince: (params: {
    modelIds: readonly string[];
    since: Date;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<ModelStatusProbeRecordDomainDTO[]>;
  findLatestByModelId: (params: {
    modelId: string;
    /** 若提供，仅返回 `requestEndedAt > minRequestEndedAt` 的未过期记录（跨引擎内联 TTL 过滤）。 */
    minRequestEndedAt?: Date;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<ModelStatusProbeRecordDomainDTO | null>;
  countByModelIds: (params?: {
    modelIds?: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<number>;
  deleteByModelIds: (params: { modelIds: readonly string[]; tx?: DbSession }) => Promise<number>;
  deleteExpiredBefore: (params: {
    /** 删除 `requestEndedAt <= before` 的过期探测记录；省略 `limit` 时默认按 `DEFAULT_MODEL_STATUS_PROBE_RECORD_DELETE_BATCH_LIMIT`（500）分批删除。 */
    before: Date;
    limit?: number;
    tx?: DbSession;
  }) => Promise<number>;
};
