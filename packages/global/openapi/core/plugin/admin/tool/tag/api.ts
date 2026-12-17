import { PluginToolTagSchema } from '../../../../../../core/plugin/type';
import z from 'zod';

export const CreatePluginToolTagBodySchema = z.object({
  tagName: z.string().trim().min(1)
});
export type CreatePluginToolTagBody = z.infer<typeof CreatePluginToolTagBodySchema>;

export const DeletePluginToolTagQuerySchema = z.object({
  tagId: z.string().min(1)
});
export type DeletePluginToolTagQuery = z.infer<typeof DeletePluginToolTagQuerySchema>;

export const UpdatePluginToolTagBodySchema = z.object({
  tagId: z.string().min(1),
  tagName: z.string().trim().min(1)
});
export type UpdatePluginToolTagBody = z.infer<typeof UpdatePluginToolTagBodySchema>;

export const UpdatePluginToolTagOrderBodySchema = z.object({
  tags: z.array(
    PluginToolTagSchema.extend({
      tagId: z.string().min(1).meta({
        description: '工具标签 ID',
        example: 'tag-search'
      }),
      tagOrder: z.number().finite().meta({
        description: '标签排序权重（服务端直接按传入的 tagOrder 数值写入）',
        example: 1
      })
    })
  )
});
export type UpdatePluginToolTagOrderBody = z.infer<typeof UpdatePluginToolTagOrderBodySchema>;
