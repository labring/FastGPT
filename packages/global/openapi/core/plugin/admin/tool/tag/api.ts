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
      tagId: z.string().min(1),
      tagOrder: z.number().finite()
    })
  )
});
export type UpdatePluginToolTagOrderBody = z.infer<typeof UpdatePluginToolTagOrderBodySchema>;
