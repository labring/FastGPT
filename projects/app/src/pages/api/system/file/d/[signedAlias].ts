import type { ApiRequestProps } from '@fastgpt/next/type';
import type { NextApiResponse } from 'next';
import { NextAPI } from '@/service/middleware/entry';
import {
  S3DownloadAccessRouteQuerySchema,
  verifyS3DownloadAccess
} from '@fastgpt/service/common/s3/accessLink';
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
    if (isShortRedirect && req.method !== 'HEAD') {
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

export const config = {
  api: {
    responseLimit: false
  }
};
