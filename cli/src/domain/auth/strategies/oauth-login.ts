import { createHash, randomBytes } from 'node:crypto';
import { OAuthErrEnum } from '@fastgpt/global/common/error/code/oauth';
import {
  OAUTH_API_PATH,
  OAUTH_CLI_CLIENT_ID,
  OAUTH_CODE_CHALLENGE_METHOD_S256,
  OAUTH_DEFAULT_SCOPE,
  OAUTH_DEVICE_MAX_POLL_INTERVAL_SECONDS,
  OAUTH_DEVICE_SLOW_DOWN_INCREMENT_SECONDS,
  OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
  OAUTH_GRANT_TYPE_DEVICE_CODE
} from '@fastgpt/global/support/user/oauth/constants';
import {
  CreateOAuthDeviceCodeResponseSchema,
  ExchangeOAuthTokenResponseSchema,
  OAuthMetadataResponseSchema,
  type OAuthMetadataResponse
} from '@fastgpt/global/openapi/support/user/account/oauth/api';
import {
  CliApiError,
  CliArgumentError,
  CliAuthError,
  CliError,
  CliNetworkError
} from '../../../shared/errors';
import type {
  LoginStrategy,
  LoginStrategyContext,
  OpenExternalUrlFn,
  StartOAuthLoopbackServerFn
} from './login-strategy';

const MAX_TRANSIENT_POLL_ERRORS = 3;

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    // Device Code 轮询期间不能 unref，否则无监听端口的 CLI 进程会在首个 sleep 提前退出。
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** 检测当前终端是否处于 SSH / 容器 / 无 GUI 环境，自动切换为 RFC 8628 Device Code 模式。 */
const isHeadlessOAuthEnvironment = (
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): boolean => {
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) {
    return true;
  }
  if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return true;
  }
  return false;
};

/** 校验服务端返回的浏览器授权 URL 与已信任的 client.baseUrl 严格同源，防止钓鱼或错误反代头跳转。 */
const assertSameOriginOAuthUrl = (rawUrl: string, baseUrl: string, label: string): URL => {
  let target: URL;
  let expected: URL;
  try {
    target = new URL(rawUrl);
    expected = new URL(baseUrl);
  } catch {
    throw new CliAuthError({
      code: 'TLS_OR_URL_INVALID',
      message: `Invalid OAuth ${label} returned by server.`
    });
  }

  if (
    (target.protocol !== 'https:' && target.protocol !== 'http:') ||
    target.origin !== expected.origin
  ) {
    throw new CliAuthError({
      code: 'TLS_OR_URL_INVALID',
      message: `Refusing cross-origin OAuth ${label} (${target.origin}); expected ${expected.origin}.`,
      hint: 'Check the server publicUrl / reverse-proxy configuration.'
    });
  }
  return target;
};

const getErrorStatusText = (error: unknown): string | undefined => {
  if (error instanceof CliError && typeof error.details?.statusText === 'string') {
    return error.details.statusText;
  }
  return undefined;
};

const isOAuthEndpointNotFound = (error: unknown): boolean =>
  error instanceof CliError && Number(error.details?.httpStatus) === 404;

const isTransientPollError = (error: unknown): boolean => {
  if (error instanceof CliNetworkError) return true;
  if (error instanceof CliError) {
    const status = Number(error.details?.httpStatus);
    return Number.isFinite(status) && status >= 500;
  }
  return false;
};

const emitHint = (ctx: LoginStrategyContext, title: string, body: string) => {
  if (ctx.prompter.isInteractive) {
    ctx.prompter.note(body, title);
    return;
  }
  ctx.stderr?.(`${title}\n${body}`);
};

const probeOAuthMetadata = async (ctx: LoginStrategyContext): Promise<OAuthMetadataResponse> => {
  try {
    const raw = await ctx.client.request({
      method: 'GET',
      path: `${OAUTH_API_PATH}/metadata`
    });
    return OAuthMetadataResponseSchema.parse(raw);
  } catch (error) {
    if (isOAuthEndpointNotFound(error)) {
      throw new CliApiError({
        code: 'SERVER_CLI_UNSUPPORTED',
        message: 'This FastGPT server does not support OAuth login yet.',
        hint: 'Upgrade the server, or sign in with --username --password-stdin, --api-key-stdin, or --token-stdin.',
        details: { httpStatus: 404, reason: 'oauth_unsupported' }
      });
    }
    throw error;
  }
};

