import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';
import {
  FASTGPT_ERROR_RETRYABLE_HEADER,
  FASTGPT_PRO_TOKEN_HEADER
} from '@fastgpt/global/common/system/constants';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { isNonRetryableModelError } from '@fastgpt/global/common/error/model';
import { createProxyAxios } from '@fastgpt/service/common/api/axios';
import {
  classifyModelUpstreamError,
  isFixedUpstreamModelError,
  ModelRequestError
} from '@fastgpt/service/core/ai/error';
import { AxiosHeaders } from 'axios';

const { mockCreateProxyAxios, mockRequest, mockRequestInterceptor } = vi.hoisted(() => ({
  mockCreateProxyAxios: vi.fn(),
  mockRequest: vi.fn(),
  mockRequestInterceptor: vi.fn()
}));
const configuredProToken = 'configured_pro_token_32_chars_min';

vi.unmock('@fastgpt/service/common/http/entry');
vi.unmock('@fastgpt/service/common/response');
vi.unmock('@fastgpt/service/common/logger');

vi.mock('@fastgpt/service/common/api/axios', () => ({
  createProxyAxios: mockCreateProxyAxios.mockImplementation(() => ({
    interceptors: {
      request: { use: mockRequestInterceptor },
      response: { use: vi.fn() }
    },
    request: mockRequest
  }))
}));

const importPlusRequest = async () => {
  vi.resetModules();
  mockRequest.mockResolvedValue({
    data: {
      data: { ok: true }
    }
  });
  return import('@fastgpt/service/thirdProvider/fastgptPro/plusRequest');
};

