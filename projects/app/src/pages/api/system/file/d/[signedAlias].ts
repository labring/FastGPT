import type { ApiRequestProps } from '@fastgpt/next/type';
import type { NextApiResponse } from 'next';
import { NextAPI } from '@/service/middleware/entry';
import {
  S3DownloadAccessRouteQuerySchema,
  verifyS3DownloadAccess
} from '@fastgpt/service/common/s3/accessLink';
import { isInternalLoopbackRequest } from '@fastgpt/service/common/s3/accessLink/loopback';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  handleS3ProxyDownload,
  handleS3ProxyRouteError,
  handleS3RedirectDownload
} from '@/service/common/s3/proxy';
import { jsonRes } from '@fastgpt/service/common/response';
import { getStorageDownloadUrlMode } from '@fastgpt/service/common/s3/config/constants';

async function handler(req: ApiRequestProps, res: NextApiResponse) {
  if (!['GET', 'HEAD'].includes(req.method || '')) {
    return jsonRes(res, { code: 405, error: 'Method not allowed' });
  }

  const { signedAlias } = parseApiInput({
    req,
    querySchema: S3DownloadAccessRouteQuerySchema
  }).query;

  try {
    const payload = await verifyS3DownloadAccess(signedAlias);

    const isShortRedirect = getStorageDownloadUrlMode() === 'short-redirect';
    // 本机受控回环（强制 Base64 媒体读取）跳过 302：携带进程级内部凭据的请求
    // 直接走代理通道，保证内网 MinIO + short-redirect 部署一次读通。
    if (isShortRedirect && req.method !== 'HEAD' && !isInternalLoopbackRequest(req.headers)) {
      return await handleS3RedirectDownload({
        req,
        res,
        payload,
        expiresAt: payload.expiresAt
      });
    }

    return await handleS3ProxyDownload({
      req,
      res,
      payload,
      ...(isShortRedirect ? { cacheControl: 'no-store' } : {})
    });
  } catch (error) {
    return handleS3ProxyRouteError({ req, res, error });
  }
}

export default NextAPI(handler, {
  csrf: false
});
