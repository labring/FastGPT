import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import {
  TeamInstalledPluginSchema,
  TeamPluginInstallSourceReadSchema,
  TeamPluginInstallSourceWriteSchema,
  TeamPluginPolicyStatusReadSchema
} from '@fastgpt/global/core/plugin/schema/type';
import { PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

export const TeamInstalledPluginPackageSourceWriteSchema =
  TeamInstalledPluginSchema.shape.packageSource.unwrap();
export type TeamInstalledPluginPackageSourceInput = z.input<
  typeof TeamInstalledPluginPackageSourceWriteSchema
>;

export const TeamInstalledPluginPackageSourceReadSchema = z.object({
  marketplaceToolId: optionalNullToUndefined(
    TeamInstalledPluginPackageSourceWriteSchema.shape.marketplaceToolId.unwrap()
  ),
  marketplaceSource: optionalNullToUndefined(
    TeamInstalledPluginPackageSourceWriteSchema.shape.marketplaceSource.unwrap()
  ),
  downloadUrlHash: optionalNullToUndefined(
    TeamInstalledPluginPackageSourceWriteSchema.shape.downloadUrlHash.unwrap()
  ),
  uploadedFileName: optionalNullToUndefined(
    TeamInstalledPluginPackageSourceWriteSchema.shape.uploadedFileName.unwrap()
  )
});
export type TeamInstalledPluginPackageSourceDTO = z.infer<
  typeof TeamInstalledPluginPackageSourceReadSchema
>;

/**
 * TeamInstalledPlugin 读路径归一化基准 Schema（兼容历史缺失或 `null` 字段，
 * 将可选 `null` 归一为 `undefined`，缺失/`null` 的 `pluginType` 归一为 `'tool'`、
 * `confirmedPermissions` 归一为 `[]`；未知 `installSource` 降级为 `undefined`，
 * 显式未知 `status` 降级为 `'unknown'` 以便上游 fail-closed，同时保留缺失/`null` 为 `undefined`）。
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
  installSource: TeamPluginInstallSourceReadSchema,
  status: optionalNullToUndefined(TeamPluginPolicyStatusReadSchema),
  packageSource: optionalNullToUndefined(TeamInstalledPluginPackageSourceReadSchema),
  confirmedPermissions: z
    .array(z.string())
    .nullish()
    .transform((val) => val ?? []),
  permissionsConfirmedAt: optionalNullToUndefined(PersistedDateSchema),
  installedByTmbId: optionalNullToUndefined(z.string()),
  installedAt: optionalNullToUndefined(PersistedDateSchema),
  updatedByTmbId: optionalNullToUndefined(z.string()),
  updatedAt: optionalNullToUndefined(PersistedDateSchema),
  deletedByTmbId: optionalNullToUndefined(z.string()),
  deletedAt: optionalNullToUndefined(PersistedDateSchema),
  createTime: optionalNullToUndefined(PersistedDateSchema),
  updateTime: optionalNullToUndefined(PersistedDateSchema),
  installed: optionalNullToUndefined(z.boolean())
});
export type TeamInstalledPluginDomainDTO = z.infer<typeof TeamInstalledPluginDomainReadSchema>;

/** 管理员升级检查游标分页使用的窄视图，仅保留可用性汇总所需的最小标识与版本字段。 */
export const TeamInstalledPluginAvailabilityReadSchema = TeamInstalledPluginDomainReadSchema.pick({
  _id: true,
  teamId: true,
  pluginId: true,
  version: true,
  etag: true
});
export type TeamInstalledPluginAvailabilityDTO = z.infer<
  typeof TeamInstalledPluginAvailabilityReadSchema
>;

export const UpsertTeamInstalledPluginWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  pluginId: z.string().min(1),
  version: z.string().optional(),
  etag: z.string().optional(),
  installSource: TeamPluginInstallSourceWriteSchema,
  confirmedPermissions: z.array(z.string()).default([]),
  packageSource: TeamInstalledPluginPackageSourceWriteSchema.optional(),
  tmbId: z.string().min(1),
  now: PersistedDateSchema.optional()
});
export type UpsertTeamInstalledPluginWriteInput = z.input<
  typeof UpsertTeamInstalledPluginWriteSchema
>;

export const MarkTeamInstalledPluginDeletedWriteSchema = z.object({
  teamId: EntityIdStringSchema,
  pluginId: z.string().min(1),
  deletedByTmbId: z.string().min(1),
  now: PersistedDateSchema.optional()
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
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<TeamInstalledPluginDomainDTO[]>;
  /**
   * 按 `_id` 稳定唯一游标分页扫描全站处于安装态的团队插件窄视图（兼容历史仅写 `installed` 且 `status` 缺失或为 `null` 的记录，排除已删除与未知状态）。
   * 返回按 `_id` 升序排列的当前页记录与续页游标 `nextCursor`（取本批实际扫描的最后一条原始文档 `_id`）；
   * 非法 `afterId` 返回空页；`limit` 由基类按 `[1, maxLimit]` 归一化。
   * 当前由 MongoDB 仓储实现，OceanBase 适配由独立流水线补齐后再收紧为必需。
   */
  listInstalledPage?: (params?: {
    afterId?: string;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<{
    items: TeamInstalledPluginAvailabilityDTO[];
    nextCursor?: string;
  }>;
  upsertInstalled: (params: {
    data: UpsertTeamInstalledPluginWriteInput;
    tx?: DbSession;
  }) => Promise<TeamInstalledPluginDomainDTO>;
  markDeleted: (params: {
    data: MarkTeamInstalledPluginDeletedWriteInput;
    tx?: DbSession;
  }) => Promise<TeamInstalledPluginDomainDTO | null>;
};
