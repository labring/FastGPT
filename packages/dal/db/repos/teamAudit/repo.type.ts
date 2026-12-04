import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import {
  AdminAuditEventEnum,
  TeamAuditEventList,
  type TeamAuditEvent
} from '@fastgpt/global/support/user/audit/constants';
import {
  AuditResourcesSchema,
  normalizeStoredAuditResources,
  type AuditResourceType
} from '@fastgpt/global/support/user/audit/type';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

/** 团队操作日志分页查询默认每页条数。 */
export const DEFAULT_TEAM_AUDIT_PAGE_LIMIT = 20;
/** 团队与后台操作日志分页查询单页条数上限（对齐 OpenAPI `PaginationPageSizeLimit`）。 */
export const MAX_TEAM_AUDIT_PAGE_LIMIT = 500;
/** 团队操作日志 CSV 导出固定 ID 快照上限（50,000 上限 + 1 条用于准确识别超限）。 */
export const MAX_TEAM_AUDIT_EXPORT_ID_LIMIT = 50_001;
/** 按固定 ID 批次回查团队操作日志的单批 ID 上限。 */
export const MAX_TEAM_AUDIT_IDS_BATCH_LIMIT = 1000;
/** 过期审计日志归档 Keyset 分页默认每页条数。 */
export const DEFAULT_TEAM_AUDIT_ARCHIVE_LIMIT = 500;
/** 过期审计日志归档 Keyset 分页单页条数上限。 */
export const MAX_TEAM_AUDIT_ARCHIVE_LIMIT = 1000;

export const TeamAuditScopeValues = ['member', 'system'] as const;
export type TeamAuditScope = (typeof TeamAuditScopeValues)[number];

const TeamAuditScopeSchema = z.enum(TeamAuditScopeValues);
const TeamAuditEventSchema = z.enum(TeamAuditEventList);
const AdminAuditEventSchema = z.enum(AdminAuditEventEnum);
const AllAuditEventSchema = z.union([TeamAuditEventSchema, AdminAuditEventSchema]);

const StoredAuditResourcesReadSchema = z
  .array(z.record(z.string(), z.unknown()))
  .nullish()
  .transform((raw): AuditResourceType[] | undefined => normalizeStoredAuditResources(raw));

const omitUndefinedOptionalFields = <
  TResources,
  TBase extends Record<string, unknown> & {
    tmbId?: string;
    scope?: TeamAuditScope;
    resources?: TResources;
  }
>({
  tmbId,
  scope,
  resources,
  ...rest
}: TBase) => ({
  ...rest,
  ...(tmbId !== undefined ? { tmbId } : {}),
  ...(scope !== undefined ? { scope } : {}),
  ...(resources !== undefined ? { resources } : {})
});

/** 通用操作日志读路径归一化基准 Schema（兼容历史资源格式、空 metadata、缺失 scope/tmbId 与历史未知事件原文）。 */
export const TeamAuditReadSchema = z
  .object({
    _id: EntityIdSchema,
    teamId: EntityIdSchema,
    tmbId: optionalNullToUndefined(EntityIdSchema),
    scope: optionalNullToUndefined(TeamAuditScopeSchema),
    timestamp: PersistedDateSchema,
    event: z.string().min(1),
    resources: StoredAuditResourcesReadSchema,
    metadata: nullishToDefault(z.record(z.string(), z.unknown()), () => ({}))
  })
  .transform(omitUndefinedOptionalFields);
export type TeamAuditDTO = z.infer<typeof TeamAuditReadSchema>;

/** 过期审计日志冷归档读契约（完整保留历史原始事件名与 resources 原始字段，不做展示层归一改写）。 */
export const TeamAuditArchiveReadSchema = z
  .object({
    _id: EntityIdSchema,
    teamId: EntityIdSchema,
    tmbId: optionalNullToUndefined(EntityIdSchema),
    scope: optionalNullToUndefined(TeamAuditScopeSchema),
    timestamp: PersistedDateSchema,
    event: z.string().min(1),
    resources: optionalNullToUndefined(z.array(z.record(z.string(), z.unknown()))),
    metadata: nullishToDefault(z.record(z.string(), z.unknown()), () => ({}))
  })
  .transform(omitUndefinedOptionalFields);
