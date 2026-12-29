import { createExportPaths, exportPaths } from '../../../../download';
import type { OpenAPIPath } from '../../../../type';
import { DevApiTagsMap } from '../../../../tag';
import { AuditListBodySchema, AuditListResponseSchema, AuditExportBodySchema } from './api';

export const TeamAuditPath: OpenAPIPath = {
  ...createExportPaths({
    path: exportPaths.audit,
    summary: '导出团队审计日志',
    description:
      '要求登录并拥有团队管理权限。导出全部匹配记录，最多 50,000 条；超量拒绝，不按分页截断。记录一次发起导出动作。导出时间采用 dateStart 中的固定时区偏移。',
    tags: [DevApiTagsMap.teamManage],
    body: AuditExportBodySchema
  }),
  '/proApi/support/user/team/audit/list': {
    post: {
      summary: '获取团队操作日志',
      description: '分页查询当前团队的成员和应用等操作日志',
      tags: [DevApiTagsMap.teamManage],
      requestBody: {
        content: {
          'application/json': {
            schema: AuditListBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回团队操作日志',
          content: {
            'application/json': {
              schema: AuditListResponseSchema
            }
          }
        }
      }
    }
  }
};
