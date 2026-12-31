import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutLinkSchemaType } from '@fastgpt/global/support/outLink/type';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { OutLinkErrEnum } from '@fastgpt/global/common/error/code/outLink';
import { ServerConfigError, UserError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { InitOutLinkChatQuerySchema } from '@fastgpt/global/openapi/core/chat/outLink/api';
import { createNextHttpContext } from '@test/utils/httpFixture';

vi.unmock('@fastgpt/service/common/response');

const axiosMock = vi.hoisted(() => vi.fn());
const loggerMocks = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn()
}));

vi.mock('@fastgpt/service/common/api/axios', () => ({
  axios: axiosMock
}));

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: () => loggerMocks,
    withContext: (_context: unknown, fn: () => unknown) => fn()
  };
});

vi.mock('@fastgpt/service/common/rateLimit/interface/outLink', () => ({
  assertOutLinkRateLimit: vi.fn().mockResolvedValue(undefined)
}));

import { assertOutLinkRateLimit } from '@fastgpt/service/common/rateLimit/interface/outLink';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { createApiEntry } from '@fastgpt/service/common/http/entry';
import type { ApiI18n } from '@fastgpt/service/common/i18n/request';
import { jsonRes } from '@fastgpt/service/common/response';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { authOutLinkInit, authOutLinkLimit } from '@fastgpt/service/support/outLink/runtime/auth';

const requestI18n: ApiI18n = async (_ctx, next) => next();

const createUpstreamAxiosError = ({
  status,
  code,
  responseStatus,
  cause
}: {
  status?: number;
  code?: string;
  responseStatus?: number;
  cause?: Error;
}) => {
  const headers = new AxiosHeaders({
    authorization: 'Bearer secret-upstream-credential'
  });
  const config: InternalAxiosRequestConfig = {
    url: '/shareAuth/init',
    baseURL: 'https://auth.internal.example.com/private-path',
    method: 'post',
    headers,
    data: { token: 'secret-visitor-token' }
  };
  const response =
    responseStatus !== undefined
      ? {
          status: responseStatus,
          statusText: 'Upstream Error',
          headers: { 'x-upstream-secret': 'leaked-header-value' },
          config,
          data: { message: 'secret-upstream-body', token: 'secret-visitor-token' }
        }
      : undefined;

  const error = new AxiosError('Request failed', code, config, undefined, response);
  if (status !== undefined) {
    error.status = status;
  }
  if (cause !== undefined) {
    error.cause = cause;
  }
  return error;
};

const invokeThroughApiEntry = async (
  fn: (req: ReturnType<typeof createNextHttpContext>['req']) => Promise<unknown>,
  options: {
    url?: string;
    query?: ReturnType<typeof createNextHttpContext>['req']['query'];
    redactQueryParams?: string[];
  } = {}
) => {
  const { req, res } = createNextHttpContext({
    method: 'GET',
    url: options.url ?? '/api/core/chat/outLink/init',
    query: options.query
  });
  const jsonSpy = vi.spyOn(res, 'json');

  await createApiEntry({
    requestI18n,
    redactQueryParams: options.redactQueryParams
  })(async (incomingReq) => fn(incomingReq as ReturnType<typeof createNextHttpContext>['req']))(
    req,
    res
  );

  return {
    statusCode: res.statusCode,
    body: jsonSpy.mock.calls[0]?.[0]
  };
};

const invokeThroughJsonRes = (error: unknown) => {
  const { res } = createNextHttpContext({
    method: 'GET',
    url: '/api/core/chat/outLink/init'
  });
  const jsonSpy = vi.spyOn(res, 'json');

  jsonRes(res, { code: 500, error, url: '/api/core/chat/outLink/init' });

  return {
    statusCode: res.statusCode,
    body: jsonSpy.mock.calls[0]?.[0]
  };
};

const createOutLink = (
  usagePoints: number,
  maxUsagePoints?: number,
  QPM?: number
): OutLinkSchemaType =>
  ({
    _id: '68ad85a7463006c963799a01',
    shareId: 'share-test-id',
    teamId: '68ad85a7463006c963799a02',
    tmbId: '68ad85a7463006c963799a03',
    appId: '68ad85a7463006c963799a04',
    type: PublishChannelEnum.share,
    name: 'share-limit-test',
    usagePoints,
    lastTime: new Date(),
    limit:
      maxUsagePoints === undefined
        ? QPM === undefined
          ? {}
          : { QPM }
        : QPM === undefined
          ? { maxUsagePoints }
          : { QPM, maxUsagePoints }
  }) as OutLinkSchemaType;

