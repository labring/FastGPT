import z from 'zod';
import { PluginTextSchema } from '../../../../../core/plugin/type';

/* ============================================================================
 * API: 获取已安装的第三方知识库插件列表（管理端）
 * Route: GET /api/core/plugin/admin/externalDataset/list
 * ============================================================================ */

export const AdminExternalDatasetPluginItemSchema = z.object({
  pluginId: z.string().meta({ description: '插件 ID', example: 'dify' }),
  version: z.string().meta({ description: '当前版本号', example: '1.0.0' }),
  name: PluginTextSchema.meta({ description: '插件名称' }),
  description: PluginTextSchema.optional().meta({ description: '插件简介' }),
  avatar: z.string().optional().meta({ description: '插件图标 URL' }),
  installationStatus: z.string().optional().meta({ description: '安装状态（active / disabled）' }),
  referencedDatasetCount: z.number().int().nonnegative().meta({
    description: '当前活跃引用该插件的知识库数量'
  })
});
export type AdminExternalDatasetPluginItemType = z.infer<
  typeof AdminExternalDatasetPluginItemSchema
>;

export const GetAdminExternalDatasetPluginListResponseSchema = z.array(
  AdminExternalDatasetPluginItemSchema
);
export type GetAdminExternalDatasetPluginListResponseType = z.infer<
  typeof GetAdminExternalDatasetPluginListResponseSchema
>;

/* ============================================================================
 * API: 停用第三方知识库插件（管理端）
 * Route: POST /api/core/plugin/admin/externalDataset/disable
 * ============================================================================ */

export const DisableExternalDatasetPluginBodySchema = z.object({
  pluginId: z.string().trim().min(1).meta({ description: '第三方知识库插件 ID', example: 'dify' })
});
export type DisableExternalDatasetPluginBodyType = z.infer<
  typeof DisableExternalDatasetPluginBodySchema
>;

export const DisableExternalDatasetPluginResponseSchema = z.object({
  pluginId: z.string(),
  referencedDatasetCount: z.number().int().nonnegative()
});
export type DisableExternalDatasetPluginResponseType = z.infer<
  typeof DisableExternalDatasetPluginResponseSchema
>;

/* ============================================================================
 * API: 恢复已停用的第三方知识库插件（管理端）
 * Route: POST /api/core/plugin/admin/externalDataset/restore
 * ============================================================================ */

export const RestoreExternalDatasetPluginBodySchema = z.object({
  pluginId: z.string().trim().min(1).meta({ description: '第三方知识库插件 ID', example: 'dify' })
});
export type RestoreExternalDatasetPluginBodyType = z.infer<
  typeof RestoreExternalDatasetPluginBodySchema
>;

export const RestoreExternalDatasetPluginResponseSchema = z.object({
  pluginId: z.string()
});
export type RestoreExternalDatasetPluginResponseType = z.infer<
  typeof RestoreExternalDatasetPluginResponseSchema
>;
