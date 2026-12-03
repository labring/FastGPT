import type { NextApiRequest, NextApiResponse } from 'next';
import {
  getZodParseErrorInputSource,
  parseApiInput
} from '@fastgpt/service/common/zod/requestParseError';
import { isOfficialToken } from '@/service/auth';
import { getAdminPluginDetail } from '@/service/admin/data';
import {
  AdminPluginDetailQuerySchema,
  AdminPluginDetailResponseSchema
} from '@/service/admin/type';

/* ============================================================================
 * API: 获取 Marketplace 管理后台单个插件的详细内容与版本列表
 * Route: GET /api/admin/plugin/detail
 * Method: GET
 * Description: 需 official AUTH_TOKEN 鉴权，返回指定插件版本的完整 manifest 与下载趋势
 * ============================================================================ */

const sendJson = (res: NextApiResponse, code: number, data: unknown, message?: string) => {
  res.status(code).json(
    message
      ? {
          code,
          message
        }
      : {
          code,
          data
        }
  );
};

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
      res.status(200).end();
      return;
    }

    if (req.method !== 'GET') {
      return sendJson(res, 405, null, 'Method not allowed');
    }

    if (!isOfficialToken(req.headers['authorization'])) {
      return sendJson(res, 401, null, 'Unauthorized');
    }

    const { query } = parseApiInput({
      req,
      querySchema: AdminPluginDetailQuerySchema
    });

    const detail = await getAdminPluginDetail(query);
    if (!detail) {
      return sendJson(res, 404, null, 'Plugin not found');
    }

    return sendJson(res, 200, AdminPluginDetailResponseSchema.parse(detail));
  } catch (error) {
    if (getZodParseErrorInputSource(error)) {
      return sendJson(res, 400, null, 'Invalid query parameters');
    }

    return sendJson(
      res,
      500,
      null,
      error instanceof Error ? error.message : 'Internal Server Error'
    );
  }
}
