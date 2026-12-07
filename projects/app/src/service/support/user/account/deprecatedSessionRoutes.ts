import type { NextApiResponse } from 'next';
import { stripUrlTrailingSlash } from '@fastgpt/global/common/string/url';
import { serviceEnv } from '@fastgpt/service/env';

const APP_DEPRECATED_SUBPATHS = new Set([
  'preLogin',
  'loginByPassword',
  'login/verification/captcha',
  'login/verification/sendCode',
  'login/verification/verify'
]);

// 微信公众平台外部回调 login/wx/callback 保持原路径透传，不列入下线表。
const PRO_DEPRECATED_SUBPATHS = new Set([
  'login/code',
  'login/fastLogin',
  'login/getAuthURL',
  'login/oauth',
  'login/wecom/getRedirectUrl',
  'login/wx/getQR',
  'login/wx/getResult',
  'login/verification/captcha',
  'login/verification/config',
  'login/verification/resolve',
  'login/verification/sendCode'
]);

const normalizePath = (segments?: string | string[]) => {
  if (!segments) return '';
  return (Array.isArray(segments) ? segments : [segments]).filter(Boolean).join('/');
};

const resolveDeprecatedSubpath = (
  subpath: string,
  allowed: ReadonlySet<string>,
  prefix: string
) => {
  if (subpath === 'loginout') return `${prefix}/session/logout`;
  if (allowed.has(subpath)) return `${prefix}/session/${subpath}`;
  return undefined;
};

/** 查找已迁入 account/session/* 的旧主站路径对应的新接口路径。 */
export const resolveDeprecatedAppAccountRoute = (segments?: string | string[]) =>
  resolveDeprecatedSubpath(
    normalizePath(segments),
    APP_DEPRECATED_SUBPATHS,
    '/api/support/user/account'
  );

/** 查找已迁入 proApi/.../account/session/* 的旧 Pro 路径对应的新接口路径。 */
export const resolveDeprecatedProAccountRoute = (segments?: string | string[]) => {
  const path = normalizePath(segments);
  const proAccountPrefix = 'support/user/account/';
  if (!path.startsWith(proAccountPrefix)) return undefined;
  return resolveDeprecatedSubpath(
    path.slice(proAccountPrefix.length),
    PRO_DEPRECATED_SUBPATHS,
    '/api/proApi/support/user/account'
  );
};

/** 统一返回 410 Gone 迁移引导 JSON，自动拼接子路径部署前缀，使旧版 CLI 或外部调用方直接展示升级提示。 */
export const sendDeprecatedAccountRouteResponse = ({
  res,
  replacement
}: {
  res: NextApiResponse;
  replacement: string;
}) => {
  const fullReplacement = `${stripUrlTrailingSlash(serviceEnv.NEXT_PUBLIC_BASE_URL)}${replacement}`;
  res.setHeader('Cache-Control', 'no-store');
  res.status(410).json({
    code: 410,
    statusText: 'api_deprecated',
    message: `This endpoint has moved to ${fullReplacement}. Please upgrade FastGPT CLI or update your client to use the new /account/session/* API.`,
    data: { replacement: fullReplacement }
  });
};
