import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import {
  ModerationActionWriteSchema,
  ModerationRecordSchema,
  ModerationStageWriteSchema,
  ModerationVerdictWriteSchema
} from '@fastgpt/global/core/plugin/moderation/type';
import { PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

/** 审核记录分页查询默认每页条数。 */
export const DEFAULT_MODERATION_RECORD_PAGE_LIMIT = 20;
/** 审核记录分页查询单页最大条数上限。 */
export const MAX_MODERATION_RECORD_PAGE_LIMIT = 100;

const PersistedStageSchema = ModerationRecordSchema.shape.stage;
const PersistedVerdictSchema = ModerationRecordSchema.shape.verdict;
const PersistedActionTakenSchema = ModerationRecordSchema.shape.actionTaken;

export type ModerationVerdict = z.infer<typeof PersistedVerdictSchema>;

export const ModerationHitReadSchema = z.object({
  label: z.string(),
  providerLabel: optionalNullToUndefined(z.string()),
  score: optionalNullToUndefined(z.number()),
  keywords: optionalNullToUndefined(z.array(z.string()))
});

/**
 * ModerationRecord 读路径归一化基准 Schema（从共享 `ModerationRecordSchema` 派生枚举契约，
 * 并兼容历史缺失或 `null` 字段：将可选 `null` 归一为 `undefined`，将 `null`/缺失的 `keywords`、`hits` 归一为 `[]`）。
 */
export const ModerationRecordDomainReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: optionalNullToUndefined(ModerationRecordSchema.shape.teamId),
  tmbId: optionalNullToUndefined(ModerationRecordSchema.shape.tmbId),
  appId: optionalNullToUndefined(ModerationRecordSchema.shape.appId),
  chatId: optionalNullToUndefined(ModerationRecordSchema.shape.chatId),
  responseChatItemId: optionalNullToUndefined(ModerationRecordSchema.shape.responseChatItemId),
  requestId: optionalNullToUndefined(ModerationRecordSchema.shape.requestId),
  stage: PersistedStageSchema,
  nodeId: optionalNullToUndefined(ModerationRecordSchema.shape.nodeId),
  nodeName: optionalNullToUndefined(ModerationRecordSchema.shape.nodeName),
  targetField: optionalNullToUndefined(ModerationRecordSchema.shape.targetField),
  content: ModerationRecordSchema.shape.content,
  pluginId: optionalNullToUndefined(ModerationRecordSchema.shape.pluginId),
  provider: optionalNullToUndefined(ModerationRecordSchema.shape.provider),
  verdict: PersistedVerdictSchema,
  keywords: z
    .array(z.string())
    .nullish()
    .transform((val) => val ?? []),
  hits: z
    .array(ModerationHitReadSchema)
    .nullish()
    .transform((val) => val ?? []),
  errorMessage: optionalNullToUndefined(ModerationRecordSchema.shape.errorMessage),
  actionTaken: PersistedActionTakenSchema,
  duration: optionalNullToUndefined(z.number().finite()),
  createTime: PersistedDateSchema
});
export type ModerationRecordDomainDTO = z.infer<typeof ModerationRecordDomainReadSchema>;

/** 严格写契约从共享 `ModerationRecordSchema` 派生，收紧枚举与非空 `content`（对齐 Mongo `required: true` 拒空行为）并覆盖 `_id`、有限数值与时间持久化差异。 */
export const CreateModerationRecordWriteSchema = ModerationRecordSchema.extend({
  _id: EntityIdStringSchema.optional(),
  stage: ModerationStageWriteSchema,
  verdict: ModerationVerdictWriteSchema,
  actionTaken: ModerationActionWriteSchema,
  content: z.string().min(1),
  duration: z.number().finite().optional(),
  createTime: PersistedDateSchema.optional()
});
export type CreateModerationRecordWriteInput = z.input<typeof CreateModerationRecordWriteSchema>;

export type FindModerationRecordsPageFilter = {
  teamId?: string;
  appId?: string;
  stage?: `${ModerationRecordDomainDTO['stage']}` | ModerationRecordDomainDTO['stage'];
  verdict?: ModerationVerdict;
  actionTaken?:
    | `${ModerationRecordDomainDTO['actionTaken']}`
    | ModerationRecordDomainDTO['actionTaken'];
  startTime?: Date;
  endTime?: Date;
};

export type ModerationRecordRepository = {
  findById: (params: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<ModerationRecordDomainDTO | null>;
  create: (params: {
    data: CreateModerationRecordWriteInput;
    tx?: DbSession;
  }) => Promise<ModerationRecordDomainDTO>;
  findPage: (params: {
    filter?: FindModerationRecordsPageFilter;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<{ total: number; list: ModerationRecordDomainDTO[] }>;
};
