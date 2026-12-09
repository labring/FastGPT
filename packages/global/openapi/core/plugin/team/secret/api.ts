import z from 'zod';
import { EntityIdStringSchema } from '../../../../../common/string/entityId';
import {
  PluginToolSecretCollaboratorTargetSchema,
  PluginToolSecretDescriptionSchema,
  PluginToolSecretMaskedValuesSchema,
  PluginToolSecretNameSchema,
  PluginToolSecretWriteValuesSchema
} from '../../../../../core/plugin/secret/type';
import { GetTeamToolDetailSourceSchema } from '../tool/api';

/* ============================================================================
 * 共享展示 DTO
 * ============================================================================ */

export const PluginToolSecretOwnerSchema = z.object({
  tmbId: EntityIdStringSchema.meta({
    example: '68ad85a7463006c963799a01',
    description: '创建者成员 ID'
  }),
  name: z.string().meta({
    example: 'Violetjam',
    description: '创建者展示名称'
  }),
  avatar: z.string().optional().meta({
    example: '/icon/logo.svg',
    description: '创建者头像'
  })
});
export type PluginToolSecretOwnerType = z.infer<typeof PluginToolSecretOwnerSchema>;

export const PluginToolSecretCollaboratorItemSchema = z.object({
  tmbId: EntityIdStringSchema.optional().meta({
    example: '68ad85a7463006c963799a01',
    description: '协作成员 ID（成员、群组、部门三选一）'
  }),
  groupId: EntityIdStringSchema.optional().meta({
    example: '68ad85a7463006c963799a02',
    description: '协作群组 ID（成员、群组、部门三选一）'
  }),
  orgId: EntityIdStringSchema.optional().meta({
    example: '68ad85a7463006c963799a03',
    description: '协作部门 ID（成员、群组、部门三选一）'
  }),
  name: z.string().meta({
    example: '张三',
    description: '协作者（成员/群组/部门）展示名称'
  }),
  avatar: z.string().optional().meta({
    example: '/icon/logo.svg',
    description: '协作者头像'
  })
});
export type PluginToolSecretCollaboratorItemType = z.infer<
  typeof PluginToolSecretCollaboratorItemSchema
>;

export const PluginToolSecretListItemSchema = z.object({
  id: EntityIdStringSchema.meta({
    example: '68ad85a7463006c963799a10',
    description: '密钥唯一 ID'
  }),
  name: z.string().meta({
    example: '生产环境 Key',
    description: '密钥名称'
  }),
  description: z.string().optional().meta({
    example: '用于线上客服工作流',
    description: '密钥备注描述'
  }),
  isShared: z.boolean().meta({
    example: true,
    description: '是否已共享给其他成员/群组/部门（true 展示「共享」标签，false 展示「私有」标签）'
  }),
  isOwner: z.boolean().meta({
    example: true,
    description: '当前成员是否为该密钥的创建者（仅创建者可编辑与删除）'
  }),
  owner: PluginToolSecretOwnerSchema,
  available: z.boolean().meta({
    example: true,
    description: '该密钥是否满足目标工具版本的全部必填 secretSchema 字段'
  }),
  missingRequiredKeys: z.array(z.string()).meta({
    example: [],
    description: '相对目标工具版本缺失的必填字段 key 列表'
  }),
  createTime: z.string().meta({
    example: '2026-12-02T10:00:00.000Z',
    description: '创建时间（ISO 字符串）'
  }),
  updateTime: z.string().meta({
    example: '2026-12-02T10:00:00.000Z',
    description: '更新时间（ISO 字符串）'
  })
});
export type PluginToolSecretListItemType = z.infer<typeof PluginToolSecretListItemSchema>;

/** 节点当前已绑定密钥的脱敏状态回显（支持协作者查看他人私有密钥的已配置态）。 */
export const SelectedPluginToolSecretStatusSchema = z.object({
  id: EntityIdStringSchema.meta({
    example: '68ad85a7463006c963799a10',
    description: '节点已绑定的密钥 ID'
  }),
  exists: z.boolean().meta({
    example: true,
    description: '密钥是否存在（false 表示已被删除或无权回显，插件应回到未激活状态）'
  }),
  available: z.boolean().meta({
    example: true,
    description: '密钥是否满足当前工具版本的全部必填字段（false 时插件应回到未激活状态）'
  }),
  missingRequiredKeys: z.array(z.string()).meta({
    example: [],
    description: '缺失的必填字段 key 列表'
  }),
  name: z.string().optional().meta({
    example: '我的密钥1',
    description: '密钥名称（存在时返回）'
  }),
  isShared: z.boolean().optional().meta({
    example: true,
    description: '该绑定密钥是否已共享给团队成员'
  }),
  isOwner: z.boolean().optional().meta({
    example: false,
    description: '当前成员是否为该绑定密钥的创建者'
  }),
  owner: PluginToolSecretOwnerSchema.optional().meta({
    example: { tmbId: '68ad85a7463006c963799a01', name: 'Violetjam', avatar: '/icon/logo.svg' },
    description: '该绑定密钥的创建者信息'
  })
});
export type SelectedPluginToolSecretStatusType = z.infer<
  typeof SelectedPluginToolSecretStatusSchema
