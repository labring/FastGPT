import z from 'zod';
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
  selectedToolsPatch: SelectedToolsPatchSchema.optional()
});
export type UpdateChatSettingBody = z.infer<typeof UpdateChatSettingBodySchema>;
