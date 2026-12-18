import z from 'zod';
import { optionalNullToUndefined } from '../../../common/zod';
import { fallbackEnum, optionalFallbackEnum, strictEnum } from '../../../common/zod/enum';

export enum TeamPluginRegistrySourceEnum {
  system = 'system',
  team = 'team'
}

export enum TeamPluginInstallSourceEnum {
  marketplace = 'marketplace',
  upload = 'upload'
}

export enum TeamPluginPolicyStatusEnum {
  installed = 'installed',
  deleted = 'deleted'
}

/** 团队插件注册来源读契约：仅展示/响应使用，缺失或跨版本未知来源安全降级为 `undefined`。 */
export const TeamPluginRegistrySourceReadSchema = optionalFallbackEnum(
  TeamPluginRegistrySourceEnum
);

/** 团队插件安装来源写契约：持久化写入仅接受受支持的安装来源。 */
export const TeamPluginInstallSourceWriteSchema = strictEnum(TeamPluginInstallSourceEnum, {
  reason: '团队插件账本写入安装来源决定包溯源语义，仅接受受支持的安装来源'
});

/** 团队插件安装来源读契约：历史缺失、null 或跨版本未知来源安全降级为 `undefined`。 */
export const TeamPluginInstallSourceReadSchema = optionalFallbackEnum(TeamPluginInstallSourceEnum);

/**
 * 团队插件策略状态读契约：显式未知状态（如未来新增 `suspended`）降级为 `'unknown'`，
 * 以便上游策略校验按 fail-closed 拒绝执行；可选字段须在外层用 `optionalNullToUndefined`
 * 保留历史缺失/`null` 为 `undefined`（维持 v4.14.10 `installed` 布尔兼容）。
 */
export const TeamPluginPolicyStatusReadSchema = fallbackEnum(TeamPluginPolicyStatusEnum);

export const TeamInstalledPluginSchema = z.object({
  _id: z.string(),
  teamId: z.string(),
  pluginType: z.literal('tool').default('tool'),
  pluginId: z.string(),
  version: z.string().optional(),
  etag: z.string().optional(),
  installSource: TeamPluginInstallSourceReadSchema,
  status: optionalNullToUndefined(TeamPluginPolicyStatusReadSchema),
  packageSource: z
    .object({
      marketplaceToolId: z.string().optional(),
      marketplaceSource: z.string().optional(),
      downloadUrlHash: z.string().optional(),
      uploadedFileName: z.string().optional()
    })
    .optional(),
  confirmedPermissions: z.array(z.string()).optional(),
  permissionsConfirmedAt: z.date().optional(),
  installedByTmbId: z.string().optional(),
  installedAt: z.date().optional(),
  updatedByTmbId: z.string().optional(),
  updatedAt: z.date().optional(),
  deletedByTmbId: z.string().optional(),
  deletedAt: z.date().optional(),
  createTime: z.date().optional(),
  updateTime: z.date().optional(),
  installed: z.boolean().optional()
});
export type TeamInstalledPluginSchemaType = z.infer<typeof TeamInstalledPluginSchema>;
