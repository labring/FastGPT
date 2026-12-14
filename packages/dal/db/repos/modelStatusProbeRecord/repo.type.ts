import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import {
  ModelStatusProbeStatusReadSchema,
  ModelStatusProbeStatusSchema
} from '@fastgpt/global/core/ai/model/status';
import { ModelStatusProbeRecordSchema } from '@fastgpt/global/openapi/admin/system/model/status';
import { PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

/** 模型探测记录保留 TTL（30 天，单位：秒）。 */
export const MODEL_STATUS_PROBE_RECORD_TTL_SECONDS = 30 * 24 * 60 * 60;
/** 模型探测记录保留 TTL（30 天，单位：毫秒）。 */
export const MODEL_STATUS_PROBE_RECORD_TTL_MS = MODEL_STATUS_PROBE_RECORD_TTL_SECONDS * 1000;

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
  type: ModelStatusProbeRecordSchema.shape.type,
  status: ModelStatusProbeStatusReadSchema,
  latencyMs: optionalNullToUndefined(z.number().finite().nonnegative()),
  attempts: z.number().int().min(1).max(4),
  error: optionalNullToUndefined(z.string()),
  startedAt: PersistedDateSchema,
  requestStartedAt: PersistedDateSchema,
  requestEndedAt: PersistedDateSchema
});
export type ModelStatusProbeRecordDomainDTO = z.infer<
  typeof ModelStatusProbeRecordDomainReadSchema
>;

/** 查询单个模型最近探测状态（供告警边沿判断）时使用的窄 Read Schema，仅校验 `_id` 与 `status`。 */
export const ModelStatusProbeRecordStatusReadSchema = ModelStatusProbeRecordDomainReadSchema.pick({
  _id: true,
  status: true
});
export type ModelStatusProbeRecordStatusDTO = z.infer<
  typeof ModelStatusProbeRecordStatusReadSchema
>;

/** 严格写契约：`requestEndedAt` 必须由调用方显式提供，`startedAt` 缺省时由写入边界填充当前时间。 */
export const CreateModelStatusProbeRecordWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  modelId: z.string().min(1),
  name: z.string().min(1),
  model: z.string().min(1),
  provider: z.string().min(1),
  type: ModelStatusProbeRecordSchema.shape.type,
  status: ModelStatusProbeStatusSchema,
  latencyMs: z.number().finite().nonnegative().optional(),
  attempts: z.number().int().min(1).max(4),
  error: z.string().optional(),
  startedAt: PersistedDateSchema.optional(),
  requestStartedAt: PersistedDateSchema,
  requestEndedAt: PersistedDateSchema
});
export type CreateModelStatusProbeRecordWriteInput = z.input<
  typeof CreateModelStatusProbeRecordWriteSchema
>;

export type ModelStatusProbeRecordRepository = {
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
  findLatestStatusByModelId: (params: {
    modelId: string;
    /** 若提供，仅返回 `requestEndedAt > minRequestEndedAt` 的未过期记录（跨引擎内联 TTL 过滤）。 */
    minRequestEndedAt?: Date;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<ModelStatusProbeRecordStatusDTO | null>;
  deleteByModelIds: (params: { modelIds: readonly string[]; tx?: DbSession }) => Promise<number>;
};
