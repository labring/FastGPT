import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  OAUTH_CLI_CLIENT_ID,
  OAUTH_DEFAULT_SCOPE,
  OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
  OAUTH_GRANT_TYPE_DEVICE_CODE,
  OAUTH_GRANT_TYPE_REFRESH_TOKEN,
  OAUTH_RESPONSE_TYPE_CODE,
  OAUTH_TOKEN_ENDPOINT_AUTH_METHOD_NONE,
  OAUTH_WELL_KNOWN_PATH
} from '@fastgpt/global/support/user/oauth/constants';
import { startOAuthLoopbackServer } from '../../src/infra/oauth/loopback-server';
import { createOAuthLoginStrategy } from '../../src/domain/auth/strategies/oauth-login';
import type { FastGptHttpClient } from '../../src/infra/http/fastgpt-http-client';
import type { Prompter } from '../../src/infra/ui/prompter';
import { CliApiError, CliNetworkError } from '../../src/shared/errors';

const makeMockPrompter = (isInteractive = true): Prompter => ({
  isInteractive,
  text: vi.fn(),
  secret: vi.fn(),
  confirm: vi.fn(),
  select: vi.fn(),
  note: vi.fn(),
  spinner: () => ({
    start: vi.fn(),
    stop: vi.fn()
  })
});

const createMockHttpClient = (
  baseUrl: string,
  requestImpl: (params: {
    method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    path: string;
    body?: unknown;
  }) => Promise<unknown>
): FastGptHttpClient => ({
  baseUrl,
  request: vi.fn(requestImpl) as FastGptHttpClient['request'],
  requestRaw: vi.fn(),
  uploadMultipart: vi.fn(),
  uploadBinary: vi.fn(),
  putPresignedUrl: vi.fn(),
  streamSse: async function* () {}
});

const makeTokenResponse = () => ({
  access_token: `at.u1:cli1.1.1.${'a'.repeat(43)}`,
  token_type: 'Bearer' as const,
  expires_in: 900,
  refresh_token: `rt.u1:cli1.1.1.${'b'.repeat(43)}`,
  scope: OAUTH_DEFAULT_SCOPE,
  session: {
    sessionId: 'u1:cli1',
    serverTime: Date.now(),
    createdAt: Date.now(),
    accessExpiresAt: Date.now() + 900_000,
    refreshExpiresAt: Date.now() + 604_800_000,
    absoluteExpiresAt: Date.now() + 2_592_000_000,
    generation: 1,
    contextVersion: 1
  }
});

const makeMetadata = (issuer: string) => ({
  issuer,
  authorization_endpoint: `${issuer}/oauth/authorize`,
  token_endpoint: `${issuer}/api/oauth/token`,
  device_authorization_endpoint: `${issuer}/api/oauth/device/code`,
  response_types_supported: [OAUTH_RESPONSE_TYPE_CODE],
  grant_types_supported: [
    OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
    OAUTH_GRANT_TYPE_DEVICE_CODE,
    OAUTH_GRANT_TYPE_REFRESH_TOKEN
  ],
  token_endpoint_auth_methods_supported: [OAUTH_TOKEN_ENDPOINT_AUTH_METHOD_NONE],
  code_challenge_methods_supported: ['S256'],
  scopes_supported: [OAUTH_DEFAULT_SCOPE]
});

/** 剥离内联 <script> 双语词典后解析可见 HTML 节点，确保错误语言不会因脚本内嵌文案而误通过。 */
const parseVisibleCallbackHtml = (html: string) => {
  const withoutScripts = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  const lang = /<html\b[^>]*\blang="([^"]+)"/i.exec(withoutScripts)?.[1] ?? '';
  const title = /<title>([\s\S]*?)<\/title>/i.exec(withoutScripts)?.[1]?.trim() ?? '';
  const pageTitle = /<h1\b[^>]*id="pageTitle"[^>]*>([\s\S]*?)<\/h1>/i
    .exec(withoutScripts)?.[1]
    ?.trim();
  const primaryDesc = /<p\b[^>]*id="primaryDesc"[^>]*>([\s\S]*?)<\/p>/i
    .exec(withoutScripts)?.[1]
    ?.trim();
  const hintDesc = /<p\b[^>]*id="hintDesc"[^>]*>([\s\S]*?)<\/p>/i.exec(withoutScripts)?.[1]?.trim();
  return {
    withoutScripts,
    lang,
    title,
    pageTitle,
    primaryDesc,
    hintDesc
  };
};