describe('authOutLinkInit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('passes through outLinkUid without calling axios when tokenUrl is absent', async () => {
    await expect(authOutLinkInit({ outLinkUid: 'guest-1' })).resolves.toEqual({ uid: 'guest-1' });
    expect(axiosMock).not.toHaveBeenCalled();
  });

  it('returns the verified uid when the external auth hook succeeds', async () => {
    axiosMock.mockResolvedValueOnce({
      data: { success: true, data: { uid: 'verified-user-1' } }
    });

    await expect(
      authOutLinkInit({
        tokenUrl: 'https://auth.example.com',
        outLinkUid: 'visitor-token'
      })
    ).resolves.toEqual({ uid: 'verified-user-1' });

    expect(axiosMock).toHaveBeenCalledExactlyOnceWith({
      baseURL: 'https://auth.example.com',
      url: '/shareAuth/init',
      method: 'POST',
      data: {
        token: 'visitor-token'
      }
    });
  });

  it.each([
    {
      label: 'custom message',
      payload: { success: false, message: 'Token expired' },
      expectedMessage: 'Token expired'
    },
    {
      label: 'custom msg',
      payload: { success: false, msg: '登录已过期' },
      expectedMessage: '登录已过期'
    },
    {
      label: 'missing custom message',
      payload: { success: false },
      expectedMessage: i18nT('common:code_error.outlink_error.un_auth_user')
    }
  ])(
    'maps success !== true ($label) to HTTP 401 with OutLinkErrEnum.unAuthUser and info-level logging',
    async ({ payload, expectedMessage }) => {
      axiosMock.mockResolvedValueOnce({ data: payload });

      const result = await invokeThroughApiEntry(() =>
        authOutLinkInit({
          tokenUrl: 'https://auth.example.com',
          outLinkUid: 'visitor-token'
        })
      );

      expect(result.statusCode).toBe(401);
      expect(result.body).toMatchObject({
        code: 505003,
        statusText: OutLinkErrEnum.unAuthUser,
        message: expectedMessage,
        errorType: 'UserError'
      });
      expect(loggerMocks.error).not.toHaveBeenCalled();
      expect(loggerMocks.info).toHaveBeenCalledWith(
        'API response error',
        expect.objectContaining({
          code: 505003,
          statusText: OutLinkErrEnum.unAuthUser
        })
      );
    }
  );

  it.each(['', '../escape', 'a'.repeat(256)])(
    'rejects invalid uid %j returned by external auth hook',
    async (uid) => {
      axiosMock.mockResolvedValueOnce({
        data: { success: true, data: { uid } }
      });

      await expect(
        authOutLinkInit({
          tokenUrl: 'https://auth.example.com',
          outLinkUid: 'visitor-token'
        })
      ).rejects.toSatisfy(
        (error: unknown) => error instanceof UserError && error.message === 'Invalid UID'
      );
    }
  );

  it.each([
    { label: 'HTTP 401', status: 401, responseStatus: 401, code: 'ERR_BAD_REQUEST' },
    { label: 'HTTP 403', status: 403, responseStatus: 403, code: 'ERR_BAD_REQUEST' },
    {
      label: 'HTTP 400 (direct status)',
      status: 400,
      responseStatus: undefined,
      code: 'ERR_BAD_REQUEST'
    }
  ])(
    'normalizes upstream $label into OutLinkErrEnum.unAuthUser (HTTP 401, info log, no leaks)',
    async ({ status, responseStatus, code }) => {
      axiosMock.mockRejectedValueOnce(createUpstreamAxiosError({ status, responseStatus, code }));

      let caught: unknown;
      try {
        await authOutLinkInit({
          tokenUrl: 'https://auth.internal.example.com/private-path',
          outLinkUid: 'secret-visitor-token'
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBe(OutLinkErrEnum.unAuthUser);

      const response = invokeThroughJsonRes(caught);
      expect(response.statusCode).toBe(401);
      expect(response.body).toMatchObject({
        code: 505003,
        statusText: OutLinkErrEnum.unAuthUser
      });

      axiosMock.mockRejectedValueOnce(createUpstreamAxiosError({ status, responseStatus, code }));
      const apiResult = await invokeThroughApiEntry(() =>
        authOutLinkInit({
          tokenUrl: 'https://auth.internal.example.com/private-path',
          outLinkUid: 'secret-visitor-token'
        })
      );
      expect(apiResult.statusCode).toBe(401);
      expect(apiResult.body).toMatchObject({
        code: 505003,
        statusText: OutLinkErrEnum.unAuthUser
      });
      expect(loggerMocks.error).not.toHaveBeenCalled();
      expect(loggerMocks.warn).not.toHaveBeenCalled();
      expect(loggerMocks.info).toHaveBeenCalledWith(
        'API response error',
        expect.objectContaining({
          code: 505003,
          statusText: OutLinkErrEnum.unAuthUser
        })
      );
    }
  );

  it.each([
    {
      label: 'upstream HTTP 500',
      error: createUpstreamAxiosError({
        status: 500,
        responseStatus: 500,
        code: 'ERR_BAD_RESPONSE'
      }),
      expectedHttpStatus: 502,
      expectedLogError: {
        name: 'HttpRequestError',
        message: 'HTTP request failed',
        code: 'ERR_BAD_RESPONSE',
        status: 500
      }
    },
    {
      label: 'upstream HTTP 503',
      error: createUpstreamAxiosError({
        status: 503,
        responseStatus: 503,
        code: 'ERR_BAD_RESPONSE'
      }),
      expectedHttpStatus: 502,
      expectedLogError: {
        name: 'HttpRequestError',
        message: 'HTTP request failed',
        code: 'ERR_BAD_RESPONSE',
        status: 503
      }
    },
    {
      label: 'network failure ECONNREFUSED',
      error: createUpstreamAxiosError({ code: 'ECONNREFUSED' }),
      expectedHttpStatus: 502,
      expectedLogError: {
        name: 'HttpRequestError',
        message: 'HTTP request failed',
        code: 'ECONNREFUSED'
      }
    },
    {
      label: 'invalid response status with direct 401 fallback blocked',
      error: createUpstreamAxiosError({
        status: 401,
        responseStatus: 999,
        code: 'ERR_BAD_RESPONSE'
      }),
      expectedHttpStatus: 502,
      expectedLogError: {
        name: 'HttpRequestError',
        message: 'HTTP request failed',
        code: 'ERR_BAD_RESPONSE'
      }
    },
    {
      label: 'request timeout ECONNABORTED',
      error: createUpstreamAxiosError({ code: 'ECONNABORTED' }),
      expectedHttpStatus: 504,
      expectedLogError: {
        name: 'HttpRequestError',
        message: 'HTTP request failed',
        code: 'ECONNABORTED'
      }
    },
    {
      label: 'upstream HTTP 504',
      error: createUpstreamAxiosError({
        status: 504,
        responseStatus: 504,
        code: 'ERR_BAD_RESPONSE'
      }),
      expectedHttpStatus: 504,
      expectedLogError: {
        name: 'HttpRequestError',
        message: 'HTTP request failed',
        code: 'ERR_BAD_RESPONSE',
        status: 504
      }
    }
  ])(
    'normalizes $label to ApiHttpError($expectedHttpStatus) with redacted warn log and no error log',
    async ({ error, expectedHttpStatus, expectedLogError }) => {
      axiosMock.mockRejectedValueOnce(error);

      let caught: unknown;
      try {
        await authOutLinkInit({
          tokenUrl: 'https://auth.internal.example.com/private-path',
          outLinkUid: 'secret-visitor-token'
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toSatisfy(
        (err: unknown) => err instanceof ApiHttpError && err.statusCode === expectedHttpStatus
      );

      expect(loggerMocks.warn).toHaveBeenCalledExactlyOnceWith(
        'OutLink init auth hook request failed',
        { error: expectedLogError }
      );
      const serializedLogs = JSON.stringify(loggerMocks.warn.mock.calls);
      expect(serializedLogs).not.toContain('auth.internal.example.com');
      expect(serializedLogs).not.toContain('secret-visitor-token');
      expect(serializedLogs).not.toContain('secret-upstream-credential');
      expect(serializedLogs).not.toContain('secret-upstream-body');

      // 同时验证通过 API 入口与 jsonRes 响应管道都不会误报 500 或 error 级日志。
      axiosMock.mockRejectedValueOnce(error);
      const apiResult = await invokeThroughApiEntry(() =>
        authOutLinkInit({
          tokenUrl: 'https://auth.internal.example.com/private-path',
          outLinkUid: 'secret-visitor-token'
        })
      );
      expect(apiResult.statusCode).toBe(expectedHttpStatus);
      expect(apiResult.body).toMatchObject({ code: expectedHttpStatus });

      const jsonResResult = invokeThroughJsonRes(caught);
      expect(jsonResResult.statusCode).toBe(expectedHttpStatus);
      expect(jsonResResult.body).toMatchObject({ code: expectedHttpStatus });
      expect(loggerMocks.error).not.toHaveBeenCalled();
    }
  );

  it('redacts outLinkAuthData from 401 business error logs on real GET query while passing exact token to hook', async () => {
    const syntheticVisitorToken = 'synthetic-visitor-token-marker-9445';
    const rawOutLinkAuthData = JSON.stringify({
      shareId: 'share-init-1',
      outLinkUid: syntheticVisitorToken
    });
    const url = `/api/core/chat/outLink/init?chatId=chat-1&outLinkAuthData=${encodeURIComponent(rawOutLinkAuthData)}`;

    axiosMock.mockRejectedValueOnce(
      createUpstreamAxiosError({ status: 401, responseStatus: 401, code: 'ERR_BAD_REQUEST' })
    );

    const apiResult = await invokeThroughApiEntry(
      async (req) => {
        const { outLinkAuthData } = parseApiInput({
          req,
          querySchema: InitOutLinkChatQuerySchema
        }).query;
        return authOutLinkInit({
          tokenUrl: 'https://auth.internal.example.com/private-path',
          outLinkUid: outLinkAuthData.outLinkUid
        });
      },
      {
        url,
        query: {
          chatId: 'chat-1',
          outLinkAuthData: rawOutLinkAuthData
        }
      }
    );

    expect(apiResult.statusCode).toBe(401);
    expect(apiResult.body).toMatchObject({
      code: 505003,
      statusText: OutLinkErrEnum.unAuthUser
    });
    expect(axiosMock).toHaveBeenCalledExactlyOnceWith({
      baseURL: 'https://auth.internal.example.com/private-path',
      url: '/shareAuth/init',
      method: 'POST',
      data: {
        token: syntheticVisitorToken
      }
    });
    expect(loggerMocks.error).not.toHaveBeenCalled();
    expect(loggerMocks.warn).not.toHaveBeenCalled();
    expect(loggerMocks.info).toHaveBeenCalledWith(
      'API response error',
      expect.objectContaining({
        url: '/api/core/chat/outLink/init?chatId=chat-1&outLinkAuthData=REDACTED',
        code: 505003,
        statusText: OutLinkErrEnum.unAuthUser
      })
    );
    const allLogs = JSON.stringify([
      loggerMocks.info.mock.calls,
      loggerMocks.warn.mock.calls,
      loggerMocks.error.mock.calls,
      loggerMocks.debug.mock.calls
    ]);
    expect(allLogs).not.toContain(syntheticVisitorToken);
    expect(allLogs).not.toContain('share-init-1');
  });

  it('distinguishes local system resource exhaustion (EMFILE/cause -> 500/error, redacted) from upstream ECONNREFUSED (502/warn)', async () => {
    const syntheticVisitorToken = 'synthetic-emfile-visitor-token-9445';
    const rawOutLinkAuthData = JSON.stringify({
      shareId: 'share-emfile-1',
      outLinkUid: syntheticVisitorToken
    });
    const url = `/api/core/chat/outLink/init?outLinkAuthData=${encodeURIComponent(rawOutLinkAuthData)}`;

    const runWithUpstreamError = async (upstreamError: unknown) => {
      vi.clearAllMocks();
      axiosMock.mockRejectedValueOnce(upstreamError);
      return invokeThroughApiEntry(
        () =>
          authOutLinkInit({
            tokenUrl: 'https://auth.internal.example.com/private-path',
            outLinkUid: syntheticVisitorToken
          }),
        { url }
      );
    };

    // 1. 对照组：上游连接拒绝 ECONNREFUSED 仍归一化为 502 / warn。
    const refusedResult = await runWithUpstreamError(
      createUpstreamAxiosError({ code: 'ECONNREFUSED' })
    );
    expect(refusedResult.statusCode).toBe(502);
    expect(refusedResult.body).toMatchObject({ code: 502 });
    expect(loggerMocks.warn).toHaveBeenCalledTimes(1);
    expect(loggerMocks.error).not.toHaveBeenCalled();

    // 2. 本机文件描述符耗尽（直接 code、ERR_NETWORK 包裹 cause、AggregateError.errors）均保留脱敏的 500 / error 告警路径。
    const systemResourceCases = [
      {
        label: 'direct EMFILE on AxiosError',
        expectedCode: 'EMFILE',
        error: createUpstreamAxiosError({ code: 'EMFILE' })
      },
      {
        label: 'EMFILE in AxiosError cause under ERR_NETWORK',
        expectedCode: 'EMFILE',
        error: createUpstreamAxiosError({
          code: 'ERR_NETWORK',
          cause: Object.assign(new Error('socket EMFILE https://auth.internal.example.com'), {
            code: 'EMFILE'
          })
        })
      },
      {
        label: 'ENOSPC inside AggregateError cause',
        expectedCode: 'ENOSPC',
        error: createUpstreamAxiosError({
          code: 'ERR_NETWORK',
          cause: new AggregateError([
            Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }),
            Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
          ])
        })
      }
    ];

    for (const { expectedCode, error } of systemResourceCases) {
      const result = await runWithUpstreamError(error);
      expect(result.statusCode).toBe(500);
      expect(result.body).toMatchObject({
        code: 500,
        statusText: 'error',
        message: i18nT('common:api_error.request_failed')
      });
      expect(loggerMocks.warn).not.toHaveBeenCalled();
      expect(loggerMocks.error).toHaveBeenCalledExactlyOnceWith(
        'System unexpected error',
        expect.objectContaining({
          url: '/api/core/chat/outLink/init?outLinkAuthData=REDACTED',
          error: expect.objectContaining({
            code: expectedCode
          })
        })
      );

      const serialized = JSON.stringify([
        result.body,
        loggerMocks.info.mock.calls,
        loggerMocks.warn.mock.calls,
        loggerMocks.error.mock.calls
      ]);
      expect(serialized).not.toContain('auth.internal.example.com');
      expect(serialized).not.toContain('secret-visitor-token');
      expect(serialized).not.toContain('secret-upstream-credential');
      expect(serialized).not.toContain('secret-upstream-body');
      expect(serialized).not.toContain(syntheticVisitorToken);
    }
  });

  it('preserves ServerConfigError without downgrading instance proxy misconfiguration', async () => {
    const proxyError = new ServerConfigError('Invalid outbound proxy URL configuration');
    axiosMock.mockRejectedValueOnce(proxyError);

    const result = await invokeThroughApiEntry(() =>
      authOutLinkInit({
        tokenUrl: 'https://auth.example.com',
        outLinkUid: 'visitor-token'
      })
    );

    expect(result.statusCode).toBe(500);
    expect(loggerMocks.warn).not.toHaveBeenCalled();
    expect(loggerMocks.error).toHaveBeenCalledWith(
      'System unexpected error',
      expect.objectContaining({
        message: 'Invalid outbound proxy URL configuration',
        error: proxyError
      })
    );
  });
});

describe('authOutLinkLimit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { maxUsagePoints: undefined, usagePoints: 100, overLimit: false },
    { maxUsagePoints: -1, usagePoints: 100, overLimit: false },
    { maxUsagePoints: 0, usagePoints: 0, overLimit: true },
    { maxUsagePoints: 0, usagePoints: 0.001, overLimit: true },
    { maxUsagePoints: 1, usagePoints: 0.5, overLimit: false },
    { maxUsagePoints: 1, usagePoints: 1, overLimit: true },
    { maxUsagePoints: 1, usagePoints: 1.001, overLimit: true }
  ])('enforces quota boundaries: %j', async ({ maxUsagePoints, usagePoints, overLimit }) => {
    const outLink = createOutLink(usagePoints, maxUsagePoints);

    if (overLimit) {
      await expect(
        authOutLinkLimit({ outLink, outLinkUid: 'guest-1', question: 'hi' })
      ).rejects.toThrow('链接超出使用限制');
    } else {
      await expect(
        authOutLinkLimit({ outLink, outLinkUid: 'guest-1', question: 'hi' })
      ).resolves.toEqual({ uid: 'guest-1' });
    }
  });

  it('limits legacy zero QPM to 100 requests per minute', async () => {
    const outLink = createOutLink(0, -1, 0);
    await authOutLinkLimit({ outLink, outLinkUid: 'guest-1', question: 'hi' });
    expect(assertOutLinkRateLimit).toHaveBeenCalledExactlyOnceWith({
      outLinkId: outLink._id,
      uid: 'guest-1',
      limit: 100
    });
  });

  it('skips QPM rate limit when limit.QPM is absent and enforces it when explicitly positive', async () => {
    await expect(
      authOutLinkLimit({
        outLink: createOutLink(0, -1, undefined),
        outLinkUid: 'guest-1',
        question: 'hi'
      })
    ).resolves.toEqual({ uid: 'guest-1' });
    expect(assertOutLinkRateLimit).not.toHaveBeenCalled();

    await expect(
      authOutLinkLimit({
        outLink: createOutLink(0, -1, 60),
        outLinkUid: 'guest-1',
        question: 'hi'
      })
    ).resolves.toEqual({ uid: 'guest-1' });
    expect(assertOutLinkRateLimit).toHaveBeenCalledExactlyOnceWith({
      outLinkId: '68ad85a7463006c963799a01',
      uid: 'guest-1',
      limit: 60
    });
  });

  it('invokes resolveQuestion only after expiredTime/quota/QPM pass and hookUrl is configured', async () => {
    const resolveQuestion = vi.fn(async () => 'redacted-question');

    // 1. 无 hookUrl：不调用 resolveQuestion
    await expect(
      authOutLinkLimit({
        outLink: createOutLink(0, 10, 60),
        outLinkUid: 'guest-1',
        question: '',
        resolveQuestion
      })
    ).resolves.toEqual({ uid: 'guest-1' });
    expect(resolveQuestion).not.toHaveBeenCalled();

    // 2. 已过期 / 超配额 / QPM 拦截：均在调用 resolveQuestion 之前拒绝
    const withHook = (overrides: Partial<NonNullable<OutLinkSchemaType['limit']>> = {}) =>
      ({
        ...createOutLink(0, 10, 60),
        limit: {
          maxUsagePoints: 10,
          QPM: 60,
          hookUrl: 'https://hook.example.com',
          ...overrides
        }
      }) as OutLinkSchemaType;

    await expect(
      authOutLinkLimit({
        outLink: withHook({ expiredTime: new Date('2000-01-01T00:00:00.000Z') }),
        outLinkUid: 'guest-1',
        question: '',
        resolveQuestion
      })
    ).rejects.toThrow('分享链接已过期');
    expect(resolveQuestion).not.toHaveBeenCalled();

    await expect(
      authOutLinkLimit({
        outLink: { ...withHook(), usagePoints: 10 },
        outLinkUid: 'guest-1',
        question: '',
        resolveQuestion
      })
    ).rejects.toThrow('链接超出使用限制');
    expect(resolveQuestion).not.toHaveBeenCalled();

    vi.mocked(assertOutLinkRateLimit).mockRejectedValueOnce(new Error('QPM exceeded'));
    await expect(
      authOutLinkLimit({
        outLink: withHook(),
        outLinkUid: 'guest-1',
        question: '',
        resolveQuestion
      })
    ).rejects.toThrow('QPM exceeded');
    expect(resolveQuestion).not.toHaveBeenCalled();

    // 3. 全部限流校验通过且存在 hookUrl：按需调用 resolveQuestion 并透传到 /shareAuth/start
    axiosMock.mockResolvedValueOnce({ data: { success: true, data: { uid: 'verified-uid' } } });
    await expect(
      authOutLinkLimit({
        outLink: withHook(),
        outLinkUid: 'guest-1',
        question: '',
        resolveQuestion
      })
    ).resolves.toEqual({ uid: 'verified-uid' });
    expect(resolveQuestion).toHaveBeenCalledTimes(1);
    expect(axiosMock).toHaveBeenCalledWith(
      expect.objectContaining({
        baseURL: 'https://hook.example.com',
        url: '/shareAuth/start',
        data: { token: 'guest-1', question: 'redacted-question' }
      })
    );
  });
});
