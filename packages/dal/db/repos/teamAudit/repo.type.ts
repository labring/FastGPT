import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import type {
  AdminAuditEventEnum,
  TeamAuditEvent
} from '@fastgpt/global/support/user/audit/constants';
import {
  AdminAuditEventReadSchema,
  AdminAuditEventWriteSchema,
  AuditResourcesSchema,
  normalizeAuditListResources,
  TeamAuditEventWriteSchema,
  TeamAuditScopeReadSchema,
  TeamAuditScopeWriteSchema,
  type AuditListResourceType,
  type TeamAuditScopeRead
} from '@fastgpt/global/support/user/audit/type';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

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

const AllAuditEventWriteSchema = z.union([TeamAuditEventWriteSchema, AdminAuditEventWriteSchema]);

// 交互式列表与导出读路径统一保留跨版本未知资源类型为 'unknown'（保留 name/id 快照），避免在 DAL 边界提前剥离。
const StoredAuditResourcesReadSchema = z
  .array(z.record(z.string(), z.unknown()))
  .nullish()
  .transform((raw): AuditListResourceType[] | undefined => normalizeAuditListResources(raw));

const TeamAuditReadBaseFields = {
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  tmbId: optionalNullToUndefined(EntityIdSchema),
  timestamp: PersistedDateSchema,
  event: z.string().min(1),
  metadata: nullishToDefault(z.record(z.string(), z.unknown()), () => ({}))
};

const omitUndefinedOptionalFields = <
  TScope extends TeamAuditScopeRead,
  TResources extends object | null
>({
  tmbId,
  scope,
  resources,
  ...rest
}: {
  _id: string;
  teamId: string;
  tmbId?: string;
  scope?: TScope;
  timestamp: Date;
  event: string;
  resources?: TResources;
  metadata: Record<string, unknown>;
}) => ({
  ...rest,
  ...(tmbId !== undefined ? { tmbId } : {}),
  ...(scope !== undefined ? { scope } : {}),
  ...(resources !== undefined ? { resources } : {})
});

/** 通用操作日志读路径归一化基准 Schema（兼容历史资源格式、空 metadata、缺失 scope/tmbId、跨版本未知 scope 与历史未知事件原文）。 */
export const TeamAuditReadSchema = z
  .object({
    ...TeamAuditReadBaseFields,
    scope: optionalNullToUndefined(TeamAuditScopeReadSchema),
    resources: StoredAuditResourcesReadSchema
  })
  .transform(omitUndefinedOptionalFields);
export type TeamAuditDTO = z.infer<typeof TeamAuditReadSchema>;

/**
 * 过期审计日志冷归档读契约（完整保留历史原始事件名与 resources 原始字段，显式 null 原样保留，仅省略缺省字段）。
 * 作用域维持严格枚举校验：在 pro 归档 JSONL 尚未透传 `scope` 前，未识别的跨版本作用域由 Warn & Skip 跳过并留在 MongoDB，防止归档后误删唯一副本。
 */
export const TeamAuditArchiveReadSchema = z
  .object({
    ...TeamAuditReadBaseFields,
    scope: optionalNullToUndefined(TeamAuditScopeWriteSchema),
    // 冷归档须与旧投影行为一致：显式 `resources: null` 原样保留，仅省略缺省字段。
    resources: z.array(z.record(z.string(), z.unknown())).nullish()
  })
  .transform(omitUndefinedOptionalFields);
export type TeamAuditArchiveDTO = z.infer<typeof TeamAuditArchiveReadSchema>;

/** 管理员操作只有自动执行的系统事件可以没有成员 ID。 */
export const AdminAuditLogReadSchema = z
  .object({
    ...TeamAuditReadBaseFields,
    scope: optionalNullToUndefined(TeamAuditScopeReadSchema),
    event: AdminAuditEventReadSchema,
    resources: StoredAuditResourcesReadSchema
  })
  .refine(({ tmbId, scope }) => tmbId !== undefined || scope === 'system')
  .transform(({ scope, tmbId, resources, ...rest }) => ({
    ...rest,
    ...(tmbId !== undefined ? { tmbId } : {}),
    ...(scope !== undefined ? { scope } : {}),
    ...(resources !== undefined ? { resources } : {})
  }));
export type AdminAuditLogDTO = z.infer<typeof AdminAuditLogReadSchema>;

const CreateTeamAuditBaseFields = {
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  timestamp: PersistedDateSchema.optional(),
  event: AllAuditEventWriteSchema,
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

/** 管理员审计列表与导出共用的筛选参数。 */
export type AdminAuditFilterParams = {
  dateStart?: Date;
  dateEnd?: Date;
  tmbIds?: readonly string[];
  events?: readonly AdminAuditEventEnum[];
};

export type TeamAuditRepository = {
  create: (params: { data: CreateTeamAuditWriteInput } & DbWriteOptions) => Promise<TeamAuditDTO>;
  insertMany: (
    params: { items: readonly CreateTeamAuditWriteInput[] } & DbWriteOptions
  ) => Promise<void>;
  deleteByTeam: (params: { teamId: string } & DbWriteOptions) => Promise<number>;
  /** @ob-pending [findAdminPage.system] 无成员筛选时读取系统自动变更模型的记录 */
  findAdminPage: (
    params: AdminAuditFilterParams & {
      offset?: number;
      limit?: number;
    } & DbReadOptions
  ) => Promise<{ total: number; list: AdminAuditLogDTO[] }>;
  /** @ob-pending [countAdminLogs.system] 计入系统自动变更模型的记录 */
  countAdminLogs: (params: AdminAuditFilterParams & DbReadOptions) => Promise<number>;
  /** @ob-pending [findAdminLogIds.system] 导出快照包含系统自动变更模型的记录 */
  findAdminLogIds: (
    params: AdminAuditFilterParams & {
      limit?: number;
    } & DbReadOptions
  ) => Promise<string[]>;
  /** @ob-pending [findAdminLogsByIds.system] 导出回查允许没有成员 ID 的系统模型事件 */
  findAdminLogsByIds: (
    params: {
      ids: readonly string[];
    } & DbReadOptions
  ) => Promise<AdminAuditLogDTO[]>;
  findTeamPage: (
    params: TeamAuditFilterParams & {
      offset?: number;
      limit?: number;
    } & DbReadOptions
  ) => Promise<{ total: number; list: TeamAuditDTO[] }>;
  countTeamLogs: (params: TeamAuditFilterParams & DbReadOptions) => Promise<number>;
  findTeamLogIds: (
    params: TeamAuditFilterParams & {
      limit?: number;
    } & DbReadOptions
  ) => Promise<string[]>;
  findTeamLogsByIds: (
    params: {
      teamId: string;
      ids: readonly string[];
    } & DbReadOptions
  ) => Promise<TeamAuditDTO[]>;
  findDistinctTeamIdsAtOrBefore: (
    params: { cutoffDate: Date } & DbReadOptions
  ) => Promise<string[]>;
  existsByTeamBefore: (
    params: {
      teamId: string;
      cutoffDate: Date;
    } & DbReadOptions
  ) => Promise<boolean>;
  findTeamArchivePage: (
    params: {
      teamId: string;
      cutoffDate: Date;
      cursor?: TeamAuditArchiveCursor;
      limit?: number;
    } & DbReadOptions
  ) => Promise<{ items: TeamAuditArchiveDTO[]; nextCursor?: TeamAuditArchiveCursor }>;
  deleteByTeamAndIds: (
    params: {
      teamId: string;
      ids: readonly string[];
    } & DbWriteOptions
  ) => Promise<number>;
};