/** 在隔离沙箱中执行回调页真实内联脚本，验证 #lang= 片段对可见 DOM 与 history.replaceState 的最高优先级。 */
const runInlineLocaleScript = ({
  html,
  hash,
  pathname = '/callback',
  search = '?code=fgac_test&state=state123'
}: {
  html: string;
  hash: string;
  pathname?: string;
  search?: string;
}) => {
  const scriptSource = /<script\b[^>]*>([\s\S]*?)<\/script>/i.exec(html)?.[1];
  expect(scriptSource).toBeTruthy();

  const initial = parseVisibleCallbackHtml(html);
  const elements: Record<string, { textContent: string }> = {
    pageTitle: { textContent: initial.pageTitle ?? '' },
    primaryDesc: { textContent: initial.primaryDesc ?? '' },
    hintDesc: { textContent: initial.hintDesc ?? '' }
  };
  const replaceState = vi.fn();
  const document = {
    documentElement: { lang: initial.lang },
    title: initial.title,
    getElementById: (id: string) => elements[id]
  };
  const window = {
    location: { hash, pathname, search },
    history: { replaceState }
  };

  vm.runInNewContext(scriptSource!, { window, document });

  return {
    lang: document.documentElement.lang,
    title: document.title,
    pageTitle: elements.pageTitle.textContent,
    primaryDesc: elements.primaryDesc.textContent,
    hintDesc: elements.hintDesc.textContent,
    replaceState
  };
};

const makeStrategy = (openExternalUrl = vi.fn(async () => false)) =>
  createOAuthLoginStrategy({
    startLoopbackServer: startOAuthLoopbackServer,
    openExternalUrl
  });

