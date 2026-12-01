import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import type { DbSession } from '../../types';

/** 最近使用应用查询默认返回条数。 */
export const DEFAULT_RECENT_APP_RECORD_LIMIT = 20;
/** 最近使用应用查询单次允许的最大条数上限。 */
export const MAX_RECENT_APP_RECORD_LIMIT = 100;

/**
 * 必填持久化时间校验 Schema：仅接受有效 `Date` 实例，
 * 显式拒绝字符串日期、`null`、空字符串 `''`、`NaN` 及无效 `Date`，确保读取与排序口径一致。
 */
export const RequiredPersistedDateSchema = z
  .date()
  .refine((d) => !Number.isNaN(d.getTime()), { message: 'Invalid date' });

/** AppRecord 读路径归一化基准 Schema。 */
export const AppRecordDomainReadSchema = z.object({
  _id: EntityIdSchema,
  tmbId: EntityIdSchema,
  teamId: EntityIdSchema,
  appId: EntityIdSchema,
  lastUsedTime: RequiredPersistedDateSchema
});
export type AppRecordDomainDTO = z.infer<typeof AppRecordDomainReadSchema>;

/** 最近使用应用列表窄读契约（仅投影列表排序与回表所需字段）。 */
export const RecentAppRecordReadSchema = AppRecordDomainReadSchema.pick({
  _id: true,
  appId: true,
  lastUsedTime: true
});
export type RecentAppRecordDTO = z.infer<typeof RecentAppRecordReadSchema>;

/** 严格写契约：要求合法 24-hex 实体 ID 字符串并规范化为小写 hex。 */
export const UpsertAppRecordWriteSchema = z.object({
  tmbId: EntityIdStringSchema,
  teamId: EntityIdStringSchema,
  appId: EntityIdStringSchema,
  lastUsedTime: RequiredPersistedDateSchema.optional()
});
export type UpsertAppRecordWriteInput = z.input<typeof UpsertAppRecordWriteSchema>;

export type AppRecordRepository = {
  findById: (params: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<AppRecordDomainDTO | null>;
  findByMemberAndApp: (params: {
    tmbId: string;
    appId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<AppRecordDomainDTO | null>;
  upsertUsage: (params: {
    data: UpsertAppRecordWriteInput;
    tx?: DbSession;
  }) => Promise<AppRecordDomainDTO>;
  findRecentByMember: (params: {
    tmbId: string;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<RecentAppRecordDTO[]>;
  deleteByMemberAndApp: (params: {
    tmbId: string;
    appId: string;
    tx?: DbSession;
  }) => Promise<number>;
  deleteByTeamAndAppIds: (params: {
    teamId: string;
    appIds: readonly string[];
    tx?: DbSession;
  }) => Promise<number>;
};