>;

/* ============================================================================
 * API: 获取工具可用密钥列表
 * Route: GET /api/core/plugin/team/secret/list
 * Method: GET
 * Description: 查询当前用户在目标工具下可用的个人密钥与团队共享密钥元数据列表（不含密文）
 * Tags: PluginTeam
 * ============================================================================ */

export const ListPluginToolSecretsQuerySchema = z.object({
  pluginId: z.string().min(1).meta({
    example: 'systemTool-dalle3',
    description: '工具 ID（工具集子工具自动归一到父级 pluginId）'
  }),
  source: GetTeamToolDetailSourceSchema.optional().meta({
    example: 'system',
    description: '工具来源，默认 system'
  }),
  version: z.string().optional().meta({
    example: '1.0.0',
    description: '目标工具版本；传入时按该版本 secretSchema 校验字段完整性'
  }),
  selectedSecretId: EntityIdStringSchema.optional().meta({
    example: '68ad85a7463006c963799a10',
    description: '节点当前已绑定的 secretId，用于回显脱敏状态及校验是否失效'
  }),
  appId: EntityIdStringSchema.optional().meta({
    example: '68ad85a7463006c963799a20',
    description: '当前正在编辑的应用 ID；用于校验无直接使用权的他人私有密钥是否合法绑定在当前应用'
  })
});
export type ListPluginToolSecretsQueryType = z.infer<typeof ListPluginToolSecretsQuerySchema>;

export const ListPluginToolSecretsResponseSchema = z.object({
  mySecrets: z.array(PluginToolSecretListItemSchema).meta({
    example: [],
    description: '当前成员自己创建的密钥列表（含私有与已共享）'
  }),
  teamSecrets: z.array(PluginToolSecretListItemSchema).meta({
    example: [],
    description: '团队内其他成员共享给当前成员的密钥列表'
  }),
  selectedSecretStatus: SelectedPluginToolSecretStatusSchema.optional().meta({
    example: {
      id: '68ad85a7463006c963799a10',
      exists: true,
      available: true,
      missingRequiredKeys: [],
      name: '我的密钥1',
      isShared: false,
      isOwner: false
    },
    description: '当请求携带 selectedSecretId 时，返回该绑定密钥的存在性与版本兼容性状态'
  })
});
export type ListPluginToolSecretsResponseType = z.infer<typeof ListPluginToolSecretsResponseSchema>;

/* ============================================================================
 * API: 获取单套密钥脱敏编辑详情（仅创建者本人）
 * Route: GET /api/core/plugin/team/secret/detail
 * Method: GET
 * Description: 获取单套密钥的脱敏编辑详情（仅创建者本人可访问，密文字段返回占位符）
 * Tags: PluginTeam
 * ============================================================================ */

export const GetPluginToolSecretDetailQuerySchema = z.object({
  id: EntityIdStringSchema.meta({
    example: '68ad85a7463006c963799a10',
    description: '密钥 ID'
  }),
  version: z.string().optional().meta({
    example: '1.0.0',
    description: '目标工具版本，用于按该版本 secretSchema 脱敏密文字段'
  })
});
export type GetPluginToolSecretDetailQueryType = z.infer<
  typeof GetPluginToolSecretDetailQuerySchema
>;