describe('OAuth loopback server', () => {
  it('verifies visible locale rendering and precedence (#lang > explicit CLI locale > Accept-Language > en) plus error UI', async () => {
    // 1. 默认无显式语言且无 Accept-Language 时，可见 HTML 必须渲染英文，不含中文可见文案。
    const serverDefault = await startOAuthLoopbackServer({
      expectedState: 'valid-state-1234',
      timeoutMs: 5_000
    });
    const waitDefault = serverDefault.waitForCallback();
    const resDefault = await fetch(
      `${serverDefault.redirectUri}?code=fgac_test123&state=valid-state-1234`
    );
    expect(resDefault.status).toBe(200);
    const htmlDefault = await resDefault.text();
    const visibleDefault = parseVisibleCallbackHtml(htmlDefault);
    expect(visibleDefault.lang).toBe('en');
    expect(visibleDefault.title).toBe('Authorization Successful - FastGPT');
    expect(visibleDefault.pageTitle).toBe('Authorization Successful');
    expect(visibleDefault.primaryDesc).toContain('FastGPT CLI is now authorized');
    expect(visibleDefault.withoutScripts).not.toContain('授权成功');
    expect(visibleDefault.withoutScripts).not.toContain('$ fastgpt login');
    await expect(waitDefault).resolves.toEqual({ code: 'fgac_test123' });

    // 2. 浏览器 Accept-Language 按 q 权重决定语言：zh-CN 权重更高时可见 HTML 为中文。
    const serverZhWeight = await startOAuthLoopbackServer({
      expectedState: 'valid-state-zh',
      timeoutMs: 5_000
    });
    const waitZhWeight = serverZhWeight.waitForCallback();
    const resZhWeight = await fetch(
      `${serverZhWeight.redirectUri}?code=fgac_zh123&state=valid-state-zh`,
      {
        headers: { 'Accept-Language': 'en-US;q=0.5,zh-CN;q=0.9,en;q=0.4' }
      }
    );
    expect(resZhWeight.status).toBe(200);
    const htmlZhWeight = await resZhWeight.text();
    const visibleZh = parseVisibleCallbackHtml(htmlZhWeight);
    expect(visibleZh.lang).toBe('zh-CN');
    expect(visibleZh.title).toBe('授权成功 - FastGPT');
    expect(visibleZh.pageTitle).toBe('授权成功');
    expect(visibleZh.primaryDesc).toBe('已允许 FastGPT CLI 使用您的 FastGPT 账号登录');
    expect(visibleZh.hintDesc).toBe('您可以关闭此页面并返回终端');
    expect(visibleZh.withoutScripts).not.toContain('Authorization Successful');
    await expect(waitZhWeight).resolves.toEqual({ code: 'fgac_zh123' });

    // 3. 显式 CLI --language 优先级高于浏览器 Accept-Language（中覆盖英、英覆盖中）。
    const serverExplicitZh = await startOAuthLoopbackServer({
      expectedState: 'valid-state-explicit-zh',
      timeoutMs: 5_000,
      locale: 'zh-Hant'
    });
    const waitExplicitZh = serverExplicitZh.waitForCallback();
    const resExplicitZh = await fetch(
      `${serverExplicitZh.redirectUri}?code=fgac_exp_zh&state=valid-state-explicit-zh`,
      {
        headers: { 'Accept-Language': 'en-US,en;q=0.9' }
      }
    );
    expect(resExplicitZh.status).toBe(200);
    const visibleExplicitZh = parseVisibleCallbackHtml(await resExplicitZh.text());
    expect(visibleExplicitZh.lang).toBe('zh-CN');
    expect(visibleExplicitZh.pageTitle).toBe('授权成功');
    await expect(waitExplicitZh).resolves.toEqual({ code: 'fgac_exp_zh' });

    const serverExplicitEn = await startOAuthLoopbackServer({
      expectedState: 'valid-state-explicit-en',
      timeoutMs: 5_000,
      locale: 'en'
    });
    const waitExplicitEn = serverExplicitEn.waitForCallback();
    const resExplicitEn = await fetch(
      `${serverExplicitEn.redirectUri}?code=fgac_exp_en&state=valid-state-explicit-en`,
      {
        headers: { 'Accept-Language': 'zh-CN,zh;q=0.9' }
      }
    );
    expect(resExplicitEn.status).toBe(200);
    const htmlExplicitEn = await resExplicitEn.text();
    const visibleExplicitEn = parseVisibleCallbackHtml(htmlExplicitEn);
    expect(visibleExplicitEn.lang).toBe('en');
    expect(visibleExplicitEn.pageTitle).toBe('Authorization Successful');
    await expect(waitExplicitEn).resolves.toEqual({ code: 'fgac_exp_en' });

    // 4. 授权页回跳携带的 #lang= 片段优先级最高（可覆盖显式 CLI 语言与 Accept-Language）并清理 URL hash。
    const overriddenToZh = runInlineLocaleScript({
      html: htmlExplicitEn,
      hash: '#lang=zh-CN'
    });
    expect(overriddenToZh.lang).toBe('zh-CN');
    expect(overriddenToZh.title).toBe('授权成功 - FastGPT');
    expect(overriddenToZh.pageTitle).toBe('授权成功');
    expect(overriddenToZh.primaryDesc).toBe('已允许 FastGPT CLI 使用您的 FastGPT 账号登录');
    expect(overriddenToZh.hintDesc).toBe('您可以关闭此页面并返回终端');
    expect(overriddenToZh.replaceState).toHaveBeenCalledWith(
      null,
      '',
      '/callback?code=fgac_test&state=state123'
    );

    const overriddenToEn = runInlineLocaleScript({
      html: htmlZhWeight,
      hash: '#lang=en'
    });
    expect(overriddenToEn.lang).toBe('en');
    expect(overriddenToEn.pageTitle).toBe('Authorization Successful');

    // 无 #lang= 时保持 SSR 渲染语言不变。
    const untouchedZh = runInlineLocaleScript({
      html: htmlZhWeight,
      hash: ''
    });
    expect(untouchedZh.lang).toBe('zh-CN');
    expect(untouchedZh.pageTitle).toBe('授权成功');
    expect(untouchedZh.replaceState).not.toHaveBeenCalled();

    // 5. state 不匹配（Login CSRF）拒绝回调并按可见语言渲染失败页与重试命令。
    const serverErr = await startOAuthLoopbackServer({
      expectedState: 'expected-state-9999',
      timeoutMs: 5_000
    });
    const waitErr = expect(serverErr.waitForCallback()).rejects.toThrow(/state mismatch/i);
    const resErr = await fetch(`${serverErr.redirectUri}?code=fgac_evil&state=wrong-state`, {
      headers: { 'Accept-Language': 'zh-CN' }
    });
    expect(resErr.status).toBe(400);
    const visibleErr = parseVisibleCallbackHtml(await resErr.text());
    expect(visibleErr.lang).toBe('zh-CN');
    expect(visibleErr.pageTitle).toBe('授权失败');
    expect(visibleErr.withoutScripts).toContain('$ fastgpt login');
    expect(visibleErr.withoutScripts).not.toContain('Authorization Failed');
    await waitErr;
  });
});

