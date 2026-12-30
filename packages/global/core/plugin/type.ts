import z from 'zod';
import { fallbackEnum, strictEnum } from '../../common/zod/enum';
import { i18nT } from '../../common/i18n/utils';
import {
  I18nStringSchema as CommonI18nStringSchema,
  I18nUnionStringSchema
} from '../../common/i18n/type';

export const I18nStringSchema = z.object({
  en: z.string(),
  'zh-CN': z.string(),
  'zh-Hant': z.string().optional()
});
// I18nStringType can be either an object with language keys or a plain string
export const I18nUnioStringSchema = z.union([I18nStringSchema, z.string()]);

export const PluginTextSchema = z.union([z.string(), CommonI18nStringSchema.partial()]);
export type PluginTextType = z.infer<typeof PluginTextSchema>;

// Web 与 Global 只读取权限名。运行时授权仍由服务端 SDK 处理。
export const PluginPermissionReadSchema = fallbackEnum([
  'userInfo:read',
  'teamInfo:read',
  'model:invoke',
  'dataset:read',
  'file-upload:allow'
] as const);

export const PluginToolTagSchema = z.object({
  tagId: z.string(),
  tagName: I18nUnionStringSchema,
  tagOrder: z.number(),
  isSystem: z.boolean()
});

export type SystemPluginToolTagType = z.infer<typeof PluginToolTagSchema>;

const PLUGIN_STATUS_VALUES = ['Normal', 'Hidden', 'SoonOffline', 'Offline'] as const;

/** 插件运行状态严格契约：用于系统工具管理写契约、状态码解码后校验与节点展示映射边界。 */
export const PluginStatusSchema = strictEnum(PLUGIN_STATUS_VALUES, {
  reason: '插件状态用于系统工具管理写契约与状态码解码后校验，非法状态不得静默降级'
});
export const PluginStatusEnum = PluginStatusSchema.enum;
export type PluginStatusType = z.infer<typeof PluginStatusSchema>;

export const PluginStatusMap = {
  [PluginStatusEnum.Normal]: {
    label: i18nT('app:toolkit_status_normal'),
    tooltip: '',
    tagColor: 'blue' as const
  },
  [PluginStatusEnum.Hidden]: {
    label: i18nT('app:toolkit_status_hidden'),
    tooltip: i18nT('app:tool_hidden_tips'),
    tagColor: 'gray' as const
  },
  [PluginStatusEnum.SoonOffline]: {
    label: i18nT('app:toolkit_status_soon_offline'),
    tooltip: i18nT('app:tool_soon_offset_tips'),
    tagColor: 'yellow' as const
  },
  [PluginStatusEnum.Offline]: {
    label: i18nT('common:error.tool_not_exist'),
    tooltip: i18nT('app:tool_offset_tips'),
    tagColor: 'red' as const
  }
};
