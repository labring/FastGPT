import { PluginStatusEnum, PluginStatusSchema } from '../../../../core/plugin/type';
import { strictEnum } from '../../../../common/zod/enum';
import z from 'zod';

export const GetTeamSystemPluginListQuerySchema = z.object({
  type: strictEnum(['tool'], {
    reason: '旧版团队系统插件列表接口仅支持 tool 类型入参强校验'
  })
});
export type GetTeamSystemPluginListQueryType = z.infer<typeof GetTeamSystemPluginListQuerySchema>;
export const TeamPluginListItemSchema = z.object({
  id: z.string(),
  avatar: z.string().optional(),
  name: z.string(),
  intro: z.string().optional(),
  author: z.string().optional(),
  tags: z
    .array(z.string().nullish())
    .nullish()
    .transform((val) => val?.filter((tag) => tag !== null && tag !== undefined))
    .pipe(z.array(z.string()).optional()),
  status: PluginStatusSchema.optional().default(PluginStatusEnum.Normal),
  installed: z.boolean(),
  associatedPluginId: z.string().optional()
});
export const GetTeamPluginListResponseSchema = z.array(TeamPluginListItemSchema);
export type GetTeamPluginListResponseType = z.infer<typeof GetTeamPluginListResponseSchema>;
