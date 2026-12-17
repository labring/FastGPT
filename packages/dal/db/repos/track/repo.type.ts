import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { TrackEnum } from '@fastgpt/global/common/middle/tracks/constants';
import {
  TrackEventReadSchema,
  TrackEventWriteSchema
} from '@fastgpt/global/common/middle/tracks/type';
import { PersistedDateSchema, nullishToDefault } from '../../parse';
import type { DbSession } from '../../types';

/** 分享链接品牌曝光按 `eventId` 去重的业务唯一约束标识（DB 无关）。 */
export const TRACK_SHARE_BRAND_EXPOSURE_UNIQUE_CONSTRAINT = 'share_brand_exposure_event_id';
/** 工作流辅助生成入口按 UTC 小时分桶的业务唯一约束标识（DB 无关）。 */
export const TRACK_WORKFLOW_BUILDER_CLICK_UNIQUE_CONSTRAINT = 'workflow_builder_click_hour';

/**
 * 埋点记录读路径归一化 Schema：
 * - `eventId` / `uid` / `teamId` / `tmbId` 保持历史字符串存储口径（非实体引用标识），显式 `null` 归一为 `undefined`；
 * - 历史存量记录（旧 `minimize: true` 写入空载荷或未传 `data`）统一将缺失/`null` 的 `data` 归约为 `{}`。
 */
export const TrackReadSchema = z.object({
  _id: EntityIdSchema,
  event: TrackEventReadSchema,
  eventId: optionalNullToUndefined(z.string()),
  uid: optionalNullToUndefined(z.string()),
  teamId: optionalNullToUndefined(z.string()),
  tmbId: optionalNullToUndefined(z.string()),
  createTime: optionalNullToUndefined(PersistedDateSchema),
  data: nullishToDefault(z.record(z.string(), z.unknown()), () => ({}))
});
export type TrackDTO = z.infer<typeof TrackReadSchema>;

/**
 * 单条埋点写入严格校验契约：
 * - `teamId` / `tmbId` 允许空串以兼容 `rootkey` 等无成员上下文的鉴权结果；
 * - `eventId` 若提供则要求非空字符串，避免空串误入曝光去重部分唯一索引。
 */
export const CreateTrackWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  event: TrackEventWriteSchema,
  eventId: z.string().min(1).optional(),
  uid: z.string().optional(),
  teamId: z.string().optional(),
  tmbId: z.string().optional(),
  createTime: PersistedDateSchema.optional(),
  data: z.record(z.string(), z.unknown()).optional()
});
export type CreateTrackWriteInput = z.input<typeof CreateTrackWriteSchema>;

/** 埋点定时计数刷新的判别联合写契约（覆盖全局小时点击、10 分钟知识库检索与分钟级团队 QPM）。 */
export const TrackCountBatchItemSchema = z.discriminatedUnion('event', [
  z.object({
    event: z.literal(TrackEnum.workflowBuilderClick),
    count: z.number().int().positive(),
    createTime: PersistedDateSchema
  }),
  z.object({
    event: z.literal(TrackEnum.datasetSearch),
    count: z.number().int().positive(),
    teamId: z.string().min(1),
    datasetId: z.string().min(1),
    createTime: PersistedDateSchema
  }),
  z.object({
    event: z.literal(TrackEnum.teamChatQPM),
    count: z.number().int().positive(),
    teamId: z.string().min(1),
    createTime: PersistedDateSchema
  })
]);
export type TrackCountBatchItem = z.input<typeof TrackCountBatchItemSchema>;

export const FlushTrackCountBatchWriteSchema = z.array(TrackCountBatchItemSchema);

export const TrackTeamChatQpmCountReadSchema = z.object({
  qpm: z.number().finite(),
  count: z.number().int().nonnegative()
});
export type TrackTeamChatQpmCountDTO = z.infer<typeof TrackTeamChatQpmCountReadSchema>;

export type TrackRepository = {
  create: (params: { data: CreateTrackWriteInput; tx?: DbSession }) => Promise<TrackDTO>;
  flushCountBatch: (params: {
    items: readonly TrackCountBatchItem[];
    tx?: DbSession;
  }) => Promise<void>;
  listTeamChatQpmCounts: (params: {
    startTime: Date;
    useReadReplica?: boolean;
    tx?: DbSession;
  }) => Promise<TrackTeamChatQpmCountDTO[]>;
};
