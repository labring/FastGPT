import { checkCsrf } from '@fastgpt/next/middle/csrf';
import { withNextCors } from '@fastgpt/next/middle/cors';
import { resolveAllowedOrigins } from '@fastgpt/global/common/system/config/security';
import type { NextApiRequest, NextApiResponse } from '@fastgpt/next/type';
import { createApiEntry, type ApiHandler } from '@fastgpt/service/common/http/entry';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { apiI18n } from '@/service/middleware/i18n';

import { exportPaths } from '@fastgpt/global/openapi/download';

const proDownloads = new Set(
  Object.values(exportPaths)
    .filter((path) => path.startsWith('/proApi/'))
    .map((path) => path.slice('/proApi/'.length))
);
type NextAPIOptions = {
  proProxy?: boolean;
  csrf?: boolean;
  redactQueryParams?: string[];
};

/**
 * Next.js API 统一入口：CORS/CSRF 由适配层处理，日志、错误和采集上下文交给共享 HTTP 管线。
 * 仅请求携带 x-fastgpt-profile: 1 时启用分段性能采集，业务无需注册采集器。
 */
export const NextAPI = (
  ...args: (ApiHandler<any, NextApiRequest, NextApiResponse> | NextAPIOptions)[]
) => {
  const lastArg = args[args.length - 1];
  const options = typeof lastArg === 'object' ? lastArg : {};
  const handlers = (typeof lastArg === 'object' ? args.slice(0, -1) : args) as ApiHandler<
    any,
    NextApiRequest,
    NextApiResponse
  >[];

  /**
   * 按接口声明顺序执行 CORS 和 CSRF。
   * 跨域白名单与 CSRF 开关以实例配置为唯一权威来源：blockStartup 迁移已把
   * ALLOWED_ORIGINS / CSRF_ENABLED 回填进 security 域，请求期不再回落 env，
   * 否则管理员清空白名单/关闭 CSRF 会被 env 初值静默复活（写了不接管）。
   * 空白名单沿用历史"允许所有来源"语义（withNextCors 回显请求 origin）。
   */
  const beforeRequest = async (req: NextApiRequest, res: NextApiResponse) => {
    const security = getSystemInstanceConfig().security;
    // 未设置开关的旧 scope 继续沿用非空名单；显式关闭则保留名单但不限制跨域来源。
    const allowedOrigins = resolveAllowedOrigins({
      enabled: security?.allowedOriginsEnabled,
      origins: security?.allowedOrigins
    });

    await withNextCors({ req, res, allowedOrigins });

    const nativeProDownload =
      options.proProxy &&
      req.method === 'GET' &&
      Array.isArray(req.query.path) &&
      proDownloads.has(req.query.path.join('/')) &&
      typeof req.query.ticket === 'string' &&
      req.query.ticket.length > 0;
    if (!nativeProDownload && options.csrf !== false && security?.csrfEnabled !== false) {
      await checkCsrf({ req, res });
    }
  };

  return createApiEntry<NextApiRequest, NextApiResponse>({
    requestI18n: apiI18n,
    beforeCallback: [beforeRequest],
    redactQueryParams: options.redactQueryParams
  })(...handlers);
};