type OAuthStrategyDeps = {
  startLoopbackServer: StartOAuthLoopbackServerFn;
  openExternalUrl: OpenExternalUrlFn;
};

const authenticateViaLoopbackPkce = async (
  ctx: LoginStrategyContext,
  metadata: OAuthMetadataResponse,
  deps: OAuthStrategyDeps
) => {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const state = randomBytes(24).toString('base64url');

  const authorizeUrl = assertSameOriginOAuthUrl(
    metadata.authorization_endpoint,
    ctx.client.baseUrl,
    'authorization_endpoint'
  );

  const startLoopback = ctx.startLoopbackServer ?? deps.startLoopbackServer;
  const openBrowser = ctx.openExternalUrl ?? deps.openExternalUrl;
  const loopback = await startLoopback({
    expectedState: state,
    locale: ctx.input.explicitLanguage
  });

  try {
    authorizeUrl.searchParams.set('client_id', OAUTH_CLI_CLIENT_ID);
    authorizeUrl.searchParams.set('redirect_uri', loopback.redirectUri);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('state', state);
    authorizeUrl.searchParams.set('code_challenge', codeChallenge);
    authorizeUrl.searchParams.set('code_challenge_method', OAUTH_CODE_CHALLENGE_METHOD_S256);
    authorizeUrl.searchParams.set('scope', OAUTH_DEFAULT_SCOPE);

    const urlStr = authorizeUrl.toString();
    const opened = ctx.input.noBrowser
      ? false
      : await openBrowser(urlStr, { allowInsecureHttp: ctx.allowInsecureHttp });

    emitHint(
      ctx,
      opened ? 'Browser Opened for FastGPT Login' : 'Open Link to Authorize FastGPT CLI',
      opened
        ? `If your browser did not open automatically, visit:\n${urlStr}`
        : `Open this URL in your browser to authorize FastGPT CLI:\n${urlStr}\n\nTip: On SSH/headless machines, run \`fastgpt login --device\`.`
    );

    const spinner = ctx.prompter.spinner();
    spinner.start('Waiting for browser authorization...');
    let code: string;
    try {
      const callback = await loopback.waitForCallback();
      code = callback.code;
      spinner.stop('Authorization approved. Completing sign-in...');
    } catch (error) {
      spinner.stop('Authorization interrupted.');
      throw error;
    }

    const exchanged = ExchangeOAuthTokenResponseSchema.parse(
      await ctx.client.request({
        method: 'POST',
        path: `${OAUTH_API_PATH}/token`,
        body: {
          grant_type: OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
          client_id: OAUTH_CLI_CLIENT_ID,
          code,
          redirect_uri: loopback.redirectUri,
          code_verifier: codeVerifier
        }
      })
    );

    return {
      authType: 'token' as const,
      secret: exchanged.token,
      refreshToken: exchanged.refreshToken,
      session: exchanged.session
    };
  } finally {
    await loopback.close();
  }
};

