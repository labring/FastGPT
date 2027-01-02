import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { SystemPluginToolRepository } from '@fastgpt/dal/db/repos/systemPluginTool/repo.type';
import { PluginErrEnum } from '@fastgpt/global/common/error/code/plugin';
import { resetDalRepoOverrides } from '../../utils/dalRepoMock';

vi.unmock('@fastgpt/service/common/response');

const loggerMocks = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn()
}));

const dalMocks = vi.hoisted(() => ({
  findByPluginId: vi.fn<SystemPluginToolRepository['findByPluginId']>(),
  findByPluginIds: vi.fn<SystemPluginToolRepository['findByPluginIds']>()
}));

const systemToolOverrides = vi.hoisted(
  (): Partial<Pick<SystemPluginToolRepository, 'findByPluginId' | 'findByPluginIds'>> => ({})
);

vi.mock('@fastgpt/service/common/logger', () => ({
  getLogger: () => loggerMocks,
  LogCategories: {
    HTTP: {
      ERROR: 'http.error'
    }
  }
}));

vi.mock('@fastgpt/service/common/profiling', () => ({
  markProfileError: vi.fn()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('../../utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'SystemPluginToolRepository',
    overrides: systemToolOverrides
  });
});

import {
  getPluginClient,
  pluginClient,
  withPluginClientLocale
} from '@fastgpt/service/thirdProvider/fastgptPlugin';
import {
  attachPluginErrorMeta,
  extractPluginErrorCode,
  extractPluginErrorReason,
  isPluginNotFoundError
} from '@fastgpt/service/thirdProvider/fastgptPlugin/error';
import { SystemToolRepo } from '@fastgpt/service/core/app/tool/systemTool/systemTool.repo';
import { processError } from '@fastgpt/service/common/response';

const jsonResponse = (body: unknown, status: number, statusText = '') =>
  new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { 'Content-Type': 'application/json' }
  });

const createDeferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

