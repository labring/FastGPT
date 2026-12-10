import z from 'zod';
import { ObjectIdSchema } from '../../../../common/type/mongo';
import { SourceMemberSchema } from '../../../../support/user/type';
import { AdminAuditEventEnum } from '../../../../support/user/audit/constants';
import { createPaginationSchema } from '../../../api';
import { LanguageSchema } from '../../../../common/i18n/type';
import { DateSchema } from '../../../../common/zod';
import { fallbackEnum, optionalFallbackEnum } from '../../../../common/zod/enum';
import { AuditListResourcesSchema } from '../../../../support/user/audit/type';

/* ============================================================================
 * API: 获取管理员审计日志
 * Route: POST /api/proApi/admin/system/audit/list
 * Method: POST
 * Description: 分页查询管理员操作日志。
 * Tags: ['审计日志']
 * ============================================================================ */

const AdminAuditFilterBaseShape = {
  tmbIds: z
    .array(ObjectIdSchema)
    .optional()
    .meta({
      example: ['68ad85a7463006c963799a05'],
      description: '按团队成员 ID 筛选'
    }),
  events: z
    .array(optionalFallbackEnum(AdminAuditEventEnum))
    .transform((items) => items.filter((item): item is AdminAuditEventEnum => item !== undefined))
    .optional()
    .meta({
      example: [AdminAuditEventEnum.ADMIN_SWITCH_TEAM],
      description: '按管理员操作事件类型筛选'
    })
};

const validateAdminAuditRange = (
  data: { dateStart?: Date | string; dateEnd?: Date | string },
  ctx: z.RefinementCtx
) => {
  if (!data.dateStart || !data.dateEnd) return;
  const start = new Date(data.dateStart);
  const end = new Date(data.dateEnd);
  if (start > end) {
    ctx.addIssue({ code: 'custom', path: ['dateEnd'], message: 'Start must not be after end' });
  }
};

export const AdminAuditFilterSchema = z
  .object({
    dateStart: DateSchema.optional().meta({
      example: '2026-01-01T00:00:00.000+08:00',
      description: '操作时间起点（包含），客户端保留偏移和毫秒；省略表示不限制起点'
    }),
    dateEnd: DateSchema.optional().meta({
      example: '2026-01-07T23:59:59.999+08:00',
      description: '操作时间终点（包含），客户端保留偏移和毫秒；省略表示不限制终点'
    }),
    ...AdminAuditFilterBaseShape
  })
  .meta({
    description: '管理员审计日志列表筛选条件；省略时间、成员或事件表示不限制'
  });
export type AdminAuditFilterType = z.infer<typeof AdminAuditFilterSchema>;

export const AdminAuditListBodySchema = createPaginationSchema(AdminAuditFilterSchema.shape)
  .superRefine(validateAdminAuditRange)
  .meta({ description: '管理员审计日志筛选和分页参数' });
export type AdminAuditListBodyType = z.infer<typeof AdminAuditListBodySchema>;

export const AdminAuditListItemSchema = z
  .object({
    _id: ObjectIdSchema.meta({
      example: '68ad85a7463006c963799a10',
      description: '操作日志 ID'
    }),
    sourceMember: SourceMemberSchema.meta({ description: '发起操作的管理员成员' }),
    event: fallbackEnum(AdminAuditEventEnum).meta({
      example: AdminAuditEventEnum.ADMIN_SWITCH_TEAM,
      description: '管理员操作事件类型；未识别的历史事件回退为 unknown'
    }),
    timestamp: z.coerce.date().meta({
      example: '2026-01-02T00:00:00.000Z',
      description: '操作发生时间'
    }),
    resources: AuditListResourcesSchema.optional().meta({ description: '关联的操作资源列表' }),
    metadata: z.record(z.string(), z.any()).meta({
      example: { name: '张三' },
      description: '操作附加信息，允许任意键值'
    })
  })
  .meta({ description: '管理员审计日志' });
export type AdminAuditListItemType = z.infer<typeof AdminAuditListItemSchema>;

export const AdminAuditListResponseSchema = z.object({
  list: z.array(AdminAuditListItemSchema).meta({ description: '审计日志列表' }),
  total: z.number().meta({ example: 100, description: '审计日志总数' })
});
export type AdminAuditListResponseType = z.infer<typeof AdminAuditListResponseSchema>;

/* ============================================================================
 * API: 导出管理员审计日志
 * Route: POST /api/proApi/admin/system/audit/export
 * Method: POST
 * Description: 按当前筛选导出最多 50,000 条管理员审计日志，超量拒绝，分页不影响导出。
 * Tags: ['审计日志']
 * ============================================================================ */
export const AdminAuditExportBodySchema = z
  .object({
    dateStart: DateSchema.meta({
      example: '2026-01-01T00:00:00.000+08:00',
      description: '操作时间起点（包含），客户端保留偏移和毫秒；未带偏移时按服务器时区解释'
    }),
    dateEnd: DateSchema.meta({
      example: '2026-01-07T23:59:59.999+08:00',
      description: '操作时间终点（包含），客户端保留偏移和毫秒；未带偏移时按服务器时区解释'
    }),
    ...AdminAuditFilterBaseShape,
    locale: LanguageSchema.meta({ example: 'zh-CN', description: '导出表头、事件和详情的语言' })
  })
  .superRefine(validateAdminAuditRange);
export type AdminAuditExportBodyType = z.infer<typeof AdminAuditExportBodySchema>;
export const AdminAuditExportResponseSchema = z.string().meta({
  description: '管理员审计日志 XLSX 文件流',
  format: 'binary'
});
export type AdminAuditExportResponseType = z.infer<typeof AdminAuditExportResponseSchema>;
