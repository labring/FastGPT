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
  isPluginNotFoundError,
  localizePluginErrorPayload
} from '@fastgpt/service/thirdProvider/fastgptPlugin/error';
import { SystemToolRepo } from '@fastgpt/service/core/app/tool/systemTool/systemTool.repo';
import { processError } from '@fastgpt/service/common/response';

const createChunkedLargeJsonResponse = (params: {
  status: number;
  message: string;
  chunkCount: number;
  includeContentLength?: boolean;
}) => {
  const prefix = new TextEncoder().encode(
    JSON.stringify({ error: { message: params.message, padding: '' } }).slice(0, -3)
  );
  const chunk = new Uint8Array(16 * 1024).fill(97);
  const suffix = new TextEncoder().encode('"}}');
  let pulledChunks = 0;

  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulledChunks === 0) {
          controller.enqueue(prefix);
          pulledChunks++;
          return;
        }
        if (pulledChunks <= params.chunkCount) {
          controller.enqueue(chunk);
          pulledChunks++;
          return;
        }
        controller.enqueue(suffix);
        pulledChunks++;
        controller.close();
      }
    },
    { highWaterMark: 0 }
  );

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (params.includeContentLength) {
    headers['Content-Length'] = String(
      prefix.byteLength + chunk.byteLength * params.chunkCount + suffix.byteLength
    );
  }

  const response = new Response(stream, {
    status: params.status,
    headers
  });

  return {
    response,
    getPulledChunks: () => pulledChunks,
    totalChunks: params.chunkCount + 2
  };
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
        Response.json(
          {
            error: {
              code: 'plugin.runtime.plugin_not_found',
              message: 'Failed to get tool detail',
              reason: { en: 'Plugin not found', 'zh-CN': '插件不存在' }
            }
          },
          { status: 404, statusText: 'Not Found' }
        )
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            error: {
              message: 'Failed to get tool detail',
              cause: {
                reason: { en: 'Plugin not found', 'zh-CN': '插件不存在' }
              }
            }
          },
          { status: 404, statusText: 'Not Found' }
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
        Response.json(
          {
            error: {
              message: 'Failed to get tool detail',
              cause: { reason: 'Plugin not found' }
            }
          },
          { status: 404 }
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

  it('preserves original error message when nested reason contains non-string locale values and falls back on empty locale strings', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        Response.json(
          {
            error: {
              message: 'Service failure',
              cause: {
                reason: {
                  en: 'English failure',
                  'zh-CN': { unexpected: 1 }
                }
              }
            }
          },
          { status: 500, statusText: 'Internal Server Error' }
        )
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            error: {
              message: 'Service failure',
              cause: {
                reason: {
                  en: 'English failure',
                  'zh-CN': ''
                }
              }
            }
          },
          { status: 500, statusText: 'Internal Server Error' }
        )
      );

    // 1. 非字符串译文不得覆盖原始 500 错误消息。
    const malformedTranslationError = await withPluginClientLocale('zh-CN', () =>
      pluginClient.getTool({ pluginId: 'bad-i18n', source: 'commercial' })
    ).catch((error: unknown) => error);

    expect(malformedTranslationError).toBeInstanceOf(Error);
    expect(malformedTranslationError).toMatchObject({
      message: 'Service failure',
      status: 500
    });
    expect(isPluginNotFoundError(malformedTranslationError)).toBe(false);

    // 2. 目标语言译文为空字符串时回退到有效英文，不覆盖为空消息。
    const emptyLocaleError = await withPluginClientLocale('zh-CN', () =>
      pluginClient.getTool({ pluginId: 'empty-i18n', source: 'commercial' })
    ).catch((error: unknown) => error);

    expect(emptyLocaleError).toBeInstanceOf(Error);
    expect(emptyLocaleError).toMatchObject({
      message: 'English failure',
      status: 500
    });
  });

  it('bounds error body buffering for large chunked and Content-Length responses while preserving HTTP status', async () => {
    const chunked500 = createChunkedLargeJsonResponse({
      status: 500,
      message: 'Service failure',
      chunkCount: 256
    });
    const chunked404 = createChunkedLargeJsonResponse({
      status: 404,
      message: 'Plugin not found',
      chunkCount: 256
    });
    const contentLength404 = createChunkedLargeJsonResponse({
      status: 404,
      message: 'Plugin not found',
      chunkCount: 256,
      includeContentLength: true
    });

    let pulled500BeforeSdk = -1;
    const orig500Text = chunked500.response.text.bind(chunked500.response);
    vi.spyOn(chunked500.response, 'text').mockImplementation(() => {
      pulled500BeforeSdk = chunked500.getPulledChunks();
      return orig500Text();
    });

    let pulledContentLength404BeforeSdk = -1;
    const origCl404Text = contentLength404.response.text.bind(contentLength404.response);
    vi.spyOn(contentLength404.response, 'text').mockImplementation(() => {
      pulledContentLength404BeforeSdk = contentLength404.getPulledChunks();
      return origCl404Text();
    });

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(chunked500.response)
      .mockResolvedValueOnce(chunked404.response)
      .mockResolvedValueOnce(contentLength404.response);

    // 1. 无 Content-Length 的 4 MiB 500 JSON 流：超限即停止拉取并释放克隆分支，原流仍可由 SDK 完整读取。
    const large500Error = await pluginClient
      .getTool({ pluginId: 'large-500', source: 'commercial' })
      .catch((error: unknown) => error);

    expect(pulled500BeforeSdk).toBeGreaterThan(0);
    expect(pulled500BeforeSdk).toBeLessThan(16);
    expect(chunked500.getPulledChunks()).toBe(chunked500.totalChunks);
    expect(large500Error).toMatchObject({
      status: 500,
      message: 'Service failure'
    });
    expect(isPluginNotFoundError(large500Error)).toBe(false);

    // 2. 无 Content-Length 的 4 MiB 404 JSON 流：跳过解析后仍保留 HTTP 404 分类。
    const large404Error = await pluginClient
      .getTool({ pluginId: 'large-404', source: 'commercial' })
      .catch((error: unknown) => error);

    expect(large404Error).toMatchObject({
      status: 404,
      message: 'Plugin not found'
    });
    expect(isPluginNotFoundError(large404Error)).toBe(true);

    // 3. 带超大 Content-Length 的 404 JSON 流：交给 SDK 前完全不拉取数据，同时保留 HTTP 404。
    const cl404Error = await pluginClient
      .getTool({ pluginId: 'large-cl-404', source: 'commercial' })
      .catch((error: unknown) => error);

    expect(pulledContentLength404BeforeSdk).toBe(0);
    expect(cl404Error).toMatchObject({
      status: 404,
      message: 'Plugin not found'
    });
    expect(isPluginNotFoundError(cl404Error)).toBe(true);
  });

  it('isolates per-call error metadata across concurrent interleaved requests', async () => {
    const missingDeferred = Promise.withResolvers<Response>();
    const brokenDeferred = Promise.withResolvers<Response>();
    const healthyDeferred = Promise.withResolvers<Response>();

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
      Response.json(
        { error: { message: 'Failed to get tool detail' } },
        { status: 500, statusText: 'Internal Error' }
      )
    );
    await Promise.resolve();
    missingDeferred.resolve(
      Response.json(
        {
          error: {
            code: 'plugin.runtime.plugin_not_found',
            message: 'Failed to get tool detail'
          }
        },
        { status: 404, statusText: 'Not Found' }
      )
    );
    healthyDeferred.resolve(
      Response.json(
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
        { status: 200 }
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
      .mockResolvedValueOnce(
        Response.json({ error: { message: 'Failed to get tool detail' } }, { status: 500 })
      )
      .mockResolvedValueOnce(Response.json({ error: { message: 'Unauthorized' } }, { status: 401 }))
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

  it('recognizes plugin_not_found error code independently without HTTP status and stays forward-compatible with native SDK errors', () => {
    const codeOnlyNotFound = Object.assign(new Error('Plugin not found'), {
      code: 'plugin.runtime.plugin_not_found'
    });
    const codeOnlyOther = Object.assign(new Error('Bad gateway'), {
      code: 'plugin.runtime.bad_gateway'
    });
    const causeCodeOnlyNotFound = Object.assign(new Error('Wrapped plugin error'), {
      cause: { code: 'plugin.runtime.plugin_not_found' }
    });
    const nativeNotFound = Object.assign(new Error('Plugin not found'), {
      status: 404,
      code: 'plugin.runtime.plugin_not_found'
    });
    const nativeServerErr = Object.assign(new Error('Upstream failed'), {
      status: 502,
      code: 'plugin.runtime.bad_gateway'
    });

    expect(isPluginNotFoundError(codeOnlyNotFound)).toBe(true);
    expect(isPluginNotFoundError(codeOnlyOther)).toBe(false);
    expect(isPluginNotFoundError(causeCodeOnlyNotFound)).toBe(true);
    expect(attachPluginErrorMeta(nativeNotFound, { status: 404 })).toBe(nativeNotFound);
    expect(isPluginNotFoundError(nativeNotFound)).toBe(true);
    expect(isPluginNotFoundError(nativeServerErr)).toBe(false);
    expect(
      extractPluginErrorCode({ error: { cause: { code: 'plugin.runtime.plugin_not_found' } } })
    ).toBe('plugin.runtime.plugin_not_found');
    expect(
      localizePluginErrorPayload(
        {
          error: {
            message: 'Failed to get tool detail',
            cause: { reason: { en: 'Plugin not found', 'zh-CN': '插件不存在' } }
          }
        },
        'zh-CN'
      )
    ).toMatchObject({
      error: { message: '插件不存在' }
    });
    expect(
      localizePluginErrorPayload(
        {
          error: {
            message: 'Service failure',
            cause: { reason: { en: 'English failure', 'zh-CN': { unexpected: 1 } } }
          }
        },
        'zh-CN'
      )
    ).toBeUndefined();
  });

  it('maps real fetch 404 through SystemToolRepo and processError to HTTP 404 pluginUnExist without error logs', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json(
        {
          error: {
            code: 'plugin.runtime.plugin_not_found',
            message: 'Failed to get tool detail',
            cause: { reason: { en: 'Plugin not found', 'zh-CN': '插件不存在' } }
          }
        },
        { status: 404, statusText: 'Not Found' }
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
