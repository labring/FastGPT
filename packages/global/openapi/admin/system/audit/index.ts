import type { OpenAPIPath } from '../../../type';
import { DevApiTagsMap } from '../../../tag';
import {
  AdminAuditExportBodySchema,
  AdminAuditExportResponseSchema,
  AdminAuditListBodySchema,
  AdminAuditListResponseSchema
} from './api';
import { XLSX_CONTENT_TYPE } from '../../../../common/file/constants';

export const AdminAuditPath: OpenAPIPath = {
  '/proApi/admin/system/audit/list': {
    post: {
      summary: '获取管理员审计日志',
      description: '分页查询管理员用户、团队、套餐、系统配置等操作日志',
      tags: [DevApiTagsMap.adminAudit],
      requestBody: {
        content: {
          'application/json': {
            schema: AdminAuditListBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回管理员审计日志',
          content: {
            'application/json': {
              schema: AdminAuditListResponseSchema
            }
          }
        }
      }
    }
  },
  '/proApi/admin/system/audit/export': {
    post: {
      summary: '导出管理员审计日志',
      description: '按当前筛选导出最多 50,000 条管理员审计日志 XLSX 文件，分页不影响导出',
      tags: [DevApiTagsMap.adminAudit],
      requestBody: {
        content: {
          'application/json': {
            schema: AdminAuditExportBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回管理员审计日志 XLSX 文件流',
          content: {
            [XLSX_CONTENT_TYPE]: {
              schema: AdminAuditExportResponseSchema
            }
          }
        }
      }
    }
  }
};