const authenticateViaDeviceCode = async (
  ctx: LoginStrategyContext,
  headless: boolean,
  deps: OAuthStrategyDeps
) => {
  const openBrowser = ctx.openExternalUrl ?? deps.openExternalUrl;

  const initiated = CreateOAuthDeviceCodeResponseSchema.parse(
    await ctx.client.request({
      method: 'POST',
      path: `${OAUTH_API_PATH}/device/code`,
      body: {
        client_id: OAUTH_CLI_CLIENT_ID,
        scope: OAUTH_DEFAULT_SCOPE
      }
    })
  );

  const verificationUri = assertSameOriginOAuthUrl(
    initiated.verification_uri,
    ctx.client.baseUrl,
    'verification_uri'
  ).toString();
  const verificationUriComplete = assertSameOriginOAuthUrl(
    initiated.verification_uri_complete,
    ctx.client.baseUrl,
    'verification_uri_complete'
  ).toString();

  const shouldOpenBrowser = !headless && !ctx.input.noBrowser;
  const opened = shouldOpenBrowser
    ? await openBrowser(verificationUriComplete, { allowInsecureHttp: ctx.allowInsecureHttp })
    : false;

  emitHint(
    ctx,
    'FastGPT Device Authorization',
    [
      opened
        ? `Browser opened to:\n${verificationUriComplete}`
        : `Open this link on any browser:\n${verificationUriComplete}`,
      '',
      `Or visit ${verificationUri} and enter code:`,
      `  ${initiated.user_code}`
    ].join('\n')
  );

  let intervalSeconds = initiated.interval;
  let consecutiveTransientErrors = 0;
  const deadline = Date.now() + initiated.expires_in * 1000;
  const abortController = new AbortController();
  const onSigInt = () => {
    abortController.abort();
  };
  process.on('SIGINT', onSigInt);

  const spinner = ctx.prompter.spinner();
  spinner.start(`Waiting for authorization (code: ${initiated.user_code})...`);

  try {
    while (Date.now() < deadline) {
      if (abortController.signal.aborted) {
        throw new CliArgumentError('Device authorization cancelled by user.');
      }

      const waitMs = Math.min(intervalSeconds * 1000, Math.max(0, deadline - Date.now()));
      if (waitMs <= 0) break;

      if (ctx.sleep) {
        await ctx.sleep(waitMs);
      } else {
        await defaultSleep(waitMs, abortController.signal);
      }
      if (abortController.signal.aborted) {
        throw new CliArgumentError('Device authorization cancelled by user.');
      }

      try {
        const exchanged = ExchangeOAuthTokenResponseSchema.parse(
          await ctx.client.request({
            method: 'POST',
            path: `${OAUTH_API_PATH}/token`,
            body: {
              grant_type: OAUTH_GRANT_TYPE_DEVICE_CODE,
              client_id: OAUTH_CLI_CLIENT_ID,
              device_code: initiated.device_code
            }
          })
        );
        spinner.stop('Device authorization approved.');
        return {
          authType: 'token' as const,
          secret: exchanged.token,
          refreshToken: exchanged.refreshToken,
          session: exchanged.session
        };
      } catch (error) {
        const statusText = getErrorStatusText(error);
        if (statusText === OAuthErrEnum.authorizationPending) {
          consecutiveTransientErrors = 0;
          continue;
        }
        if (statusText === OAuthErrEnum.slowDown) {
          consecutiveTransientErrors = 0;
          intervalSeconds = Math.min(
            intervalSeconds + OAUTH_DEVICE_SLOW_DOWN_INCREMENT_SECONDS,
            OAUTH_DEVICE_MAX_POLL_INTERVAL_SECONDS
          );
          continue;
        }
        if (statusText === OAuthErrEnum.expiredToken) {
          throw new CliAuthError({
            code: 'AUTH_EXPIRED',
            message: 'Device authorization code expired.',
            hint: 'Run `fastgpt login --device` again to generate a new code.'
          });
        }
        if (isTransientPollError(error) && consecutiveTransientErrors < MAX_TRANSIENT_POLL_ERRORS) {
          consecutiveTransientErrors += 1;
          continue;
        }
        throw error;
      }
    }

    throw new CliAuthError({
      code: 'AUTH_EXPIRED',
      message: 'Device authorization timed out.',
      hint: 'Run `fastgpt login --device` again to generate a new code.'
    });
  } catch (error) {
    spinner.stop('Device authorization did not complete.');
    throw error;
  } finally {
    process.off('SIGINT', onSigInt);
  }
};

/**
 * Browser OAuth 2.0 登录策略：
 * 先探测服务端元数据（避免对旧服务端打开 404 浏览器页），再按终端环境自动路由
 * 本机 Loopback + PKCE (RFC 8252) 或无头/SSH Device Code (RFC 8628)。
 */
export function createOAuthLoginStrategy(deps: OAuthStrategyDeps): LoginStrategy {
  return {
    method: 'oauth',
    authenticate: async (ctx) => {
      const metadata = await probeOAuthMetadata(ctx);
      const headless = isHeadlessOAuthEnvironment(ctx.env ?? process.env);
      const useDeviceFlow = ctx.input.device === true || headless;

      if (useDeviceFlow) {
        return authenticateViaDeviceCode(ctx, headless, deps);
      }

      return authenticateViaLoopbackPkce(ctx, metadata, deps);
    }
  };
}