export type TeamAuditArchiveDTO = z.infer<typeof TeamAuditArchiveReadSchema>;

/** 系统管理员操作日志读契约（强约束存在操作人成员 ID 与管理员事件枚举，投影不含 resources）。 */
export const AdminAuditLogReadSchema = z
  .object({
    _id: EntityIdSchema,
    teamId: EntityIdSchema,
    tmbId: EntityIdSchema,
    scope: optionalNullToUndefined(TeamAuditScopeSchema),
    timestamp: PersistedDateSchema,
    event: AdminAuditEventSchema,
    metadata: nullishToDefault(z.record(z.string(), z.unknown()), () => ({}))
  })
  .transform(({ scope, ...rest }) => ({
    ...rest,
    ...(scope !== undefined ? { scope } : {})
  }));
export type AdminAuditLogDTO = z.infer<typeof AdminAuditLogReadSchema>;

const CreateTeamAuditBaseFields = {
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  timestamp: PersistedDateSchema.optional(),
  event: AllAuditEventSchema,
  resources: AuditResourcesSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional()
};

/** 审计日志严格写契约：非 system 作用域必须提供合法 24-hex `tmbId`，system 作用域禁止携带 `tmbId`。 */
export const CreateTeamAuditWriteSchema = z.union([
  z.object({
    ...CreateTeamAuditBaseFields,
    tmbId: EntityIdStringSchema,
    scope: z.literal('member').optional()
  }),
  z.object({
    ...CreateTeamAuditBaseFields,
    scope: z.literal('system'),
    tmbId: z.undefined().optional()
  })
]);
export type CreateTeamAuditWriteInput = z.input<typeof CreateTeamAuditWriteSchema>;

/** 过期审计日志归档 Keyset 游标 Schema（严格校验合法 `Date` 与 24-hex 实体 ID）。 */
export const TeamAuditArchiveCursorSchema = z.object({
  timestamp: PersistedDateSchema,
  id: EntityIdStringSchema
});
export type TeamAuditArchiveCursor = z.infer<typeof TeamAuditArchiveCursorSchema>;

/** 团队审计列表与导出共用的筛选参数。 */
export type TeamAuditFilterParams = {
  teamId: string;
  dateStart: Date;
  dateEnd: Date;
  tmbIds?: readonly string[];
  events?: readonly TeamAuditEvent[];
};

export type TeamAuditRepository = {
  create: (params: { data: CreateTeamAuditWriteInput; tx?: DbSession }) => Promise<TeamAuditDTO>;
  insertMany: (params: {
    items: readonly CreateTeamAuditWriteInput[];
    tx?: DbSession;
  }) => Promise<void>;
  deleteByTeam: (params: { teamId: string; tx?: DbSession }) => Promise<number>;
  findAdminPage: (params: {
    tmbIds?: readonly string[];
    events?: readonly AdminAuditEventEnum[];
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<{ total: number; list: AdminAuditLogDTO[] }>;
  findTeamPage: (
    params: TeamAuditFilterParams & {
      offset?: number;
      limit?: number;
      tx?: DbSession;
      useReadReplica?: boolean;
    }
  ) => Promise<{ total: number; list: TeamAuditDTO[] }>;
  countTeamLogs: (
    params: TeamAuditFilterParams & {
      tx?: DbSession;
      useReadReplica?: boolean;
    }
  ) => Promise<number>;
  findTeamLogIds: (
    params: TeamAuditFilterParams & {
      limit?: number;
      tx?: DbSession;
      useReadReplica?: boolean;
    }
  ) => Promise<string[]>;
  findTeamLogsByIds: (params: {
    teamId: string;
    ids: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<TeamAuditDTO[]>;
  findDistinctTeamIdsAtOrBefore: (params: {
    cutoffDate: Date;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<string[]>;
  existsByTeamBefore: (params: {
    teamId: string;
    cutoffDate: Date;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<boolean>;
  findTeamArchivePage: (params: {
    teamId: string;
    cutoffDate: Date;
    cursor?: TeamAuditArchiveCursor;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<{ items: TeamAuditArchiveDTO[]; nextCursor?: TeamAuditArchiveCursor }>;
  deleteByTeamAndIds: (params: {
    teamId: string;
    ids: readonly string[];
    tx?: DbSession;
  }) => Promise<number>;
};