describe('plusRequest', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    mockCreateProxyAxios.mockClear();
    mockRequest.mockReset();
    mockRequestInterceptor.mockClear();
  });

  it('创建请求实例时默认携带 PRO_TOKEN header', async () => {
    vi.stubEnv('PRO_URL', 'https://pro.example.com');
    vi.stubEnv('PRO_TOKEN', configuredProToken);

    await importPlusRequest();

    expect(createProxyAxios).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: expect.objectContaining({
          'content-type': 'application/json',
          'Cache-Control': 'no-cache',
          [FASTGPT_PRO_TOKEN_HEADER]: configuredProToken
        })
      }),
      false
    );
  });

  it('封装请求会校验内部 Pro 请求配置', async () => {
    vi.stubEnv('PRO_URL', 'https://pro.example.com');
    vi.stubEnv('PRO_TOKEN', configuredProToken);

    const { POST } = await importPlusRequest();

    await POST({
      url: '/support/test',
      data: { value: 1 },
      config: {
        headers: {
          'x-custom-header': 'custom',
          [FASTGPT_PRO_TOKEN_HEADER]: 'caller_token'
        }
      }
    });

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        baseURL: 'https://pro.example.com/api',
        url: '/support/test',
        headers: expect.objectContaining({
          'x-custom-header': 'custom'
        })
      })
    );
  });

  it('原始 plusRequest 会校验内部 Pro 请求配置', async () => {
    vi.stubEnv('PRO_URL', 'https://pro.example.com');
    vi.stubEnv('PRO_TOKEN', configuredProToken);

    const { plusRequest } = await importPlusRequest();

    await plusRequest({
      url: '/support/raw',
      headers: {
        'x-custom-header': 'custom',
        [FASTGPT_PRO_TOKEN_HEADER]: 'caller_token'
      }
    });

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        baseURL: 'https://pro.example.com/api',
        url: '/support/raw',
        headers: expect.objectContaining({
          'x-custom-header': 'custom'
        })
      })
    );
  });

  it('Pro 返回 UserError 时转换为 FastGPT UserError', async () => {
    vi.stubEnv('PRO_URL', 'https://pro.example.com');
    vi.stubEnv('PRO_TOKEN', configuredProToken);
    mockRequest.mockResolvedValueOnce({
      data: {
        code: 500,
        message: 'API key has expired',
        errorType: 'UserError'
      }
    });

    const { POST } = await importPlusRequest();
    await expect(POST({ url: '/support/test-user-error', data: {} })).rejects.toMatchObject({
      name: 'UserError',
      message: 'API key has expired'
    });
  });

  it('只为有请求上下文且未显式指定语言的内部请求补齐语言头', async () => {
    vi.stubEnv('PRO_URL', 'https://pro.example.com');
    vi.stubEnv('PRO_TOKEN', configuredProToken);
    await importPlusRequest();
    const interceptor = mockRequestInterceptor.mock.calls.at(-1)![0];
    const { createApiI18n } = await import('@fastgpt/service/common/i18n/request');
    const { generatedLoaders } = await import('@fastgpt/web/i18n/resourceLoaders.generated');
    const withI18n = createApiI18n(generatedLoaders);
    const config = { headers: new AxiosHeaders({ 'content-length': '123' }) };
    interceptor(config);
    expect(config.headers.has('content-length')).toBe(false);
    expect(config.headers.has('x-fastgpt-language')).toBe(false);
    await withI18n(
      { req: { headers: { 'x-fastgpt-language': 'zh-CN' } } as any, res: {} as any },
      () => {
        interceptor(config);
        expect(config.headers.get('x-fastgpt-language')).toBe('zh-CN');
        const explicit = { headers: new AxiosHeaders({ 'x-fastgpt-language': 'en' }) };
        interceptor(explicit);
        expect(explicit.headers.get('x-fastgpt-language')).toBe('en');
        const share = { headers: new AxiosHeaders({ 'x-fastgpt-share-language': 'zh-Hant' }) };
        interceptor(share);
        expect(share.headers.has('x-fastgpt-language')).toBe(false);
      }
    );
  });

  it.each(['success-response', 'http-error'])(
    'Pro 已翻译的 UserError 仍保留业务码和展示文案：%s',
    async (transport) => {
      vi.stubEnv('PRO_URL', 'https://pro.example.com');
      vi.stubEnv('PRO_TOKEN', configuredProToken);
      const { POST } = await importPlusRequest();
      const data = {
        code: 401,
        statusText: 'unAuthorization',
        message: '凭证错误',
        data: null,
        errorType: 'UserError'
      };
      if (transport === 'http-error') mockRequest.mockRejectedValueOnce({ response: { data } });
      else mockRequest.mockResolvedValueOnce({ data });
      await expect(POST({ url: '/support/user-error', data: {} })).rejects.toMatchObject({
        name: 'UserError',
        message: 'unAuthorization',
        displayMessage: '凭证错误',
        code: 401,
        statusText: 'unAuthorization'
      });
    }
  );

  it('通过已鉴权 Pro RPC 入口与 plusRequest 往返保留永久 403 拉图失败的不可重试判定，并兼容瞬时 500 与缺省头', async () => {
    vi.stubEnv('PRO_URL', 'https://pro.example.com');
    vi.stubEnv('PRO_TOKEN', configuredProToken);
    const { POST } = await importPlusRequest();
    const { createApiEntry } = await import('@fastgpt/service/common/http/entry');
    const { createApiI18n } = await import('@fastgpt/service/common/i18n/request');
    const { generatedLoaders } = await import('@fastgpt/web/i18n/resourceLoaders.generated');
    const requestI18n = createApiI18n(generatedLoaders);

    const serializeWithProEntry = async (error: unknown, includeProToken = true) => {
      const { req, res } = createNextHttpContext({
        method: 'POST',
        url: '/api/core/dataset/training/enhance',
        headers: includeProToken ? { [FASTGPT_PRO_TOKEN_HEADER]: configuredProToken } : {}
      });
      await createApiEntry({ requestI18n })(async () => {
        throw error;
      })(req, res);
      const rawHeaders = res.getHeaders();
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(rawHeaders)) {
        if (typeof value === 'string') {
          headers[key.toLowerCase()] = value;
        }
      }
      const data = vi.mocked(res.json).mock.calls[0]?.[0];
      return { status: res.statusCode, headers, data };
    };

    // 1. 火山方舟 400 内嵌图片站点 403 -> ModelRequestError(retryable: false) -> 经过已鉴权 Pro RPC 仍判定不可重试
    const upstream403 = Object.assign(
      new Error(
        '400 Error while downloading: https://example.com/a.png, status code: 403 Request id: req-1'
      ),
      {
        status: 400,
        code: 'InvalidParameter',
        type: 'BadRequest',
        param: 'image_url'
      }
    );
    const classified403 = classifyModelUpstreamError(upstream403);
    expect(isFixedUpstreamModelError(classified403)).toBe(true);
    if (!isFixedUpstreamModelError(classified403)) return;

    const model403Error = new ModelRequestError(classified403.errorCode, {
      ...classified403,
      cause: upstream403
    });
    const public403Response = await serializeWithProEntry(model403Error, false);
    expect(public403Response.headers[FASTGPT_ERROR_RETRYABLE_HEADER]).toBeUndefined();

    const pro403Response = await serializeWithProEntry(model403Error, true);
    expect(pro403Response.status).toBe(502);
    expect(pro403Response.headers[FASTGPT_ERROR_RETRYABLE_HEADER]).toBe('false');

    mockRequest.mockRejectedValueOnce({
      response: {
        status: pro403Response.status,
        data: pro403Response.data,
        headers: new AxiosHeaders(pro403Response.headers)
      }
    });
    const rpc403Error = await POST({ url: '/core/dataset/training/enhance', data: {} }).catch(
      (err) => err
    );
    expect(rpc403Error).toMatchObject({
      statusText: ModelErrEnum.imageDownloadFailed,
      retryable: false
    });
    expect(isNonRetryableModelError(rpc403Error)).toBe(true);

    // 2. 火山方舟 400 内嵌图片站点 500 -> 瞬时故障未包成固定错误 -> 经过 RPC 后仍保持可重试
    const upstream500 = Object.assign(
      new Error(
        '400 Error while downloading: https://example.com/a.png, status code: 500 Request id: req-2'
      ),
      {
        status: 400,
        code: 'InvalidParameter',
        type: 'BadRequest',
        param: 'image_url'
      }
    );
    expect(isFixedUpstreamModelError(classifyModelUpstreamError(upstream500))).toBe(false);
    const pro500Response = await serializeWithProEntry(upstream500, true);
    expect(pro500Response.headers[FASTGPT_ERROR_RETRYABLE_HEADER]).toBeUndefined();

    mockRequest.mockRejectedValueOnce({ response: pro500Response });
    const rpc500Error = await POST({ url: '/core/dataset/training/enhance', data: {} }).catch(
      (err) => err
    );
    expect(rpc500Error).not.toHaveProperty('retryable');
    expect(isNonRetryableModelError(rpc500Error)).toBe(false);

    // 3. 显式 retryable: true 的 ModelRequestError 与旧版缺失头的 Pro 响应均保持默认可重试
    const proRetryableResponse = await serializeWithProEntry(
      new ModelRequestError(ModelErrEnum.imageDownloadFailed, {
        category: 'imageDownloadFailed',
        retryable: true,
        errorCode: ModelErrEnum.imageDownloadFailed,
        upstreamStatus: 400
      }),
      true
    );
    expect(proRetryableResponse.headers[FASTGPT_ERROR_RETRYABLE_HEADER]).toBe('true');
    mockRequest.mockRejectedValueOnce({ response: proRetryableResponse });
    const rpcRetryableError = await POST({ url: '/core/dataset/training/enhance', data: {} }).catch(
      (err) => err
    );
    expect(rpcRetryableError).toMatchObject({
      statusText: ModelErrEnum.imageDownloadFailed,
      retryable: true
    });
    expect(isNonRetryableModelError(rpcRetryableError)).toBe(false);

    mockRequest.mockRejectedValueOnce({
      response: { status: 502, data: pro403Response.data, headers: {} }
    });
    const legacyNoHeaderError = await POST({
      url: '/core/dataset/training/enhance',
      data: {}
    }).catch((err) => err);
    expect(legacyNoHeaderError).not.toHaveProperty('retryable');
    expect(isNonRetryableModelError(legacyNoHeaderError)).toBe(false);
  });
});