export const GetPluginToolSecretDetailResponseSchema = z.object({
  id: EntityIdStringSchema.meta({
    example: '68ad85a7463006c963799a10',
    description: '密钥唯一 ID'
  }),
  pluginId: z.string().min(1).meta({
    example: 'systemTool-dalle3',
    description: '归一化后的父级工具 ID'
  }),
  source: z.string().min(1).meta({
    example: 'system',
    description: '工具来源'
  }),
  name: z.string().meta({
    example: '生产环境 Key',
    description: '密钥名称'
  }),
  description: z.string().optional().meta({
    example: '用于线上客服工作流',
    description: '密钥备注描述'
  }),
  isShared: z.boolean().meta({
    example: true,
    description: '是否已共享给其他成员/群组/部门'
  }),
  collaborators: z.array(PluginToolSecretCollaboratorItemSchema).meta({
    example: [{ tmbId: '68ad85a7463006c963799a01', name: '张三', avatar: '/icon/logo.svg' }],
    description: '已授予使用权的细粒度协作者列表（成员/群组/部门）'
  }),
  secretsVal: PluginToolSecretMaskedValuesSchema,
  createTime: z.string().meta({
    example: '2026-12-02T10:00:00.000Z',
    description: '创建时间（ISO 字符串）'
  }),
  updateTime: z.string().meta({
    example: '2026-12-02T10:00:00.000Z',
    description: '更新时间（ISO 字符串）'
  })
});
export type GetPluginToolSecretDetailResponseType = z.infer<
  typeof GetPluginToolSecretDetailResponseSchema
>;

/* ============================================================================
 * API: 新增工具密钥（任意团队成员）
 * Route: POST /api/core/plugin/team/secret/create
 * Method: POST
 * Description: 为指定工具创建命名密钥（任意团队成员可创建，可设为私有或团队共享）
 * Tags: PluginTeam
 * ============================================================================ */

export const CreatePluginToolSecretBodySchema = z.object({
  toolId: z.string().min(1).meta({
    example: 'systemTool-dalle3',
    description: '工具 ID（工具集子工具自动归一到父级 pluginId）'
  }),
  source: GetTeamToolDetailSourceSchema.optional().meta({
    example: 'system',
    description: '工具来源，默认 system'
  }),
  version: z.string().optional().meta({
    example: '1.0.0',
    description: '创建表单参考的工具版本，用于校验 secretSchema 必填项并识别密文字段'
  }),
  name: PluginToolSecretNameSchema,
  description: PluginToolSecretDescriptionSchema.optional(),
  collaborators: z
    .array(PluginToolSecretCollaboratorTargetSchema)
    .default([])
    .meta({
      example: [{ tmbId: '68ad85a7463006c963799a01' }],
      description: '初始分享的细粒度协作者目标列表（为空表示私有，仅本人可用）'
    }),
  secretsVal: PluginToolSecretWriteValuesSchema
});
export type CreatePluginToolSecretBodyType = z.infer<typeof CreatePluginToolSecretBodySchema>;
export type CreatePluginToolSecretBodyInputType = z.input<typeof CreatePluginToolSecretBodySchema>;

/* ============================================================================
 * API: 更新工具密钥（仅创建者本人）
 * Route: PUT /api/core/plugin/team/secret/update
 * Method: PUT
 * Description: 更新密钥名称、描述、分享范围或加密字段（仅创建者本人可修改）
 * Tags: PluginTeam
 * ============================================================================ */

export const UpdatePluginToolSecretBodySchema = z.object({
  id: EntityIdStringSchema.meta({
    example: '68ad85a7463006c963799a10',
    description: '密钥 ID'
  }),
  version: z.string().optional().meta({
    example: '1.0.0',
    description: '编辑表单参考的工具版本，用于识别密文字段与校验必填项'
  }),
  name: PluginToolSecretNameSchema.optional(),
  description: PluginToolSecretDescriptionSchema.optional(),
  collaborators: z
    .array(PluginToolSecretCollaboratorTargetSchema)
    .optional()
    .meta({
      example: [{ groupId: '68ad85a7463006c963799a02' }],
      description: '更新后的细粒度协作者列表（传入则全量替换分享范围，传空数组收回所有分享）'
    }),
  secretsVal: PluginToolSecretWriteValuesSchema.optional()
});
export type UpdatePluginToolSecretBodyType = z.infer<typeof UpdatePluginToolSecretBodySchema>;

/* ============================================================================
 * API: 删除工具密钥（仅创建者本人）
 * Route: DELETE /api/core/plugin/team/secret/delete
 * Method: DELETE
 * Description: 删除指定工具密钥（仅创建者本人可删除）
 * Tags: PluginTeam
 * ============================================================================ */

export const DeletePluginToolSecretQuerySchema = z.object({
  id: EntityIdStringSchema.meta({
    example: '68ad85a7463006c963799a10',
    description: '待删除的密钥 ID'
  })
});
export type DeletePluginToolSecretQueryType = z.infer<typeof DeletePluginToolSecretQuerySchema>;