describe('fastgptPlugin structured error preservation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dalMocks.findByPluginId.mockResolvedValue(null);
    dalMocks.findByPluginIds.mockResolvedValue([]);
    systemToolOverrides.findByPluginId = dalMocks.findByPluginId;
    systemToolOverrides.findByPluginIds = dalMocks.findByPluginIds;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDalRepoOverrides(systemToolOverrides);
  });

  it('preserves status and structured error code for 404 responses with and without locale context', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              code: 'plugin.runtime.plugin_not_found',
              message: 'Failed to get tool detail',
              reason: { en: 'Plugin not found', 'zh-CN': '插件不存在' }
            }
          },
          404,
          'Not Found'
        )
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              message: 'Failed to get tool detail',
              cause: {
                reason: { en: 'Plugin not found', 'zh-CN': '插件不存在' }
              }
            }
          },
          404,
          'Not Found'
        )
      );

    // 1. 无 locale 上下文时仍保留 HTTP 404 与结构化错误码（如 getSystemToolRuntime 路径）。
    const withoutLocaleError = await pluginClient
      .getTool({ pluginId: 'missing-new', source: 'commercial' })
      .catch((error: unknown) => error);

    expect(withoutLocaleError).toBeInstanceOf(Error);
    expect(withoutLocaleError).toMatchObject({
      status: 404,
      code: 'plugin.runtime.plugin_not_found'
    });
    expect(isPluginNotFoundError(withoutLocaleError)).toBe(true);

    // 2. 有 locale 上下文时兼容嵌套 error.cause.reason 本地化，同时保留 HTTP 404。
    const withLocaleError = await withPluginClientLocale('zh-CN', () =>
      getPluginClient().getTool({ pluginId: 'missing-legacy', source: 'commercial' })
    ).catch((error: unknown) => error);

    expect(withLocaleError).toBeInstanceOf(Error);
    expect(withLocaleError).toMatchObject({
      message: '插件不存在',
      status: 404
    });
    expect(isPluginNotFoundError(withLocaleError)).toBe(true);
  });

  it('supports string error.cause.reason localization and non-JSON 404 responses', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              message: 'Failed to get tool detail',
              cause: { reason: 'Plugin not found' }
            }
          },
          404
        )
      )
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }));

    const stringReasonError = await withPluginClientLocale('en', () =>
      pluginClient.getTool({ pluginId: 'missing-str', source: 'commercial' })
    ).catch((error: unknown) => error);

    expect(stringReasonError).toMatchObject({
      message: 'Plugin not found',
      status: 404
    });
    expect(isPluginNotFoundError(stringReasonError)).toBe(true);

    const plainTextError = await pluginClient
      .getTool({ pluginId: 'missing-text', source: 'commercial' })
      .catch((error: unknown) => error);

    expect(plainTextError).toMatchObject({ status: 404 });
    expect(isPluginNotFoundError(plainTextError)).toBe(true);
  });

  it('isolates per-call error metadata across concurrent interleaved requests', async () => {
    const missingDeferred = createDeferred<Response>();
    const brokenDeferred = createDeferred<Response>();
    const healthyDeferred = createDeferred<Response>();

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('pluginId=missing')) return missingDeferred.promise;
      if (url.includes('pluginId=broken')) return brokenDeferred.promise;
      return healthyDeferred.promise;
    });

    const pending = withPluginClientLocale('en', () =>
      Promise.allSettled([
        pluginClient.getTool({ pluginId: 'missing', source: 'commercial' }),
        pluginClient.getTool({ pluginId: 'broken', source: 'commercial' }),
        pluginClient.getTool({ pluginId: 'healthy', source: 'system' })
      ])
    );

    // 故意让 500 先返回、404 后返回，验证并发调用间不会互相覆盖错误元信息。
    brokenDeferred.resolve(
      jsonResponse({ error: { message: 'Failed to get tool detail' } }, 500, 'Internal Error')
    );
    await Promise.resolve();
    missingDeferred.resolve(
      jsonResponse(
        {
          error: {
            code: 'plugin.runtime.plugin_not_found',
            message: 'Failed to get tool detail'
          }
        },
        404,
        'Not Found'
      )
    );
    healthyDeferred.resolve(
      jsonResponse(
        {
          data: {
            pluginId: 'healthy',
            source: 'system',
            isToolset: false,
            version: '1.0.0',
            name: { en: 'Healthy' },
            description: { en: 'Healthy tool' }
          }
        },
        200
      )
    );

    const [missingResult, brokenResult, healthyResult] = await pending;

    expect(missingResult.status).toBe('rejected');
    expect(brokenResult.status).toBe('rejected');
    expect(healthyResult.status).toBe('fulfilled');

    if (missingResult.status === 'rejected') {
      expect(missingResult.reason).toMatchObject({
        status: 404,
        code: 'plugin.runtime.plugin_not_found'
      });
      expect(isPluginNotFoundError(missingResult.reason)).toBe(true);
    }

    if (brokenResult.status === 'rejected') {
      expect(brokenResult.reason).toMatchObject({ status: 500 });
      expect(isPluginNotFoundError(brokenResult.reason)).toBe(false);
    }
  });

  it('does not misclassify 500, 401, network errors or plain message-only errors as not found', async () => {
    const networkFailure = new TypeError('fetch failed');
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Failed to get tool detail' } }, 500))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Unauthorized' } }, 401))
      .mockRejectedValueOnce(networkFailure);

    const serverErr = await pluginClient
      .getTool({ pluginId: 'err-500', source: 'commercial' })
      .catch((error: unknown) => error);
    const authErr = await pluginClient
      .getTool({ pluginId: 'err-401', source: 'commercial' })
      .catch((error: unknown) => error);
    const netErr = await pluginClient
      .getTool({ pluginId: 'err-net', source: 'commercial' })
      .catch((error: unknown) => error);

    expect(isPluginNotFoundError(serverErr)).toBe(false);
    expect(isPluginNotFoundError(authErr)).toBe(false);
    expect(netErr).toBe(networkFailure);
    expect(isPluginNotFoundError(netErr)).toBe(false);
    expect(isPluginNotFoundError(new Error('Failed to get tool detail'))).toBe(false);
    expect(
      isPluginNotFoundError(
        Object.assign(new Error('Upstream 500'), {
          status: 500,
          cause: { status: 404 }
        })
      )
    ).toBe(false);
  });

  it('remains forward-compatible with native SDK errors carrying status and code', () => {
    const nativeNotFound = Object.assign(new Error('Plugin not found'), {
      status: 404,
      code: 'plugin.runtime.plugin_not_found'
    });
    const nativeServerErr = Object.assign(new Error('Upstream failed'), {
      status: 502,
      code: 'plugin.runtime.bad_gateway'
    });

    expect(attachPluginErrorMeta(nativeNotFound, { status: 404 })).toBe(nativeNotFound);
    expect(isPluginNotFoundError(nativeNotFound)).toBe(true);
    expect(isPluginNotFoundError(nativeServerErr)).toBe(false);
    expect(
      extractPluginErrorCode({ error: { cause: { code: 'plugin.runtime.plugin_not_found' } } })
    ).toBe('plugin.runtime.plugin_not_found');
    expect(
      extractPluginErrorReason({
        error: { cause: { reason: { en: 'Plugin not found', 'zh-CN': '插件不存在' } } }
      })
    ).toEqual({ en: 'Plugin not found', 'zh-CN': '插件不存在' });
  });

  it('maps real fetch 404 through SystemToolRepo and processError to HTTP 404 pluginUnExist without error logs', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(
        {
          error: {
            code: 'plugin.runtime.plugin_not_found',
            message: 'Failed to get tool detail',
            cause: { reason: { en: 'Plugin not found', 'zh-CN': '插件不存在' } }
          }
        },
        404,
        'Not Found'
      )
    );

    const repoError = await SystemToolRepo.getInstance()
      .getSystemToolDetail({
        pluginId: 'commercial-missing-plugin',
        lang: 'en'
      })
      .catch((error: unknown) => error);

    expect(repoError).toBe(PluginErrEnum.unExist);

    const processed = processError({
      error: repoError,
      url: '/api/core/app/tool/getPreviewNode?appId=commercial-missing-plugin&versionId=&lang=en'
    });

    expect(processed).toMatchObject({
      code: 508000,
      statusText: PluginErrEnum.unExist,
      httpStatus: 404
    });
    expect(loggerMocks.error).not.toHaveBeenCalled();
    expect(loggerMocks.info).toHaveBeenCalledWith(
      'API response error',
      expect.objectContaining({
        code: 508000,
        statusText: PluginErrEnum.unExist
      })
    );
  });
});
