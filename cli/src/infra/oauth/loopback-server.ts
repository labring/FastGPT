import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CliArgumentError, CliAuthError } from '../../shared/errors';
import {
  renderOAuthCallbackHtml,
  resolveOAuthCallbackLocale,
  type OAuthCallbackReason
} from './loopback-html';

const DEFAULT_LOOPBACK_TIMEOUT_MS = 5 * 60_000;
const FORCE_CLOSE_GRACE_MS = 100;

const safeTimingEquals = (left: string, right: string): boolean => {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
};

/**
 * 启动仅监听 127.0.0.1 随机空闲端口的临时 OAuth 回调服务（RFC 8252）。
 * 等待响应刷出后再关闭连接与监听，避免在浏览器收到页面前硬断 TCP；超时或 SIGINT 立即清理资源。
 */
export async function startOAuthLoopbackServer({
  expectedState,
  timeoutMs = DEFAULT_LOOPBACK_TIMEOUT_MS,
  locale
}: {
  expectedState: string;
  timeoutMs?: number;
  locale?: string;
}): Promise<{
  readonly redirectUri: string;
  waitForCallback: () => Promise<{ code: string }>;
  close: () => Promise<void>;
}> {
  let settled = false;
  let lastFailedReason: Extract<
    OAuthCallbackReason,
    'oauthError' | 'stateMismatch' | 'missingCode'
  > | null = null;
  let resolveCallback!: (value: { code: string }) => void;
  let rejectCallback!: (error: unknown) => void;

  const callbackPromise = new Promise<{ code: string }>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });
  // 防止在调用方 await waitForCallback() 前收到异常回调时触发未捕获 Rejection。
  callbackPromise.catch(() => {});

  const writeHtml = ({
    req,
    res,
    status,
    reason,
    errorCode,
    onFlushed
  }: {
    req: IncomingMessage;
    res: ServerResponse;
    status: number;
    reason: OAuthCallbackReason;
    errorCode?: string;
    onFlushed?: () => void;
  }) => {
    const resolvedLocale = resolveOAuthCallbackLocale({
      explicitLocale: locale,
      acceptLanguage: req.headers['accept-language']
    });
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'close'
    });
    const html = renderOAuthCallbackHtml({ locale: resolvedLocale, reason, errorCode });
    if (onFlushed) {
      res.end(html, onFlushed);
    } else {
      res.end(html);
    }
  };

  const failCallback = ({
    req,
    res,
    reason,
    errorCode,
    errorMessage
  }: {
    req: IncomingMessage;
    res: ServerResponse;
    reason: Extract<OAuthCallbackReason, 'oauthError' | 'stateMismatch' | 'missingCode'>;
    errorCode?: string;
    errorMessage: string;
  }) => {
    settled = true;
    lastFailedReason = reason;
    writeHtml({
      req,
      res,
      status: 400,
      reason,
      errorCode,
      onFlushed: () => {
        void close().finally(() => {
          rejectCallback(
            new CliAuthError({
              code: 'AUTH_INVALID',
              message: errorMessage
            })
          );
        });
      }
    });
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let requestUrl: URL;
    try {
      requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
      res.end('Bad Request');
      return;
    }

    if (req.method !== 'GET' || requestUrl.pathname !== '/callback') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
      res.end('Not Found');
      return;
    }

    if (settled) {
      writeHtml({
        req,
        res,
        status: lastFailedReason ? 400 : 200,
        reason: lastFailedReason ?? 'completed'
      });
      return;
    }

    const errorParam = requestUrl.searchParams.get('error');
    const state = requestUrl.searchParams.get('state') ?? '';
    const code = requestUrl.searchParams.get('code') ?? '';

    if (errorParam) {
      failCallback({
        req,
        res,
        reason: 'oauthError',
        errorCode: errorParam,
        errorMessage: `OAuth authorization failed: ${errorParam}`
      });
      return;
    }

    if (!state || !safeTimingEquals(state, expectedState)) {
      failCallback({
        req,
        res,
        reason: 'stateMismatch',
        errorMessage: 'OAuth callback state mismatch (possible Login CSRF).'
      });
      return;
    }

    if (!code) {
      failCallback({
        req,
        res,
        reason: 'missingCode',
        errorMessage: 'OAuth callback did not include an authorization code.'
      });
      return;
    }

    settled = true;
    writeHtml({
      req,
      res,
      status: 200,
      reason: 'success',
      onFlushed: () => {
        void close().finally(() => {
          resolveCallback({ code });
        });
      }
    });
  });

  let closePromise: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;

  const onSigInt = () => {
    if (!settled) {
      settled = true;
      void close().finally(() => {
        rejectCallback(new CliArgumentError('OAuth login cancelled by user.'));
      });
    }
  };

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    process.off('SIGINT', onSigInt);

    closePromise = new Promise<void>((resolve) => {
      const forceTimer = setTimeout(() => {
        server.closeAllConnections?.();
      }, FORCE_CLOSE_GRACE_MS);
      forceTimer.unref?.();

      server.close(() => {
        clearTimeout(forceTimer);
        resolve();
      });
      server.closeIdleConnections?.();
    });
    return closePromise;
  };

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo | null;
  if (!address || typeof address.port !== 'number') {
    await close();
    throw new CliAuthError({
      code: 'AUTH_INVALID',
      message: 'Failed to allocate loopback port for OAuth callback.'
    });
  }

  process.on('SIGINT', onSigInt);
  timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      void close().finally(() => {
        rejectCallback(
          new CliAuthError({
            code: 'AUTH_EXPIRED',
            message: 'Timed out waiting for OAuth browser authorization.',
            hint: 'Run `fastgpt login` again, or use `fastgpt login --device` in headless/SSH environments.'
          })
        );
      });
    }
  }, timeoutMs);
  timer.unref?.();

  return {
    redirectUri: `http://127.0.0.1:${address.port}/callback`,
    waitForCallback: () => callbackPromise,
    close
  };
}
