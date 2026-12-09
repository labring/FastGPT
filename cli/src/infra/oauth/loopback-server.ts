import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CliArgumentError, CliAuthError } from '../../shared/errors';

const DEFAULT_LOOPBACK_TIMEOUT_MS = 5 * 60_000;

export type OAuthLoopbackCallbackResult = {
  code: string;
};

export type OAuthLoopbackServerHandle = {
  readonly redirectUri: string;
  waitForCallback: () => Promise<OAuthLoopbackCallbackResult>;
  close: () => Promise<void>;
};

const escapeHtml = (input: string): string =>
  input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const renderCallbackHtml = ({
  title,
  description,
  isError
}: {
  title: string;
  description: string;
  isError?: boolean;
}) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f8fafc; color: #0f172a; display: flex; align-items: center; justify-content: center; min-height: 100vh; }
    .card { max-width: 460px; width: 90%; background: #fff; border-radius: 16px; padding: 40px 36px; box-shadow: 0 16px 40px rgba(30,64,175,0.10), 0 1px 3px rgba(15,23,42,0.06); }
    h1 { margin: 0 0 12px; font-size: 22px; color: ${isError ? '#dc2626' : '#0f172a'}; }
    p { margin: 0; font-size: 14px; line-height: 1.6; color: #475569; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(description)}</p>
  </div>
</body>
</html>`;

const safeEquals = (left: string, right: string): boolean => {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
};

/**
 * 启动仅监听 127.0.0.1 随机空闲端口的临时 OAuth 回调服务（RFC 8252）。
 * 收到首次回调、超时或收到 SIGINT 后立即关闭监听，避免残留僵尸端口。
 */
export async function startOAuthLoopbackServer({
  expectedState,
  timeoutMs = DEFAULT_LOOPBACK_TIMEOUT_MS
}: {
  expectedState: string;
  timeoutMs?: number;
}): Promise<OAuthLoopbackServerHandle> {
  let settled = false;
  let resolveCallback!: (value: OAuthLoopbackCallbackResult) => void;
  let rejectCallback!: (error: unknown) => void;

  const callbackPromise = new Promise<OAuthLoopbackCallbackResult>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });
  // 防止在调用方 await waitForCallback() 前收到异常回调时触发未捕获 Rejection。
  callbackPromise.catch(() => {});

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET' || requestUrl.pathname !== '/callback') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    if (settled) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(
        renderCallbackHtml({
          title: 'Authorization Completed',
          description: 'You may close this tab and return to your terminal.'
        })
      );
      return;
    }

    const errorParam = requestUrl.searchParams.get('error');
    const state = requestUrl.searchParams.get('state') ?? '';
    const code = requestUrl.searchParams.get('code') ?? '';

    if (errorParam) {
      settled = true;
      res.writeHead(400, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(
        renderCallbackHtml({
          title: 'Authorization Failed',
          description: `OAuth authorization was not completed (${errorParam}). Return to your terminal to try again.`,
          isError: true
        })
      );
      void close().finally(() => {
        rejectCallback(
          new CliAuthError({
            code: 'AUTH_INVALID',
            message: `OAuth authorization failed: ${errorParam}`
          })
        );
      });
      return;
    }

    if (!state || !safeEquals(state, expectedState)) {
      settled = true;
      res.writeHead(400, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(
        renderCallbackHtml({
          title: 'Authorization Failed',
          description: 'State mismatch detected. Please return to your terminal and try again.',
          isError: true
        })
      );
      void close().finally(() => {
        rejectCallback(
          new CliAuthError({
            code: 'AUTH_INVALID',
            message: 'OAuth callback state mismatch (possible Login CSRF).'
          })
        );
      });
      return;
    }

    if (!code) {
      settled = true;
      res.writeHead(400, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(
        renderCallbackHtml({
          title: 'Authorization Failed',
          description: 'Missing authorization code. Please return to your terminal and try again.',
          isError: true
        })
      );
      void close().finally(() => {
        rejectCallback(
          new CliAuthError({
            code: 'AUTH_INVALID',
            message: 'OAuth callback did not include an authorization code.'
          })
        );
      });
      return;
    }

    settled = true;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(
      renderCallbackHtml({
        title: 'Authorization Successful',
        description:
          'FastGPT CLI is now signed in. You may close this page and return to your terminal.'
      })
    );
    void close().finally(() => {
      resolveCallback({ code });
    });
  });

  let closed = false;
  let timer: NodeJS.Timeout | undefined;

  const onSigInt = () => {
    if (!settled) {
      settled = true;
      void close().finally(() => {
        rejectCallback(new CliArgumentError('OAuth login cancelled by user.'));
      });
    }
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    process.off('SIGINT', onSigInt);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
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
