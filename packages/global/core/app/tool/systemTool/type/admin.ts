// admin 系统管理员视角看到的系统工具的类型

import z from 'zod';
import {
  SystemToolBaseSchema,
  SystemToolDetailSchema,
  SystemToolSystemSecretStatusReadSchema
} from './base';
import { PluginStatusSchema, PluginTextSchema } from '../../../../plugin/type';
import { PluginEnginesSchema } from '../../../../../sdk/fastgpt-plugin';

export const AdminSystemToolListItemSchema = z.object({
  ...SystemToolBaseSchema.shape,
  // 基础信息
  status: PluginStatusSchema.meta({ description: '工具的状态' }),
  // source: z.string().meta({ description: '工具的来源, system 或 teamId' }),
  isToolSet: z.boolean().meta({ description: '是否为工具集' }),
  avatar: z.string().optional().meta({ description: '工具的图标' }),
  name: PluginTextSchema.meta({ description: '工具的名称' }),
  intro: PluginTextSchema.meta({ description: '工具的简介' }),
  author: z.string().meta({ description: '工具的作者' }),
  tags: z.array(z.string()).meta({ description: '工具的标签' }),
  pluginOrder: z.number().optional().meta({ description: '工具的排序字段' }),
  originCost: z.number().optional().meta({ description: '工具的原始费用' }),
  currentCost: z.number().meta({ description: '当前使用的费用' }),
  systemKeyCost: z.number().meta({ description: '系统密钥的费用' }),
  hasTokenFee: z.boolean().meta({ description: '是否有系统密钥费用' }),
  systemSecretStatus: SystemToolSystemSecretStatusReadSchema.meta({
    description: '系统密钥配置状态'
  }),
  engines: PluginEnginesSchema.optional().meta({
    description: '插件声明的运行环境版本要求'
  }),
  compatible: z.boolean().optional().meta({
    description: '当前插件版本是否兼容当前 fastgpt-plugin 服务版本'
  })
});

export type AdminSystemToolListItemType = z.infer<typeof AdminSystemToolListItemSchema>;

export const AdminSystemToolChildDetailSchema = z.object({
  id: z.string(),
  name: PluginTextSchema,
  description: PluginTextSchema.optional(),
  icon: z.string().optional(),
  currentCost: z.number().meta({ description: '当前使用的费用' }),
  systemKeyCost: z.number().meta({ description: '系统密钥的费用' })
  // inputs: z.array(FlowNodeInputItemTypeSchema),
  // outputs: z.array(FlowNodeOutputItemTypeSchema)
});

export type AdminSystemToolChildDetailType = z.infer<typeof AdminSystemToolChildDetailSchema>;

/** 系统工具的详细信息 */
export const AdminSystemToolDetailSchema = z.object({
  ...SystemToolDetailSchema.omit({
    inputSchema: true,
    outputSchema: true,
    isLatestVersion: true,
    children: true
  }).shape,
  children: z.array(AdminSystemToolChildDetailSchema).optional()
});

export type AdminSystemToolDetailType = z.infer<typeof AdminSystemToolDetailSchema>;
