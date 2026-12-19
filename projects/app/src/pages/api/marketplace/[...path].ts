import { NextAPI } from '@/service/middleware/entry';
import type { NextApiRequest, NextApiResponse } from 'next';
import { jsonRes } from '@fastgpt/service/common/response';
import { Readable } from 'stream';
import { finished, pipeline } from 'node:stream/promises';
import { MARKETPLACE_PLUGIN_VERSION_HEADER } from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { authSystemAdmin, authUserPer } from '@fastgpt/service/support/permission/user/auth';
import { buildSameOriginUrl } from '@fastgpt/service/common/security/network';
import { serviceEnv } from '@fastgpt/service/env';
import { getPluginServerVersion } from '@fastgpt/service/thirdProvider/fastgptPlugin/version';
import { createProxyClientAbortGuard } from '@/service/common/proxy';

/** 转发市场响应并等待流结束，避免统一入口抢先写入默认 JSON 或覆盖上游状态码。 */
async function handler(req: NextApiRequest, res: NextApiResponse): Promise<void> {
  const abortGuard = createProxyClientAbortGuard(res);

  try {
    const { path = [], ...query } = req.query as any;
    const pathSegments = Array.isArray(path) ? path : [path];

    const isAdminPath = pathSegments[0] === 'api' && pathSegments[1] === 'admin';
    if (isAdminPath) {
      await authSystemAdmin({ req });
    } else {
      await authUserPer({ req, authToken: true });
    }

    const queryStr = new URLSearchParams(query).toString();
    const requestPath = queryStr
      ? `/${path?.join('/')}?${new URLSearchParams(query).toString()}`
      : `/${path?.join('/')}`;

    if (!requestPath) {
      throw new Error('url is empty');
    }

    const marketplaceUrl = serviceEnv.MARKETPLACE_URL;

    if (!marketplaceUrl) {
      throw new Error('Marketplace URL is not configured');
    }
    if (abortGuard.isClientAborted() || res.writableEnded || res.destroyed) {
      return;
    }

    // 防御 protocol-relative URL 覆盖主机(如 path 含空段 → `//169.254...`)
    const targetUrl = buildSameOriginUrl(requestPath, marketplaceUrl);

    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      const lowerKey = key.toLowerCase();
      if (
        lowerKey === 'cookie' ||
        lowerKey === 'host' ||
        lowerKey === 'origin' ||
        lowerKey === 'connection' ||
        lowerKey === MARKETPLACE_PLUGIN_VERSION_HEADER
      ) {
        continue;
      }
      if (value) {
        headers[key] = Array.isArray(value) ? value.join(', ') : value;
      }
    }

    if (!isAdminPath) {
      const pluginServerVersion = await getPluginServerVersion();
      if (abortGuard.isClientAborted() || res.writableEnded || res.destroyed) {
        return;
      }
      if (pluginServerVersion) {
        headers[MARKETPLACE_PLUGIN_VERSION_HEADER] = pluginServerVersion;
      }
    }

    const request = new Request(targetUrl, {
      // @ts-expect-error Node fetch RequestInit requires duplex for streamed bodies
      duplex: 'half',
      method: req.method,
      headers,
      signal: abortGuard.signal,
      body: req.method === 'GET' || req.method === 'HEAD' ? null : (req as any)
    });

    const response = await fetch(request);

    if (abortGuard.isClientAborted() || res.writableEnded || res.destroyed) {
      await response.body?.cancel().catch(() => undefined);
      return;
    }

    response.headers.forEach((value, key) => {
      const lowerKey = key.toLowerCase();
      if (lowerKey === 'content-encoding' || lowerKey === 'transfer-encoding') return;
      res.setHeader(key, value);
    });

    res.status(response.status);

    if (response.body) {
      const nodeStream = Readable.fromWeb(response.body as any);
      await pipeline(nodeStream, res);
    } else {
      res.end();
      await finished(res, { cleanup: true });
    }
  } catch (error) {
    // 客户端主动断开属于正常中止，静默收敛，避免触发服务端流错误日志与异常告警。
    if (abortGuard.isClientAbortError(error)) {
      return;
    }

    // 流失败可能已经发送响应或销毁连接，交由统一入口收尾，不能再追加 JSON。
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

export default NextAPI(handler);

export const config = {
  api: {
    bodyParser: false
  }
};
