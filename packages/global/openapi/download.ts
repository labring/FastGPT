import type { z } from 'zod';
import { XLSX_CONTENT_TYPE } from '../common/file/constants';
import { XlsxDownloadResponseSchema } from './api';
import type { OpenAPIPath } from './type';
import {
  BatchDownloadDatasetCollectionsQuerySchema,
  BatchDownloadDatasetCollectionsResponseSchema,
  GetDownloadTicketDatasetCollectionsResponseSchema
} from './core/dataset/collection/batchDownloadApi';

// POST */getDownloadTicket 与 GET * 共用原文件下载的短效凭证和附件格式。
export const DownloadTicketSchema = GetDownloadTicketDatasetCollectionsResponseSchema;
export type DownloadTicket = z.infer<typeof DownloadTicketSchema>;
export const DownloadQuerySchema = BatchDownloadDatasetCollectionsQuerySchema;
export type DownloadQuery = z.infer<typeof DownloadQuerySchema>;

export const exportPaths = {
  exportLogs: '/core/app/logs/exportLogs',
  exportAll: '/core/dataset/exportAll',
  collection: '/core/dataset/collection/export',
  synonym: '/core/dataset/synonym/download',
  skill: '/core/ai/skill/export',
  sandbox: '/core/ai/sandbox/export',
  audit: '/proApi/support/user/team/audit/export',
  adminAudit: '/proApi/admin/system/audit/export',
  exportUsage: '/proApi/support/wallet/usage/exportUsage',
  member: '/proApi/support/user/team/member/export',
  exportItems: '/proApi/core/app/evaluation/exportItems'
} as const;
export type ExportPath = (typeof exportPaths)[keyof typeof exportPaths];

export function createExportPaths({
  path,
  summary,
  description,
  tags,
  body,
  zip
}: {
  path: ExportPath;
  summary: string;
  description: string;
  tags: string[];
  body?: z.ZodType;
  zip?: boolean;
}): OpenAPIPath {
  const conflicts =
    path === exportPaths.exportUsage
      ? { 409: { description: 'USAGE_PERMISSION_CHANGED 或 USAGE_FILTER_CHANGED' } }
      : {};
  return {
    [path + '/getDownloadTicket']: {
      post: {
        summary: summary + '（申请下载凭证）',
        description,
        tags,
        ...(body ? { requestBody: { content: { 'application/json': { schema: body } } } } : {}),
        responses: {
          200: {
            description: '60 秒内可用的一次性下载凭证',
            content: { 'application/json': { schema: DownloadTicketSchema } }
          },
          400: { description: '参数或导出条件不满足' },
          ...conflicts
        }
      }
    },
    [path]: {
      get: {
        summary,
        description: '原子消费凭证，复核实时权限后下载。失效时需重新申请。',
        tags,
        requestParams: { query: DownloadQuerySchema },
        responses: {
          200: {
            description: zip ? 'ZIP 文件流' : 'XLSX 文件流',
            content: zip
              ? { 'application/zip': { schema: BatchDownloadDatasetCollectionsResponseSchema } }
              : { [XLSX_CONTENT_TYPE]: { schema: XlsxDownloadResponseSchema } }
          },
          ...conflicts,
          410: { description: '下载凭证已失效' }
        }
      }
    }
  };
}
