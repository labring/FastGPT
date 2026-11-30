import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import {
  TeamPluginInstallSourceSchema,
  type TeamPluginPolicyStatusEnum,
  TeamPluginPolicyStatusSchema
} from '@fastgpt/global/core/plugin/schema/type';
import type { DbSession } from '../../types';

const INVALID_PERSISTED_DATE = Symbol('invalid_persisted_date');

/**
 * 可选持久化时间校验 Schema：
 * - `undefined` 与 `null` 统一归一为 `undefined`；
 * - 接受有效 `Date` 或非空可解析日期字符串；
 * - 显式拒绝 `''`、纯空白、非法字符串、`NaN`、无效 `Date` 及数字/布尔等类型。
 */
export const OptionalPersistedDateSchema = z.preprocess((value) => {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? INVALID_PERSISTED_DATE : value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return INVALID_PERSISTED_DATE;
    }
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? INVALID_PERSISTED_DATE : parsed;
  }
  return INVALID_PERSISTED_DATE;
}, z.date().optional());

export const TeamInstalledPluginPackageSourceReadSchema = z.object({
  marketplaceToolId: optionalNullToUndefined(z.string()),
  marketplaceSource: optionalNullToUndefined(z.string()),
  downloadUrlHash: optionalNullToUndefined(z.string()),
  uploadedFileName: optionalNullToUndefined(z.string())
});
export type TeamInstalledPluginPackageSourceDTO = z.infer<
  typeof TeamInstalledPluginPackageSourceReadSchema
>;

export const TeamInstalledPluginPackageSourceWriteSchema = z.object({
  marketplaceToolId: z.string().optional(),
  marketplaceSource: z.string().optional(),
  downloadUrlHash: z.string().optional(),
  uploadedFileName: z.string().optional()
});
export type TeamInstalledPluginPackageSourceInput = z.input<
  typeof TeamInstalledPluginPackageSourceWriteSchema
>;

/**
 * TeamInstalledPlugin 读路径归一化基准 Schema（兼容历史缺失或 `null` 字段，
 * 将可选 `null` 归一为 `undefined`，缺失/`null` 的 `pluginType` 归一为 `'tool'`、
 * `confirmedPermissions` 归一为 `[]`）。
 */
export const TeamInstalledPluginDomainReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  pluginType: z.preprocess(
    (val) => (val === null || val === undefined ? 'tool' : val),
    z.literal('tool')
  ),
  pluginId: z.string().min(1),
  version: optionalNullToUndefined(z.string()),
  etag: optionalNullToUndefined(z.string()),
  installSource: optionalNullToUndefined(TeamPluginInstallSourceSchema),
  status: optionalNullToUndefined(TeamPluginPolicyStatusSchema),
  packageSource: optionalNullToUndefined(TeamInstalledPluginPackageSourceReadSchema),
  confirmedPermissions: z
    .array(z.string())
    .nullish()
    .transform((val) => val ?? []),
  permissionsConfirmedAt: OptionalPersistedDateSchema,
  installedByTmbId: optionalNullToUndefined(z.string()),
  installedAt: OptionalPersistedDateSchema,
  updatedByTmbId: optionalNullToUndefined(z.string()),
  updatedAt: OptionalPersistedDateSchema,
  deletedByTmbId: optionalNullToUndefined(z.string()),
  deletedAt: OptionalPersistedDateSchema,
  createTime: OptionalPersistedDateSchema,
  updateTime: OptionalPersistedDateSchema,
  installed: optionalNullToUndefined(z.boolean())
});
export type TeamInstalledPluginDomainDTO = z.infer<typeof TeamInstalledPluginDomainReadSchema>;

export const UpsertTeamInstalledPluginWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  pluginId: z.string().min(1),
  version: z.string().optional(),
  etag: z.string().optional(),
  installSource: TeamPluginInstallSourceSchema,
  confirmedPermissions: z.array(z.string()).default([]),
  packageSource: TeamInstalledPluginPackageSourceWriteSchema.optional(),
  tmbId: z.string().min(1),
  now: z.date().optional()
});
export type UpsertTeamInstalledPluginWriteInput = z.input<
  typeof UpsertTeamInstalledPluginWriteSchema
>;

export const MarkTeamInstalledPluginDeletedWriteSchema = z.object({
  teamId: EntityIdStringSchema,
  pluginId: z.string().min(1),
  deletedByTmbId: z.string().min(1),
  now: z.date().optional()
});
export type MarkTeamInstalledPluginDeletedWriteInput = z.input<
  typeof MarkTeamInstalledPluginDeletedWriteSchema
>;

export type TeamInstalledPluginRepository = {
  findById: (params: {
    id: string;
    teamId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<TeamInstalledPluginDomainDTO | null>;
  findByTeamAndPlugin: (params: {
    teamId: string;
    pluginId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<TeamInstalledPluginDomainDTO | null>;
  listByTeam: (params: {
    teamId: string;
    status?: `${TeamPluginPolicyStatusEnum}` | TeamPluginPolicyStatusEnum;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<TeamInstalledPluginDomainDTO[]>;
  upsertInstalled: (params: {
    data: UpsertTeamInstalledPluginWriteInput;
    tx?: DbSession;
  }) => Promise<TeamInstalledPluginDomainDTO>;
  markDeleted: (params: {
    data: MarkTeamInstalledPluginDeletedWriteInput;
    tx?: DbSession;
  }) => Promise<TeamInstalledPluginDomainDTO | null>;
};
