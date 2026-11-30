import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { ChatIdSchema } from '@fastgpt/global/core/chat/schema';
import {
  ModerationActionEnum,
  ModerationStageEnum
} from '@fastgpt/global/core/plugin/moderation/constants';
import type { DbSession } from '../../types';

/** 审核记录分页查询默认每页条数。 */
export const DEFAULT_MODERATION_RECORD_PAGE_LIMIT = 20;
/** 审核记录分页查询单页最大条数上限。 */
export const MAX_MODERATION_RECORD_PAGE_LIMIT = 100;

/**
 * 必填持久化时间校验 Schema：接受有效 `Date` 或非空可解析日期字符串，
 * 显式拒绝 `null`、空字符串 `''`、`NaN` 及无法解析的时间值。
 */
export const RequiredPersistedDateSchema = z.preprocess((value) => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }
  return undefined;
}, z.date());

export const ModerationVerdictSchema = z.enum(['pass', 'suspected', 'block', 'error']);
export type ModerationVerdict = z.infer<typeof ModerationVerdictSchema>;

export const ModerationHitReadSchema = z.object({
  label: z.string(),
  providerLabel: optionalNullToUndefined(z.string()),
  score: optionalNullToUndefined(z.number()),
  keywords: optionalNullToUndefined(z.array(z.string()))
});

/**
 * ModerationRecord 读路径归一化基准 Schema（兼容历史缺失或 `null` 字段，
 * 将可选 `null` 归一为 `undefined`，将 `null`/缺失的 `keywords`、`hits` 归一为 `[]`）。
 */
export const ModerationRecordDomainReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: optionalNullToUndefined(z.string()),
  tmbId: optionalNullToUndefined(z.string()),
  appId: optionalNullToUndefined(z.string()),
  chatId: optionalNullToUndefined(ChatIdSchema),
  responseChatItemId: optionalNullToUndefined(z.string()),
  requestId: optionalNullToUndefined(z.string()),
  stage: z.nativeEnum(ModerationStageEnum),
  nodeId: optionalNullToUndefined(z.string()),
  nodeName: optionalNullToUndefined(z.string()),
  targetField: optionalNullToUndefined(z.string()),
  content: z.string(),
  pluginId: optionalNullToUndefined(z.string()),
  provider: optionalNullToUndefined(z.string()),
  verdict: ModerationVerdictSchema,
  keywords: z
    .array(z.string())
    .nullish()
    .transform((val) => val ?? []),
  hits: z
    .array(ModerationHitReadSchema)
    .nullish()
    .transform((val) => val ?? []),
  errorMessage: optionalNullToUndefined(z.string()),
  actionTaken: z.nativeEnum(ModerationActionEnum),
  duration: optionalNullToUndefined(z.number().finite()),
  createTime: RequiredPersistedDateSchema
});
export type ModerationRecordDomainDTO = z.infer<typeof ModerationRecordDomainReadSchema>;

export const ModerationHitWriteSchema = z.object({
  label: z.string(),
  providerLabel: z.string().optional(),
  score: z.number().optional(),
  keywords: z.array(z.string()).optional()
});

export const CreateModerationRecordWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: z.string().optional(),
  tmbId: z.string().optional(),
  appId: z.string().optional(),
  chatId: ChatIdSchema.optional(),
  responseChatItemId: z.string().optional(),
  requestId: z.string().optional(),
  stage: z.nativeEnum(ModerationStageEnum),
  nodeId: z.string().optional(),
  nodeName: z.string().optional(),
  targetField: z.string().optional(),
  content: z.string(),
  pluginId: z.string().optional(),
  provider: z.string().optional(),
  verdict: ModerationVerdictSchema,
  keywords: z.array(z.string()).default([]),
  hits: z.array(ModerationHitWriteSchema).default([]),
  errorMessage: z.string().optional(),
  actionTaken: z.nativeEnum(ModerationActionEnum),
  duration: z.number().finite().optional(),
  createTime: z.date().optional()
});
export type CreateModerationRecordWriteInput = z.input<typeof CreateModerationRecordWriteSchema>;

export type FindModerationRecordsPageFilter = {
  teamId?: string;
  appId?: string;
  stage?: `${ModerationStageEnum}` | ModerationStageEnum;
  verdict?: ModerationVerdict;
  actionTaken?: `${ModerationActionEnum}` | ModerationActionEnum;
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
