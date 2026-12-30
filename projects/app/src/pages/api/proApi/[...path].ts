import { NextAPI } from '@/service/middleware/entry';
import type { NextApiRequest, NextApiResponse } from 'next';
import { jsonRes } from '@fastgpt/service/common/response';
import { FastGPTProUrl } from '@fastgpt/service/common/system/constants';
import { buildSameOriginUrl } from '@fastgpt/service/common/security/network';
import { FASTGPT_PRO_TOKEN_HEADER } from '@fastgpt/global/common/system/constants';
import {
  resolveDeprecatedProAccountRoute,
  sendDeprecatedAccountRouteResponse
} from '@/service/support/user/account/deprecatedSessionRoutes';
import { createProxyClientAbortGuard, forwardProxyBody } from '@/service/common/proxy';
import {
  getContentDisposition,
  parseContentDispositionFilename
} from '@fastgpt/global/common/file/tools';
import { resolveFilePreviewHeaders } from '@fastgpt/service/common/s3/preview';

const decodePathSegment = (segment?: string) => {
  if (!segment) return undefined;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

const isCommonFileReadPath = (pathSegments: string[]) =>
  pathSegments[0] === 'common' && pathSegments[1] === 'file' && pathSegments[2] === 'read';

const enforceProFilePreviewHeaders = ({
  req,
  res,
  upstreamHeaders,
  pathSegments
}: {
  req: NextApiRequest;
  res: NextApiResponse;
  upstreamHeaders: Headers;
  pathSegments: string[];
}) => {
  const contentType = upstreamHeaders.get('content-type') ?? undefined;
  const upstreamDisposition = upstreamHeaders.get('content-disposition') ?? undefined;
  const pathFilename = decodePathSegment(pathSegments[pathSegments.length - 1]);
  const dispositionFilename = parseContentDispositionFilename(upstreamDisposition);
  // Pro common/file/read/[filename] 将 encodeURIComponent(filename) 直接写入普通 filename 参数，
  // 复用已解码的 URL 路径文件名可避免 getContentDisposition 生成 filename* 时二次编码。
  const filename = isCommonFileReadPath(pathSegments)
    ? pathFilename || dispositionFilename || 'file'
    : dispositionFilename || pathFilename || 'file';

  const { isActive, disposition, securityHeaders } = resolveFilePreviewHeaders({
    req,
    contentType,
    filenames: [dispositionFilename, pathFilename]
  });

  if (!isActive) return;

  res.setHeader('Content-Disposition', getContentDisposition({ filename, type: disposition }));
  for (const [name, value] of Object.entries(securityHeaders)) {
    res.setHeader(name, value);
  }
};

/** 原样转发 Pro API 的请求和响应流；等待回包结束，避免 NextAPI 抢先生成默认 JSON。 */
async function handler(req: NextApiRequest, res: NextApiResponse): Promise<void> {
  const abortGuard = createProxyClientAbortGuard(res);

  try {
    const { path = [], ...query } = req.query as any;
    const deprecatedReplacement = resolveDeprecatedProAccountRoute(path);
    if (deprecatedReplacement) {
      sendDeprecatedAccountRouteResponse({ res, replacement: deprecatedReplacement });
      return;
    }
    const requestPath = `/api/${path?.join('/')}?${new URLSearchParams(query).toString()}`;

    if (!requestPath) {
      throw new Error('url is empty');
    }
    if (!FastGPTProUrl) {
      throw new Error(`未配置商业版链接: ${path}`);
    }
    if (abortGuard.isClientAborted() || res.writableEnded || res.destroyed) {
      return;
    }

    // 防御 protocol-relative URL 覆盖主机(如 path 含空段 → `//169.254...`)
    const targetUrl = buildSameOriginUrl(requestPath, FastGPTProUrl);

    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (
        key === 'rootkey' ||
        key === FASTGPT_PRO_TOKEN_HEADER ||
        key === 'host' ||
        key === 'connection'
      ) {
        continue;
      }
      if (value) {
        headers[key] = Array.isArray(value) ? value.join(', ') : value;
      }
    }
    // 透传到 Pro 时不能原样转发 host（需匹配目标上游主机），改为追加至 x-forwarded-host 保留入站来源。
    const rawInboundHost = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
    const inboundHost = rawInboundHost?.trim();
    if (inboundHost) {
      const existingForwardedHost = headers['x-forwarded-host']?.trim();
      headers['x-forwarded-host'] = existingForwardedHost
        ? `${existingForwardedHost}, ${inboundHost}`
        : inboundHost;
    }

    const pathSegments = Array.isArray(path) ? path : [];
    const isFileRoute =
      (pathSegments[0] === 'system' && (pathSegments[1] === 'img' || pathSegments[1] === 'file')) ||
      isCommonFileReadPath(pathSegments);
    const request = new Request(targetUrl, {
      // @ts-expect-error Node fetch RequestInit requires duplex for streamed bodies
      duplex: 'half',
      method: req.method,
      headers,
      signal: abortGuard.signal,
      // 文件跳转交给浏览器，避免主站代理把存储域响应当成主站页面输出。
      redirect: isFileRoute ? 'manual' : 'follow',
      body: req.method === 'GET' || req.method === 'HEAD' ? null : (req as any)
    });

    const response = await fetch(request);

    if (abortGuard.isClientAborted() || res.writableEnded || res.destroyed) {
      await response.body?.cancel().catch(() => undefined);
      return;
    }

    response.headers.forEach((value, key) => {
      const lowerKey = key.toLowerCase();
      if (
        lowerKey === 'content-encoding' ||
        lowerKey === 'transfer-encoding' ||
        lowerKey === 'set-cookie'
      )
        return;
      res.setHeader(key, value);
    });

    const cookies = response.headers.getSetCookie();
    if (cookies.length) res.setHeader('Set-Cookie', cookies);

    if (isFileRoute && response.status >= 200 && response.status < 300) {
      enforceProFilePreviewHeaders({
        req,
        res,
        upstreamHeaders: response.headers,
        pathSegments: Array.isArray(path) ? path : []
      });
    }

    res.status(response.status);

    await forwardProxyBody(response.body, res);
  } catch (error) {
    // 客户端主动断开属于正常中止，静默收敛，避免触发服务端流错误日志与异常告警。
    if (abortGuard.isClientAbortError(error)) {
      return;
    }

    // 流转发失败可能已发送部分上游响应或销毁连接，交由入口记录错误，不能追加 JSON。
    if (res.headersSent || res.writableEnded || res.destroyed) {
      throw error;
    }

    jsonRes(res, {
      code: 500,
      error
    });
  } finally {
    abortGuard.cleanup();
  }
}

export default NextAPI(handler, { proProxy: true, redactQueryParams: ['ticket'] });

export const config = {
  api: {
    bodyParser: false
  }
};