describe('OAuth login strategy', () => {
  it('discovers RFC 8414 metadata (including subpath issuer), uses discovered endpoints with form-urlencoded, and verifies PKCE S256', async () => {
    const strategy = makeStrategy();
    const tokenResponse = makeTokenResponse();
    let capturedChallenge = '';
    let capturedVerifier = '';
    let capturedAllowInsecureHttp: boolean | undefined;

    const client = createMockHttpClient(
      'https://cloud.fastgpt.cn/fastgpt/api',
      async ({ method, path, body }) => {
        if (
          method === 'GET' &&
          path === `https://cloud.fastgpt.cn${OAUTH_WELL_KNOWN_PATH}/fastgpt`
        ) {
          return makeMetadata('https://cloud.fastgpt.cn/fastgpt');
        }
        if (method === 'POST' && path === 'https://cloud.fastgpt.cn/fastgpt/api/oauth/token') {
          expect(body).toBeInstanceOf(URLSearchParams);
          const payload = body as URLSearchParams;
          expect(payload.get('grant_type')).toBe(OAUTH_GRANT_TYPE_AUTHORIZATION_CODE);
          expect(payload.get('client_id')).toBe(OAUTH_CLI_CLIENT_ID);
          expect(payload.get('code')).toBe('fgac_loopback_ok');
          expect(payload.has('source')).toBe(false);
          capturedVerifier = payload.get('code_verifier') ?? '';
          return tokenResponse;
        }
        throw new Error(`Unexpected request: ${method} ${path}`);
      }
    );

    const auth = await strategy.authenticate({
      input: { oauth: true, language: 'zh-CN' },
      client,
      prompter: makeMockPrompter(true),
      readStdin: vi.fn(),
      allowInsecureHttp: true,
      env: { DISPLAY: ':0' },
      openExternalUrl: async (url, options) => {
        capturedAllowInsecureHttp = options?.allowInsecureHttp;
        const parsed = new URL(url);
        expect(parsed.pathname).toBe('/fastgpt/oauth/authorize');
        capturedChallenge = parsed.searchParams.get('code_challenge') ?? '';
        const redirectUri = parsed.searchParams.get('redirect_uri')!;
        const state = parsed.searchParams.get('state')!;
        void fetch(`${redirectUri}?code=fgac_loopback_ok&state=${encodeURIComponent(state)}`);
        return true;
      }
    });

    expect(auth).toEqual({
      authType: 'token',
      secret: tokenResponse.access_token,
      refreshToken: tokenResponse.refresh_token,
      session: tokenResponse.session
    });
    expect(capturedAllowInsecureHttp).toBe(true);
    expect(createHash('sha256').update(capturedVerifier).digest('base64url')).toBe(
      capturedChallenge
    );
  });

  it('verifies exact RFC 8414 §3.3 issuer match for root and subpath deployments and rejects same-origin different-path or cross-origin endpoints', async () => {
    const strategy = makeStrategy();
    const tokenResponse = makeTokenResponse();

    // 1. 合法根路径部署（issuer 与 baseUrl 推导一致）应成功完成 Loopback PKCE 流程。
    const rootClient = createMockHttpClient(
      'https://cloud.fastgpt.cn/api',
      async ({ method, path }) => {
        if (method === 'GET' && path === `https://cloud.fastgpt.cn${OAUTH_WELL_KNOWN_PATH}`) {
          return makeMetadata('https://cloud.fastgpt.cn');
        }
        if (method === 'POST' && path === 'https://cloud.fastgpt.cn/api/oauth/token') {
          return tokenResponse;
        }
        throw new Error(`Unexpected request: ${method} ${path}`);
      }
    );
    const rootAuth = await strategy.authenticate({
      input: { oauth: true, language: 'zh-CN' },
      client: rootClient,
      prompter: makeMockPrompter(true),
      readStdin: vi.fn(),
      env: { DISPLAY: ':0' },
      openExternalUrl: async (url) => {
        const parsed = new URL(url);
        expect(parsed.pathname).toBe('/oauth/authorize');
        const redirectUri = parsed.searchParams.get('redirect_uri')!;
        const state = parsed.searchParams.get('state')!;
        void fetch(`${redirectUri}?code=fgac_root_ok&state=${encodeURIComponent(state)}`);
        return true;
      }
    });
    expect(rootAuth.secret).toBe(tokenResponse.access_token);

    // 2. 同域不同子路径多实例串台（实例 A 收到实例 B 的发现文档），打开浏览器或发起设备申请前必须拒绝。
    const openExternalUrl = vi.fn(async () => true);
    const mismatchCases = [
      {
        baseUrl: 'https://cloud.fastgpt.cn/instance-a/api',
        returnedIssuer: 'https://cloud.fastgpt.cn/instance-b',
        device: false
      },
      {
        baseUrl: 'https://cloud.fastgpt.cn/instance-a/api',
        returnedIssuer: 'https://cloud.fastgpt.cn/instance-b',
        device: true
      },
      {
        baseUrl: 'https://cloud.fastgpt.cn/api',
        returnedIssuer: 'https://cloud.fastgpt.cn/other',
        device: false
      },
      {
        baseUrl: 'https://cloud.fastgpt.cn/fastgpt/api',
        returnedIssuer: 'https://cloud.fastgpt.cn',
        device: false
      },
      {
        baseUrl: 'https://cloud.fastgpt.cn/fastgpt/api',
        returnedIssuer: 'https://cloud.fastgpt.cn/fastgpt/',
        device: false
      }
    ];

    for (const testCase of mismatchCases) {
      const requestSpy = vi.fn(async ({ method }: { method: string }) => {
        if (method === 'GET') {
          return {
            ...makeMetadata(testCase.returnedIssuer.replace(/\/+$/, '')),
            issuer: testCase.returnedIssuer
          };
        }
        throw new Error('Should not call authorization or device endpoint after issuer mismatch');
      });
      const mismatchClient = createMockHttpClient(testCase.baseUrl, requestSpy);

      await expect(
        strategy.authenticate({
          input: { oauth: true, device: testCase.device, language: 'zh-CN' },
          client: mismatchClient,
          prompter: makeMockPrompter(true),
          readStdin: vi.fn(),
          env: { DISPLAY: ':0' },
          openExternalUrl
        })
      ).rejects.toMatchObject({ code: 'TLS_OR_URL_INVALID' });

      expect(requestSpy).toHaveBeenCalledTimes(1);
      expect(openExternalUrl).not.toHaveBeenCalled();
    }

    // 3. issuer 一致但端点跨源时仍拒绝。
    const client = createMockHttpClient('https://cloud.fastgpt.cn/api', async () => ({
      ...makeMetadata('https://cloud.fastgpt.cn'),
      authorization_endpoint: 'https://phish.attacker.example/oauth/authorize'
    }));

    await expect(
      strategy.authenticate({
        input: { oauth: true, language: 'zh-CN' },
        client,
        prompter: makeMockPrompter(true),
        readStdin: vi.fn(),
        env: { DISPLAY: ':0' },
        openExternalUrl
      })
    ).rejects.toMatchObject({ code: 'TLS_OR_URL_INVALID' });
    expect(openExternalUrl).not.toHaveBeenCalled();

    const evilTokenClient = createMockHttpClient('https://cloud.fastgpt.cn/api', async () => ({
      ...makeMetadata('https://cloud.fastgpt.cn'),
      token_endpoint: 'https://steal.attacker.example/api/oauth/token'
    }));
    await expect(
      strategy.authenticate({
        input: { oauth: true, language: 'zh-CN' },
        client: evilTokenClient,
        prompter: makeMockPrompter(true),
        readStdin: vi.fn(),
        env: { DISPLAY: ':0' },
        openExternalUrl
      })
    ).rejects.toMatchObject({ code: 'TLS_OR_URL_INVALID' });
  });

  it('auto-routes SSH to RFC 8628 Device Code flow using discovered endpoints, form-urlencoded, and standard RFC error codes', async () => {
    const strategy = makeStrategy();
    const tokenResponse = makeTokenResponse();
    let pollAttempt = 0;
    const sleepCalls: number[] = [];

    const client = createMockHttpClient(
      'https://cloud.fastgpt.cn/api',
      async ({ method, path, body }) => {
        if (method === 'GET' && path === `https://cloud.fastgpt.cn${OAUTH_WELL_KNOWN_PATH}`) {
          return makeMetadata('https://cloud.fastgpt.cn');
        }
        if (method === 'POST' && path === 'https://cloud.fastgpt.cn/api/oauth/device/code') {
          expect(body).toBeInstanceOf(URLSearchParams);
          const payload = body as URLSearchParams;
          expect(payload.get('client_id')).toBe(OAUTH_CLI_CLIENT_ID);
          return {
            device_code: 'fgdc_test_device',
            user_code: 'K7M2-P9QX',
            verification_uri: 'https://cloud.fastgpt.cn/oauth/device',
            verification_uri_complete: 'https://cloud.fastgpt.cn/oauth/device?user_code=K7M2-P9QX',
            expires_in: 600,
            interval: 25
          };
        }
        if (method === 'POST' && path === 'https://cloud.fastgpt.cn/api/oauth/token') {
          expect(body).toBeInstanceOf(URLSearchParams);
          pollAttempt += 1;
          if (pollAttempt === 1) {
            throw new CliApiError({
              code: 'API_ERROR',
              message: 'Authorization pending',
              details: { statusText: 'authorization_pending', httpStatus: 400 }
            });
          }
          if (pollAttempt === 2) {
            throw new CliApiError({
              code: 'API_ERROR',
              message: 'Slow down',
              details: { statusText: 'slow_down', httpStatus: 400 }
            });
          }
          if (pollAttempt === 3) {
            throw new CliApiError({
              code: 'API_ERROR',
              message: 'Slow down again',
              details: { statusText: 'slow_down', httpStatus: 400 }
            });
          }
          if (pollAttempt === 4) {
            throw new CliNetworkError('Temporary socket reset');
          }
          return tokenResponse;
        }
        throw new Error(`Unexpected request: ${method} ${path}`);
      }
    );

    const auth = await strategy.authenticate({
      input: { language: 'zh-CN' },
      client,
      prompter: makeMockPrompter(true),
      readStdin: vi.fn(),
      env: { SSH_CONNECTION: 'client 12345 server 22' },
      sleep: async (ms) => {
        sleepCalls.push(ms);
      }
    });

    expect(auth.secret).toBe(tokenResponse.access_token);
    expect(sleepCalls).toEqual([25_000, 25_000, 30_000, 30_000, 30_000]);
  });

  it('throws OAUTH_UNSUPPORTED on 404 metadata without opening browser', async () => {
    const strategy = makeStrategy();
    const openExternalUrl = vi.fn();

    const client = createMockHttpClient('https://legacy.fastgpt.cn/api', async () => {
      throw new CliApiError({
        code: 'API_ERROR',
        message: 'Not found',
        details: { httpStatus: 404 }
      });
    });

    await expect(
      strategy.authenticate({
        input: { oauth: true, language: 'zh-CN' },
        client,
        prompter: makeMockPrompter(true),
        readStdin: vi.fn(),
        openExternalUrl
      })
    ).rejects.toMatchObject({
      code: 'SERVER_CLI_UNSUPPORTED',
      details: expect.objectContaining({ reason: 'oauth_unsupported' })
    });
    expect(openExternalUrl).not.toHaveBeenCalled();
  });
});
