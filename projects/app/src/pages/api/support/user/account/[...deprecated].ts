import { NextAPI } from '@/service/middleware/entry';
import type { NextApiRequest, NextApiResponse } from 'next';
import {
  resolveDeprecatedAppAccountRoute,
  sendDeprecatedAccountRouteResponse
} from '@/service/support/user/account/deprecatedSessionRoutes';

/**
 * 仅对已迁入 account/session/* 的旧主站路径返回 410 迁移提示；
 * Next.js 静态路由优先于动态 catch-all，其余未知路径照常返回 404。
 */
async function handler(req: NextApiRequest, res: NextApiResponse): Promise<void> {
  const replacement = resolveDeprecatedAppAccountRoute(req.query.deprecated);
  if (replacement) {
    sendDeprecatedAccountRouteResponse({ res, replacement });
    return;
  }

  res.status(404).json({
    code: 404,
    statusText: 'not_found',
    message: 'Not Found',
    data: null
  });
}

export default NextAPI(handler, { csrf: false });
