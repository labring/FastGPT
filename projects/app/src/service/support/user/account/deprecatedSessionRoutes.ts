import type { NextApiResponse } from 'next';
import { stripUrlTrailingSlash } from '@fastgpt/global/common/string/url';
import { serviceEnv } from '@fastgpt/service/env';

const DEPRECATED_APP_ACCOUNT_ROUTES = new Map<string, string>([
  ['preLogin', '/api/support/user/account/session/preLogin'],
  ['loginByPassword', '/api/support/user/account/session/loginByPassword'],
  ['loginout', '/api/support/user/account/session/logout'],
  ['login/verification/captcha', '/api/support/user/account/session/login/verification/captcha'],
  ['login/verification/sendCode', '/api/support/user/account/session/login/verification/sendCode'],
  ['login/verification/verify', '/api/support/user/account/session/login/verification/verify']
]);

// 微信公众平台外部回调 login/wx/callback 保持原路径透传，不列入下线表。
const DEPRECATED_PRO_ACCOUNT_ROUTES = new Map<string, string>([
  ['support/user/account/loginout', '/api/proApi/support/user/account/session/logout'],
  ['support/user/account/login/code', '/api/proApi/support/user/account/session/login/code'],
  [
    'support/user/account/login/fastLogin',
    '/api/proApi/support/user/account/session/login/fastLogin'
  ],
  [
    'support/user/account/login/getAuthURL',
    '/api/proApi/support/user/account/session/login/getAuthURL'
  ],
  ['support/user/account/login/oauth', '/api/proApi/support/user/account/session/login/oauth'],
  [
    'support/user/account/login/wecom/getRedirectUrl',
    '/api/proApi/support/user/account/session/login/wecom/getRedirectUrl'
  ],
  [
    'support/user/account/login/wx/getQR',
    '/api/proApi/support/user/account/session/login/wx/getQR'
  ],
  [
    'support/user/account/login/wx/getResult',
    '/api/proApi/support/user/account/session/login/wx/getResult'
  ],
  [
    'support/user/account/login/verification/captcha',
    '/api/proApi/support/user/account/session/login/verification/captcha'
  ],
  [
    'support/user/account/login/verification/config',
    '/api/proApi/support/user/account/session/login/verification/config'
  ],
  [
    'support/user/account/login/verification/resolve',
    '/api/proApi/support/user/account/session/login/verification/resolve'
  ],
  [
    'support/user/account/login/verification/sendCode',
    '/api/proApi/support/user/account/session/login/verification/sendCode'
  ]
]);

const normalizePath = (segments?: string | string[]) => {
  if (!segments) return '';
  return (Array.isArray(segments) ? segments : [segments]).filter(Boolean).join('/');
};

/** 查找已迁入 account/session/* 的旧主站路径对应的新接口路径。 */
export const resolveDeprecatedAppAccountRoute = (segments?: string | string[]) =>
  DEPRECATED_APP_ACCOUNT_ROUTES.get(normalizePath(segments));

/** 查找已迁入 proApi/.../account/session/* 的旧 Pro 路径对应的新接口路径。 */
export const resolveDeprecatedProAccountRoute = (segments?: string | string[]) =>
  DEPRECATED_PRO_ACCOUNT_ROUTES.get(normalizePath(segments));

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
