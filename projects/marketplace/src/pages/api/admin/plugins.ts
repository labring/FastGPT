import type { NextApiRequest, NextApiResponse } from 'next';
import { isOfficialToken } from '@/service/auth';
import { getAdminPluginList } from '@/service/admin/data';
import { AdminPluginsListResponseSchema } from '@/service/admin/type';

/* ============================================================================
 * API: 获取 Marketplace 管理后台全量插件列表与下载概览
 * Route: GET /api/admin/plugins
 * Method: GET
 * Description: 需 official AUTH_TOKEN 鉴权，返回全类型插件、版本列表与下载统计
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

    const result = await getAdminPluginList();
    return sendJson(res, 200, AdminPluginsListResponseSchema.parse(result));
  } catch (error) {
    return sendJson(
      res,
      500,
      null,
      error instanceof Error ? error.message : 'Internal Server Error'
    );
  }
}
