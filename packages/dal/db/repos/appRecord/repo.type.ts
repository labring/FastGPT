import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

/** 最近使用应用查询默认返回条数。 */
export const DEFAULT_RECENT_APP_RECORD_LIMIT = 20;
/** 最近使用应用查询单次允许的最大条数上限。 */
export const MAX_RECENT_APP_RECORD_LIMIT = 100;

/** 最近使用应用列表窄读契约（数据库侧按 `lastUsedTime` 倒序排列，仅投影并校验调用方消费的 `appId`）。 */
export const RecentAppRecordReadSchema = z.object({
  appId: EntityIdSchema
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
  upsertUsage: (params: { data: UpsertAppRecordWriteInput; tx?: DbSession }) => Promise<void>;
  findRecentByMember: (params: {
    tmbId: string;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<RecentAppRecordDTO[]>;
  /** 统计指定团队与多个应用 ID 命中的应用使用记录数（用于同步删前限额校验）。 */
  countByTeamAndAppIds: (params: {
    teamId: string;
    appIds: readonly string[];
    tx?: DbSession;
  }) => Promise<number>;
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
