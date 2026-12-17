import z from 'zod';
import {
  SystemToolRuntimeSchema,
  SystemToolVersionSchema
} from '../../../../../core/app/tool/systemTool/type/base';
import type { AdminSystemToolDetailType } from '../../../../../core/app/tool/systemTool/type';
import {
  AdminSystemToolDetailSchema,
  AdminSystemToolListItemSchema
} from '../../../../../core/app/tool/systemTool/type';

/* ============================================================================
 * API: 获取系统工具列表
 * Route: GET /api/core/plugin/admin/tool/list
 * Method: GET
 * Description: 获取系统工具列表，支持按工具名称关键字搜索
 * Tags: ['PluginToolAdmin', 'Read']
 * ============================================================================ */

export const GetAdminSystemToolsQuery = z.object({
  searchKey: z.string().max(100).optional().meta({
    example: 'search',
    description: '工具名称搜索关键字'
  })
});
export type GetAdminSystemToolsQueryType = z.infer<typeof GetAdminSystemToolsQuery>;
export const GetAdminSystemToolsResponseSchema = z.array(AdminSystemToolListItemSchema);
export type GetAdminSystemToolsResponseType = z.infer<typeof GetAdminSystemToolsResponseSchema>;

/* ============================================================================
 * API: 获取系统工具详情
 * Route: GET /api/core/plugin/admin/tool/detail
 * Method: GET
 * Description: 管理员获取系统工具详情，支持按版本查看
 * Tags: ['系统工具管理', 'Read']
 * ============================================================================ */

export const GetAdminSystemToolDetailQuerySchema = z.object({
  toolId: z.string().meta({
    example: 'systemTool-weather',
    description: '系统工具 ID，支持系统工具、商业工具和工具集子工具 ID'
  }),
  version: z.string().optional().meta({
    example: '68ad85a7463006c963799a05',
    description: '工具版本 ID。为空时返回最新版本详情'
  })
});
export type GetAdminSystemToolDetailQueryType = z.infer<typeof GetAdminSystemToolDetailQuerySchema>;
export type GetAdminSystemToolDetailResponseType = AdminSystemToolDetailType;

/* ============================================================================
 * API: 获取系统工具版本列表
 * Route: GET /api/core/plugin/admin/tool/versions
 * Method: GET
 * Description: 管理员获取系统工具版本列表，工作流工具返回关联应用版本 ID 和版本名称
 * Tags: ['系统工具管理', 'Read']
 * ============================================================================ */

export const GetAdminSystemToolVersionsQuerySchema = z.object({
  toolId: z.string().meta({
    example: 'systemTool-weather',
    description: '系统工具 ID，支持系统工具、商业工具和工具集子工具 ID'
  })
});
export type GetAdminSystemToolVersionsQueryType = z.infer<
  typeof GetAdminSystemToolVersionsQuerySchema
>;
export const GetAdminSystemToolVersionsResponseSchema = z.array(SystemToolVersionSchema);
export type GetAdminSystemToolVersionsResponseType = z.infer<
  typeof GetAdminSystemToolVersionsResponseSchema
>;

// Update/reset tool runtime config
export const RuntimeConfigSchema = SystemToolRuntimeSchema;
export const GetToolRuntimeConfigQuerySchema = z.object({
  pluginId: z.string()
});
export type GetToolRuntimeConfigQueryType = z.infer<typeof GetToolRuntimeConfigQuerySchema>;
export const GetToolRuntimeConfigResponseSchema = z.object({
  runtimeConfig: RuntimeConfigSchema.optional()
});
export type GetToolRuntimeConfigResponseType = z.infer<typeof GetToolRuntimeConfigResponseSchema>;

export const UpdateToolRuntimeConfigBodySchema = z.object({
  pluginId: z.string(),
  runtimeConfig: RuntimeConfigSchema
});
export type UpdateToolRuntimeConfigBodyType = z.infer<typeof UpdateToolRuntimeConfigBodySchema>;

export const ResetToolRuntimeConfigBodySchema = z.object({
  pluginId: z.string()
});
export type ResetToolRuntimeConfigBodyType = z.infer<typeof ResetToolRuntimeConfigBodySchema>;

// Update Tool Order Schema
export const UpdateToolOrderBodySchema = z.object({
  plugins: z.array(
    z.object({
      pluginId: z.string().min(1).meta({
        description: '系统工具 ID',
        example: 'systemTool-googleSearch'
      }),
      pluginOrder: z.number().finite().meta({
        description: '工具排序值（服务端实际按 plugins 数组下标顺序写入排序）',
        example: 1
      })
    })
  )
});
export type UpdateToolOrderBodyType = z.infer<typeof UpdateToolOrderBodySchema>;

// Update system tool Schema
const UpdateChildToolSchema = AdminSystemToolDetailSchema.shape.children.unwrap().element.pick({
  id: true,
  systemKeyCost: true
});
const UpdateToolSecretsValSchema = z.record(z.string(), z.any()).nullable().optional();

export const UpdateSystemToolBodySchema = AdminSystemToolDetailSchema.pick({
  id: true,
  status: true,
  tags: true,
  currentCost: true,
  systemKeyCost: true,
  hasTokenFee: true,
  secretsVal: true,
  promoteTags: true,
  hideTags: true,
  originCost: true
})
  .partial()
  .extend({
    id: z.string(),
    secretsVal: UpdateToolSecretsValSchema,
    children: z.array(UpdateChildToolSchema).optional()
  });
export type UpdateSystemToolBodyType = z.infer<typeof UpdateSystemToolBodySchema>;

// Update workflow tool Schema
export const UpdateWorkflowToolBodySchema = AdminSystemToolDetailSchema.pick({
  id: true,
  status: true,
  name: true,
  avatar: true,
  intro: true,
  author: true,
  tags: true,
  userGuide: true,
  currentCost: true,
  systemKeyCost: true,
  hasTokenFee: true,
  secretsVal: true,
  promoteTags: true,
  hideTags: true,
  originCost: true
})
  .partial()
  .extend({
    id: z.string(),
    name: z.string().optional(),
    intro: z.string().optional(),
    secretsVal: UpdateToolSecretsValSchema,
    associatedPluginId: z.string().optional()
  });
export type UpdateWorkflowToolBodyType = z.infer<typeof UpdateWorkflowToolBodySchema>;

// Create app type tool
export const CreateAppToolBodySchema = UpdateWorkflowToolBodySchema.omit({
  id: true
}).extend({
  name: z.string(),
  avatar: z.string().optional(),
  intro: z.string(),
  associatedPluginId: z.string(),
  originCost: z.number().optional()
});
export type CreateAppToolBodyType = z.infer<typeof CreateAppToolBodySchema>;

/* ======= App type tool ====== */
// Get all system plugin apps
export const GetAllSystemAppsBodySchema = z.object({
  searchKey: z.string().optional()
});
export type GetAllSystemAppsBodyType = z.infer<typeof GetAllSystemAppsBodySchema>;
export const GetAllSystemAppsResponseSchema = z.array(
  z.object({
    _id: z.string(),
    avatar: z.string().optional(),
    name: z.string()
  })
);
export type GetAllSystemAppTypeToolsResponse = z.infer<typeof GetAllSystemAppsResponseSchema>;
