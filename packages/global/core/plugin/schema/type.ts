import z from 'zod';
import { optionalFallbackEnum, strictEnum } from '../../../common/zod/enum';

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

export const TeamPluginRegistrySourceSchema = strictEnum(TeamPluginRegistrySourceEnum, {
  reason: '团队插件注册来源写契约与来源隔离强校验'
});
export const TeamPluginInstallSourceSchema = strictEnum(TeamPluginInstallSourceEnum, {
  reason: '团队插件安装来源写契约强校验；读路径经 optionalFallbackEnum 降级'
});
export const TeamPluginPolicyStatusSchema = strictEnum(TeamPluginPolicyStatusEnum, {
  reason: '团队插件策略状态写契约与账本状态强校验；读路径经 optionalFallbackEnum 降级'
});

export const TeamInstalledPluginSchema = z.object({
  _id: z.string(),
  teamId: z.string(),
  pluginType: z.literal('tool').default('tool'),
  pluginId: z.string(),
  version: z.string().optional(),
  etag: z.string().optional(),
  installSource: optionalFallbackEnum(TeamPluginInstallSourceEnum),
  status: optionalFallbackEnum(TeamPluginPolicyStatusEnum),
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
