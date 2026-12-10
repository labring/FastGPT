import z from 'zod';
import { fallbackEnum } from '../../common/zod/enum';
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

export const PluginToolTagSchema = z.object({
  tagId: z.string(),
  tagName: I18nUnionStringSchema,
  tagOrder: z.number(),
  isSystem: z.boolean()
});

export type SystemPluginToolTagType = z.infer<typeof PluginToolTagSchema>;

export const PluginStatusSchema = fallbackEnum(
  ['Normal', 'Hidden', 'SoonOffline', 'Offline'],
  'Offline'
);
export const PluginStatusEnum = PluginStatusSchema.unwrap().enum;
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
