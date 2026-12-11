import z from 'zod';
import { ObjectIdSchema } from '../../../../../common/type/mongo';
import { SourceMemberSchema } from '../../../../../support/user/type';
import {
  AuditEventEnum,
  TeamAuditEventList,
  type TeamAuditEvent
} from '../../../../../support/user/audit/constants';
import { createPaginationSchema } from '../../../../api';
import { LanguageSchema } from '../../../../../common/i18n/type';
import { DateSchema } from '../../../../../common/zod';
import { optionalFallbackEnum } from '../../../../../common/zod/enum';
import {
  AuditListResourcesSchema,
  TeamAuditEventReadSchema,
  TeamAuditScopeReadSchema
} from '../../../../../support/user/audit/type';

const TeamAuditFilterEventSchema = optionalFallbackEnum(TeamAuditEventList);

/* ============================================================================
 * API: 获取团队操作日志
 * Route: POST /api/proApi/support/user/team/audit/list
 * Method: POST
 * Description: 分页查询当前团队的成员和应用等操作日志。
 * Tags: ['团队管理', 'Read']
 * ============================================================================ */

export const AuditFilterSchema = z
  .object({
    dateStart: DateSchema.meta({
      example: '2026-01-01T00:00:00.000+08:00',
      description: '操作时间起点（包含），客户端保留偏移和毫秒；未带偏移时按服务器时区解释'
    }),
    dateEnd: DateSchema.meta({
      example: '2026-01-07T23:59:59.999+08:00',
      description: '操作时间终点（包含），客户端保留偏移和毫秒；未带偏移时按服务器时区解释'
    }),
    tmbIds: z
      .array(ObjectIdSchema)
      .optional()
      .meta({
        example: ['68ad85a7463006c963799a05'],
        description: '按团队成员 ID 筛选'
      }),
    events: z
      .array(TeamAuditFilterEventSchema)
      .transform((items) => items.filter((event): event is TeamAuditEvent => event !== undefined))
      .optional()
      .meta({
        example: [AuditEventEnum.UPDATE_APP_INFO],
        description: '按操作事件类型筛选；忽略无法识别的跨版本事件名'
      })
  })
  .meta({
    description: '列表与导出共用的团队审计筛选条件；省略成员或事件表示全部，空数组表示未选择'
  });
export type AuditFilterType = z.infer<typeof AuditFilterSchema>;

/**
 * 仅按绝对时间校验先后顺序，不推断客户端的「今天」。
 * 两端 offset 不能表示当前的日历时区，跨 DST 时重新计算日终点会误拒合法范围；未来日期由页面禁用。
 */
const validateAuditRange = (data: AuditFilterType, ctx: z.RefinementCtx) => {
  const start = new Date(data.dateStart);
  const end = new Date(data.dateEnd);
  if (start > end) {
    ctx.addIssue({ code: 'custom', path: ['dateEnd'], message: 'Start must not be after end' });
  }
};

export const AuditListBodySchema = createPaginationSchema(AuditFilterSchema.shape)
  .superRefine(validateAuditRange)
  .meta({ description: '团队操作日志筛选和分页参数' });
export type AuditListBodyType = z.infer<typeof AuditListBodySchema>;

export const AuditListItemSchema = z
  .object({
    _id: ObjectIdSchema.meta({
      example: '68ad85a7463006c963799a10',
      description: '操作日志 ID'
    }),
    sourceMember: SourceMemberSchema.meta({
      description: '发起操作的团队成员或系统操作者'
    }),
    scope: TeamAuditScopeReadSchema.optional().meta({
      description:
        '审计操作来源作用域；system 表示由系统自动触发（如外部成员同步），未识别作用域回退为 unknown'
    }),
    event: TeamAuditEventReadSchema.meta({
      example: AuditEventEnum.UPDATE_APP_INFO,
      description: '操作事件类型；未识别的历史事件回退为 unknown'
    }),
    timestamp: z.coerce.date().meta({
      example: '2026-01-02T00:00:00.000Z',
      description: '操作发生时间'
    }),
    resources: AuditListResourcesSchema.optional().meta({ description: '关联的操作资源列表' }),
    transferTargetMember: SourceMemberSchema.optional().meta({
      description: '成员移出、确认离开或主动离开时实时补齐的资源移交接收人'
    }),
    metadata: z
      .record(
        z.string(),
        z.preprocess(
          (value) => (value instanceof Date ? value.toISOString() : value),
          z.union([z.string(), z.array(z.string()), z.boolean()]).meta({
            description: '操作附加信息值，支持字符串、字符串数组和布尔值'
          })
        )
      )
      .meta({
        example: {
          name: '张三',
          channelName: '客服 MCP',
          authProxy: false
        },
        description: '操作附加信息'
      })
  })
  .meta({
    description: '团队操作日志'
  });
export type AuditListItemType = z.infer<typeof AuditListItemSchema>;

export const AuditListResponseSchema = z.object({
  list: z.array(AuditListItemSchema).meta({
    description: '操作日志列表'
  }),
  total: z.number().meta({
    example: 100,
    description: '操作日志总数'
  })
});
export type AuditListResponseType = z.infer<typeof AuditListResponseSchema>;

/* ============================================================================
 * API: 导出团队审计日志
 * Route: POST /api/proApi/support/user/team/audit/export
 * Method: POST
 * Description: 按当前筛选导出最多 50,000 条日志，超量拒绝，分页不影响导出。
 * Tags: ['团队管理']
 * ============================================================================ */
export const AuditExportBodySchema = AuditFilterSchema.extend({
  locale: LanguageSchema.meta({ example: 'zh-CN', description: '导出表头、事件和详情的语言' })
}).superRefine(validateAuditRange);
export type AuditExportBodyType = z.infer<typeof AuditExportBodySchema>;
export const AuditExportResponseSchema = z.string().meta({
  description: '团队审计日志 XLSX 文件流',
  format: 'binary'
});
export type AuditExportResponseType = z.infer<typeof AuditExportResponseSchema>;
