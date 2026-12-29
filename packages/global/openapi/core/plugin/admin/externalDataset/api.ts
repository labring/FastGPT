import z from 'zod';
import { PluginTextSchema } from '../../../../../core/plugin/type';

/* ============================================================================
 * API: 获取已安装的第三方知识库插件列表（管理端）
 * Route: GET /api/core/plugin/admin/externalDataset/list
 * Method: GET
 * Description: 返回全部已安装（含已停用）第三方知识库插件及当前被引用的活跃知识库数量
 * Tags: ['PluginAdmin', 'Read']
 * ============================================================================ */

export const AdminExternalDatasetPluginItemSchema = z.object({
  pluginId: z.string().meta({ description: '插件 ID', example: 'dify' }),
  version: z.string().meta({ description: '当前版本号', example: '1.0.0' }),
  etag: z.string().optional().meta({
    description: '插件包内容标识，用于识别同版本重发包更新',
    example: 'sha256:abc123'
  }),
  name: PluginTextSchema.meta({
    description: '插件名称',
    example: { en: 'Dify Knowledge Base', 'zh-CN': 'Dify 知识库' }
  }),
  description: PluginTextSchema.optional().meta({
    description: '插件简介',
    example: { en: 'Connect to Dify knowledge bases', 'zh-CN': '连接 Dify 知识库' }
  }),
  avatar: z.string().optional().meta({
    description: '插件图标 URL',
    example: 'https://example.com/icons/dify.svg'
  }),
  installationStatus: z.string().optional().meta({
    description: '安装状态（active / disabled）',
    example: 'active'
  }),
  referencedDatasetCount: z.number().int().nonnegative().meta({
    description: '当前活跃引用该插件的知识库数量',
    example: 2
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
 * Method: POST
 * Description: 软停用指定第三方知识库插件（不级联删除已有知识库），返回受影响知识库数量
 * Tags: ['PluginAdmin', 'Update']
 * ============================================================================ */

export const DisableExternalDatasetPluginBodySchema = z.object({
  pluginId: z.string().trim().min(1).meta({ description: '第三方知识库插件 ID', example: 'dify' })
});
export type DisableExternalDatasetPluginBodyType = z.infer<
  typeof DisableExternalDatasetPluginBodySchema
>;

export const DisableExternalDatasetPluginResponseSchema = z
  .object({
    pluginId: z.string().meta({ description: '已停用的第三方知识库插件 ID', example: 'dify' }),
    referencedDatasetCount: z.number().int().nonnegative().meta({
      description: '当前仍活跃引用该插件的知识库数量（停用不会级联删除已有知识库）',
      example: 2
    })
  })
  .meta({ description: '停用第三方知识库插件响应' });
export type DisableExternalDatasetPluginResponseType = z.infer<
  typeof DisableExternalDatasetPluginResponseSchema
>;

/* ============================================================================
 * API: 恢复已停用的第三方知识库插件（管理端）
 * Route: POST /api/core/plugin/admin/externalDataset/restore
 * Method: POST
 * Description: 恢复已停用的第三方知识库插件，已有知识库自动恢复可用
 * Tags: ['PluginAdmin', 'Update']
 * ============================================================================ */

export const RestoreExternalDatasetPluginBodySchema = z.object({
  pluginId: z.string().trim().min(1).meta({ description: '第三方知识库插件 ID', example: 'dify' })
});
export type RestoreExternalDatasetPluginBodyType = z.infer<
  typeof RestoreExternalDatasetPluginBodySchema
>;

export const RestoreExternalDatasetPluginResponseSchema = z
  .object({
    pluginId: z.string().meta({ description: '已恢复启用的第三方知识库插件 ID', example: 'dify' })
  })
  .meta({ description: '恢复第三方知识库插件响应' });
export type RestoreExternalDatasetPluginResponseType = z.infer<
  typeof RestoreExternalDatasetPluginResponseSchema
>;

/* ============================================================================
 * API: 更新第三方知识库插件展示顺序（管理端）
 * Route: PUT /api/core/plugin/admin/externalDataset/updateOrder
 * Method: PUT
 * Description: 按拖拽后的数组顺序批量保存第三方知识库插件的展示顺序
 * Tags: ['PluginAdmin', 'Update']
 * ============================================================================ */

export const UpdateExternalDatasetPluginOrderBodySchema = z.object({
  pluginIds: z
    .array(
      z.string().trim().min(1).meta({
        description: '第三方知识库插件 ID',
        example: 'dify-dataset'
      })
    )
    .meta({
      description: '按期望展示顺序排列的第三方知识库插件 ID 列表',
      example: ['dify-dataset', 'ragflow-dataset']
    })
});
export type UpdateExternalDatasetPluginOrderBodyType = z.infer<
  typeof UpdateExternalDatasetPluginOrderBodySchema
>;
