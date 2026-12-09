import { createHash, randomBytes } from 'node:crypto';
import { OAuthErrEnum } from '@fastgpt/global/common/error/code/oauth';
import {
  OAUTH_API_PATH,
  OAUTH_CLI_CLIENT_ID,
  OAUTH_CLI_SOURCE,
  OAUTH_CODE_CHALLENGE_METHOD_S256,
  OAUTH_DEFAULT_SCOPE,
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
import { startOAuthLoopbackServer } from '../../../infra/oauth/loopback-server';
import { openExternalUrl as defaultOpenExternalUrl } from '../../../infra/ui/external-opener';
import { CliApiError, CliArgumentError, CliAuthError, CliError } from '../../../shared/errors';
import type { LoginStrategy, LoginStrategyContext } from './login-strategy';

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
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
export function isHeadlessOAuthEnvironment(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) {
    return true;
  }
  if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return true;
  }
  return false;
}

const getErrorStatusText = (error: unknown): string | undefined => {
  if (error instanceof CliError && typeof error.details?.statusText === 'string') {
    return error.details.statusText;
  }
  return undefined;
};

const isOAuthEndpointNotFound = (error: unknown): boolean =>
  error instanceof CliError && Number(error.details?.httpStatus) === 404;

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

const authenticateViaLoopbackPkce = async (
  ctx: LoginStrategyContext,
  metadata: OAuthMetadataResponse
) => {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const state = randomBytes(24).toString('base64url');

  const startLoopback = ctx.startLoopbackServer ?? startOAuthLoopbackServer;
  const openBrowser = ctx.openExternalUrl ?? defaultOpenExternalUrl;
  const loopback = await startLoopback({ expectedState: state });

  try {
    const authorizeUrl = new URL(metadata.authorization_endpoint);
    authorizeUrl.searchParams.set('client_id', OAUTH_CLI_CLIENT_ID);
    authorizeUrl.searchParams.set('redirect_uri', loopback.redirectUri);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('state', state);
    authorizeUrl.searchParams.set('code_challenge', codeChallenge);
    authorizeUrl.searchParams.set('code_challenge_method', OAUTH_CODE_CHALLENGE_METHOD_S256);
    authorizeUrl.searchParams.set('scope', OAUTH_DEFAULT_SCOPE);

    const urlStr = authorizeUrl.toString();
    const opened = ctx.input.noBrowser ? false : await openBrowser(urlStr);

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
          code_verifier: codeVerifier,
          source: OAUTH_CLI_SOURCE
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

const authenticateViaDeviceCode = async (ctx: LoginStrategyContext, headless: boolean) => {
  const openBrowser = ctx.openExternalUrl ?? defaultOpenExternalUrl;

  const initiated = CreateOAuthDeviceCodeResponseSchema.parse(
    await ctx.client.request({
      method: 'POST',
      path: `${OAUTH_API_PATH}/device/code`,
      body: {
        client_id: OAUTH_CLI_CLIENT_ID,
        scope: OAUTH_DEFAULT_SCOPE,
        source: OAUTH_CLI_SOURCE
      }
    })
  );

  const shouldOpenBrowser = !headless && !ctx.input.noBrowser;
  const opened = shouldOpenBrowser ? await openBrowser(initiated.verification_uri_complete) : false;

  emitHint(
    ctx,
    'FastGPT Device Authorization',
    [
      opened
        ? `Browser opened to:\n${initiated.verification_uri_complete}`
        : `Open this link on any browser:\n${initiated.verification_uri_complete}`,
      '',
      `Or visit ${initiated.verification_uri} and enter code:`,
      `  ${initiated.user_code}`
    ].join('\n')
  );

  let intervalSeconds = initiated.interval;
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

      if (ctx.sleep) {
        await ctx.sleep(intervalSeconds * 1000);
      } else {
        await defaultSleep(intervalSeconds * 1000, abortController.signal);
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
              device_code: initiated.device_code,
              source: OAUTH_CLI_SOURCE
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
          continue;
        }
        if (statusText === OAuthErrEnum.slowDown) {
          intervalSeconds += OAUTH_DEVICE_SLOW_DOWN_INCREMENT_SECONDS;
          continue;
        }
        if (statusText === OAuthErrEnum.expiredToken) {
          throw new CliAuthError({
            code: 'AUTH_EXPIRED',
            message: 'Device authorization code expired.',
            hint: 'Run `fastgpt login --device` again to generate a new code.'
          });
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
export function createOAuthLoginStrategy(): LoginStrategy {
  return {
    method: 'oauth',
    authenticate: async (ctx) => {
      const metadata = await probeOAuthMetadata(ctx);
      const headless = isHeadlessOAuthEnvironment(ctx.env ?? process.env);
      const useDeviceFlow = ctx.input.device === true || headless;

      if (useDeviceFlow) {
        return authenticateViaDeviceCode(ctx, headless);
      }

      return authenticateViaLoopbackPkce(ctx, metadata);
    }
  };
}
