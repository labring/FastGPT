import z from 'zod';
import { ChatFavouriteTagSchema } from '../../../../core/chat/favouriteApp/type';
import {
  ChatSelectedToolSchema,
  ChatSettingModelSchema
} from '../../../../core/chat/setting/type';

export const ChatSelectedToolIdentitySchema = ChatSelectedToolSchema.pick({
  pluginId: true,
  source: true
});

export const SelectedToolsPatchSchema = z
  .object({
    upsert: z
      .array(ChatSelectedToolSchema.pick({ pluginId: true, source: true, inputs: true }))
      .optional()
      .meta({ description: '新增或更新的工具配置列表' }),
    remove: z
      .array(ChatSelectedToolIdentitySchema)
      .optional()
      .meta({ description: '明确删除的工具身份列表' })
  })
  .meta({ description: '工具列表增量变更，仅修改显式增删项并保留其余持久化配置' });

/** POST /proApi/core/chat/setting/update 的可更新门户配置。 */
export const UpdateChatSettingBodySchema = ChatSettingModelSchema.partial().extend({
  // 覆盖模型读取时的 default([])，区分“省略字段（不修改）”与“显式传入空数组（清空标签）”
  favouriteTags: z
    .array(ChatFavouriteTagSchema)
    .optional()
    .meta({
      example: [
        { id: 'ptqn6v4I', name: '效率' },
        { id: 'jHLWiqff', name: '学习' }
      ],
      description: '精选应用标签列表，省略时不修改现有标签'
    }),
  selectedToolsPatch: SelectedToolsPatchSchema.optional()
});
export type UpdateChatSettingBody = z.infer<typeof UpdateChatSettingBodySchema>;
