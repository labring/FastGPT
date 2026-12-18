import z from 'zod';
import { PaginationResponseSchema, createPaginationSchema } from '../../../api';
import { fallbackEnum } from '../../../../common/zod/enum';
import { AppTypeEnum } from '../../../../core/app/constants';
import { ObjectIdSchema } from '../../../../common/type/mongo';
import { NodeTemplateListItemTypeSchema } from '../../../../core/workflow/type/node';

const TOOL_SET_APP_TYPES = [AppTypeEnum.mcpToolSet, AppTypeEnum.httpToolSet] as const;

/** 工具集类型读契约（跨版本或历史未知工具集类型降级为 unknown）。 */
export const ToolSetAppTypeReadSchema = fallbackEnum(TOOL_SET_APP_TYPES);
export type ToolSetAppTypeRead = z.infer<typeof ToolSetAppTypeReadSchema>;

/**
 * API: 分页获取 MCP/HTTP 工具集下的工具
 * Route: POST /core/app/toolSet/listV2
 */
export const ListToolSetV2BodySchema = createPaginationSchema({
  parentId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: 'MCP 或 HTTP 工具集应用 ID'
  }),
  searchKey: z.string().optional().meta({
    example: 'search',
    description: '工具名称或描述搜索关键词'
  })
});
export type ListToolSetV2BodyType = z.infer<typeof ListToolSetV2BodySchema>;

export const ToolSetListItemSchema = NodeTemplateListItemTypeSchema.extend({
  appType: ToolSetAppTypeReadSchema.meta({
    description: '工具集类型'
  })
});

export const ListToolSetV2ResponseSchema = PaginationResponseSchema(ToolSetListItemSchema).meta({
  description: '工具集子工具列表(分页)'
});
export type ListToolSetV2ResponseType = z.infer<typeof ListToolSetV2ResponseSchema>;
