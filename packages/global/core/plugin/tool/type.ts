import z from 'zod';
import { fallbackEnum } from '../../../common/zod/enum';
import { PluginStatusEnum, PluginStatusSchema } from '../type';
import { UserTagsSchema } from '../../../support/user/type';

// 无论哪种 Tool，都会有这一层配置
export const SystemToolBasicConfigSchema = z.object({
  status: PluginStatusSchema.optional().default(PluginStatusEnum.Normal),
  originCost: z.number().optional(),
  currentCost: z.number().optional(),
  hasTokenFee: z.boolean().optional(),
  systemKeyCost: z.number().optional(),
  pluginOrder: z.number().optional()
});

/** SystemTool 自定义配置（工作流工具含完整元数据；系统插件覆盖标签时可仅存 tags） */
export const SystemPluginToolCustomConfigSchema = z.object({
  name: z.string().optional(),
  avatar: z.string().optional(),
  intro: z.string().optional(),
  version: z.string().optional(),
  tags: z.array(z.string()).nullish(),
  associatedPluginId: z.string().optional(),
  userGuide: z.string().optional(),
  author: z.string().optional()
});
export type SystemPluginToolCustomConfigType = z.infer<typeof SystemPluginToolCustomConfigSchema>;

/** SystemTool 配置数据库里面的存储结构 */
export const SystemPluginToolCollectionSchema = SystemToolBasicConfigSchema.extend({
  pluginId: z.string(),
  promoteTags: z.array(UserTagsSchema).nullish(),
  hideTags: z.array(UserTagsSchema).nullish(),
  customConfig: SystemPluginToolCustomConfigSchema.optional(),
  secretsVal: z.record(z.string(), z.any()).nullish(),

  /** @deprecated */
  inputListVal: z.record(z.string(), z.any()).optional(),
  /** @deprecated */
  isActive: z.boolean().optional(),
  /** @deprecated */
  inputConfig: z
    .array(
      z.object({
        key: z.string(),
        label: z.string(),
        description: z.string().optional(),
        value: z.any().optional()
      })
    )
    .optional()
});
export type SystemPluginToolCollectionType = z.infer<typeof SystemPluginToolCollectionSchema>;

// TODO: 移动到 plugin sdk 里
export const ToolSecretInputItemSchema = z.object({
  key: z.string(),
  label: z.string(),
  description: z.string().optional(),
  required: z.boolean().optional(),
  inputType: fallbackEnum(['input', 'numberInput', 'secret', 'switch', 'select'], 'input'),
  value: z.any().optional(),
  list: z.array(z.object({ label: z.string(), value: z.string() })).optional()
});
export type ToolSecretInputItemType = z.infer<typeof ToolSecretInputItemSchema>;
