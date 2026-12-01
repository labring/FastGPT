import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

/** 最近使用应用查询默认返回条数。 */
export const DEFAULT_RECENT_APP_RECORD_LIMIT = 20;
/** 最近使用应用查询单次允许的最大条数上限。 */
export const MAX_RECENT_APP_RECORD_LIMIT = 100;

/** AppRecord 读路径归一化基准 Schema。 */
export const AppRecordDomainReadSchema = z.object({
  _id: EntityIdSchema,
  tmbId: EntityIdSchema,
  teamId: EntityIdSchema,
  appId: EntityIdSchema,
  lastUsedTime: PersistedDateSchema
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
  lastUsedTime: PersistedDateSchema.optional()
});
export type UpsertAppRecordWriteInput = z.input<typeof UpsertAppRecordWriteSchema>;

export type AppRecordRepository = {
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
