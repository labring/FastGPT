import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import type { NodeApiRequest, NodeApiResponse } from '@fastgpt/service/types/http';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { AxiosError, AxiosHeaders } from 'axios';
import { ServerConfigError, UserConfigError, UserError } from '@fastgpt/global/common/error/utils';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import {
  WorkflowServiceUnavailableError,
  WorkflowTransportError
} from '@fastgpt/service/core/workflow/transport/errors';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import {
  FASTGPT_ERROR_RETRYABLE_HEADER,
  FASTGPT_PRO_TOKEN_HEADER
} from '@fastgpt/global/common/system/constants';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ModelRequestError } from '@fastgpt/service/core/ai/error';
import { serviceEnv } from '@fastgpt/service/env';
import { SandboxErrEnum } from '@fastgpt/global/common/error/code/sandbox';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { createModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import { validateEvaluationFile } from '@fastgpt/service/core/app/evaluation/utils';

const tracingMocks = vi.hoisted(() => ({
  setSpanError: vi.fn(),
  setAttribute: vi.fn()
}));

const httpErrorLoggerMocks = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn()
}));

vi.mock('@fastgpt/service/common/tracing', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/tracing')>();
  return {
    ...actual,
    setSpanError: (...args: Parameters<typeof actual.setSpanError>) => {
      tracingMocks.setSpanError(...args);
      return actual.setSpanError(...args);
    },
    withActiveSpan: (
      options: Parameters<typeof actual.withActiveSpan>[0],
      callback: Parameters<typeof actual.withActiveSpan>[1]
    ) =>
      actual.withActiveSpan(options, (span) => {
        const originalSetAttribute = span.setAttribute.bind(span);
        const trackedSpan = new Proxy(span, {
          get(target, prop, receiver) {
            if (prop === 'setAttribute') {
              return (...attrArgs: Parameters<typeof span.setAttribute>) => {
                tracingMocks.setAttribute(...attrArgs);
                return originalSetAttribute(...attrArgs);
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          }
        });
        return callback(trackedSpan);
      })
  };
});

// 必须运行真实入口和 JSON 响应，才能验证 end/finish/close 之间的边界。
vi.unmock('@fastgpt/service/common/http/entry');
vi.unmock('@fastgpt/service/common/response');
vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: (...args: Parameters<typeof actual.getLogger>) => {
      const realLogger = actual.getLogger(...args);
      if (args[0] === actual.LogCategories.HTTP.ERROR) {
        return new Proxy(realLogger, {
          get(target, prop, receiver) {
            if (prop === 'info') {
              return (...infoArgs: unknown[]) => {
                httpErrorLoggerMocks.info(...infoArgs);
                return target.info(...(infoArgs as Parameters<typeof target.info>));
              };
            }
            if (prop === 'error') {
              return (...errorArgs: unknown[]) => {
                httpErrorLoggerMocks.error(...errorArgs);
                return target.error(...(errorArgs as Parameters<typeof target.error>));
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          }
        });
      }
      return realLogger;
    }
  };
});

import { createApiEntry, redactRequestUrl } from '@fastgpt/service/common/http/entry';
import { isProfiling, profileStage } from '@fastgpt/service/common/profiling';
import { REQUEST_PROFILE_HEADER } from '@fastgpt/service/common/http/requestProfile';
import { createApiI18n } from '@fastgpt/service/common/i18n/request';
import { generatedLoaders } from '@fastgpt/web/i18n/resourceLoaders.generated';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { jsonRes } from '@fastgpt/service/common/response';

describe('redactRequestUrl', () => {
  it('redacts every declared query value while preserving non-sensitive parameters', () => {
    const secretTicket = 'secret-download-ticket';
    const url = `/api/core/dataset/collection/batchDownload?ticket=${secretTicket}&source=web&ticket=second-secret`;

    const redactedUrl = redactRequestUrl(url, ['ticket']);

    expect(redactedUrl).not.toContain(secretTicket);
    expect(redactedUrl).not.toContain('second-secret');
    expect(redactedUrl).toContain('ticket=REDACTED');
    expect(redactedUrl).toContain('source=web');
  });

  it('returns URLs unchanged when no sensitive query value is present', () => {
    expect(redactRequestUrl('/api/health?source=web', ['ticket'])).toBe('/api/health?source=web');
  });
});

describe('createApiEntry response lifecycle', () => {
  const requestI18n = createApiI18n(generatedLoaders);

  /** 不绑定 socket，让真实 ServerResponse 保持 end 已调用但 finish 尚未发生的状态。 */
  const createHttpObjects = () => {
    const req: NodeApiRequest = Object.assign(new IncomingMessage(new Socket()), {
      method: 'GET',
      url: '/api/test',
      query: {},
      body: undefined
    });
    const res: NodeApiResponse = Object.assign(new ServerResponse(req), {
      status: (status: number): NodeApiResponse => {
        res.statusCode = status;
        return res;
      },
      json: vi.fn((data: unknown) => res.end(JSON.stringify(data)))
    });
    onTestFinished(() => {
      res.destroy();
      req.socket.destroy();
    });
    return { req, res };
  };

  it('keeps the default JSON envelope for handlers returning business data', async () => {
    const { req, res } = createHttpObjects();

    await createApiEntry({ requestI18n })(async () => ({ value: 1 }))(req, res);

    expect(res.json).toHaveBeenCalledWith({
      code: 200,
      statusText: '',
      message: '',
      data: { value: 1 }
    });
  });

  it.each(['beforeCallback', 'handler', 'explicitResponse'])(
    'localizes the complete request pipeline, including %s',
    async (source) => {
      const { req, res } = createHttpObjects();
      req.headers['x-fastgpt-language'] = 'zh-CN';
      const handler = createApiEntry({
        requestI18n: createApiI18n(generatedLoaders),
        beforeCallback: [
          async () => {
            if (source === 'beforeCallback') throw ERROR_ENUM.unAuthorization;
          }
        ]
      })(async () => {
        if (source === 'explicitResponse')
          return jsonRes(res, { error: ERROR_ENUM.unAuthorization });
        throw ERROR_ENUM.unAuthorization;
      });
      await handler(req, res);
      expect(res.statusCode).toBe(401);
      expect(res.json).toHaveBeenCalledOnce();
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: '凭证错误', code: 401 })
      );
    }
  );

  it.each([undefined, '1'])(
    '请求入口按 header 创建上下文，覆盖前置中间件和异步业务：%s',
    async (header) => {
      const { req, res } = createHttpObjects();
      req.headers[REQUEST_PROFILE_HEADER] = header;
      const active = header === '1';
      const handler = createApiEntry({
        requestI18n,
        beforeCallback: [
          async () => {
            expect(isProfiling()).toBe(active);
          }
        ]
      })(async () => {
        expect(isProfiling()).toBe(active);
        await profileStage({ event: 'tools.authorize', params: { toolCount: 2 } }, async () => {
          await Promise.resolve();
          expect(isProfiling()).toBe(active);
        });
        return { value: 1 };
      });
      await handler(req, res);
      expect(isProfiling()).toBe(false);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ data: { value: 1 } }));
    }
  );

  it('stops later handlers and JSON fallback after end without waiting for finish', async () => {
    const { req, res } = createHttpObjects();
    const nextHandler = vi.fn();

    await createApiEntry({ requestI18n })(async () => {
      res.end('success');
      expect(res.writableFinished).toBe(false);
    }, nextHandler)(req, res);

    expect(nextHandler).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  it('does not call the handler after a beforeCallback destroys the response', async () => {
    const { req, res } = createHttpObjects();
    const handler = vi.fn();

    await createApiEntry({
      requestI18n,
      beforeCallback: [async () => res.destroy()]
    })(handler)(req, res);

    expect(handler).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  it('does not append JSON after a handler destroys the response', async () => {
    const { req, res } = createHttpObjects();

    await createApiEntry({ requestI18n })(async () => res.destroy())(req, res);

    expect(res.json).not.toHaveBeenCalled();
  });

  it('does not append default JSON to a started raw response without Content-Type', async () => {
    const { req, res } = createHttpObjects();

    await createApiEntry({ requestI18n })(async () => res.write('partial'))(req, res);

    expect(res.headersSent).toBe(true);
    expect(res.json).not.toHaveBeenCalled();
  });

  it.each([
    { error: new Error('Handler failed'), status: 500 },
    {
      error: Object.assign(new Error('Internal failure'), {
        name: 'ApiHttpError',
        statusCode: 409
      }),
      status: 500
    },
    { error: new UserConfigError('Invalid API key'), status: 400 },
    { error: new ApiHttpError(409, 'Revision conflict'), status: 409 }
  ])('returns the response mapper status before streaming: $status', async ({ error, status }) => {
    const { req, res } = createHttpObjects();

    await createApiEntry({ requestI18n })(async () => {
      throw error;
    })(req, res);

    expect(res.statusCode).toBe(status);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ message: error.message }));
  });

  it.each([
    ['en', 'Evaluation file validation failed'],
    ['zh-CN', '评测文件校验失败']
  ])(
    'keeps the evaluation error identifier stable while localizing to %s',
    async (locale, message) => {
      const { req, res } = createHttpObjects();
      req.headers['x-fastgpt-language'] = locale;

      await createApiEntry({ requestI18n })(async () => validateEvaluationFile('invalid'))(
        req,
        res
      );

      expect(res.statusCode).toBe(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 502008,
          statusText: AppErrEnum.invalidEvaluationFile,
          message
        })
      );
    }
  );

  it('preserves the 400 response for invalid API input before response streaming', async () => {
    const { req, res } = createHttpObjects();

    await createApiEntry({ requestI18n })(async () => {
      parseApiInput({ req, bodySchema: z.object({ value: z.string() }) });
    })(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 400, message: 'Data validation error' })
    );
  });

  it('preserves the 500 response for internal validation failures before response streaming', async () => {
    const { req, res } = createHttpObjects();

    await createApiEntry({ requestI18n })(async () => z.string().parse(undefined))(req, res);

    expect(res.statusCode).toBe(500);
    expect(res.json).toHaveBeenCalledOnce();
  });

  it('preserves 501 for an unsupported channel model catalog', async () => {
    const { req, res } = createHttpObjects();

    await createApiEntry({ requestI18n })(async () => {
      throw ModelErrEnum.channelCatalogUnsupported;
    })(req, res);

    expect(res.statusCode).toBe(501);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 513028, statusText: ModelErrEnum.channelCatalogUnsupported })
    );
  });

  it.each([
    [ModelErrEnum.channelNameConflict, 513009],
    [ModelErrEnum.noAvailableChannel, 513010],
    [ModelErrEnum.teamModelDisabled, 513011]
  ])('preserves the error code for %s', async (statusText, code) => {
    const { req, res } = createHttpObjects();
    await createApiEntry({ requestI18n })(async () => {
      throw statusText;
    })(req, res);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code, statusText }));
  });

  it('keeps request validation at 400 across separately loaded module instances', async () => {
    vi.resetModules();
    const reloaded = await import('../../../common/zod/requestParseError');
    const { req, res } = createHttpObjects();

    await createApiEntry({ requestI18n })(async () => {
      reloaded.parseApiInput({ req, bodySchema: z.object({ value: z.string() }) });
    })(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 400 }));
  });

  it('keeps explicit HTTP errors at their declared status across module instances', async () => {
    vi.resetModules();
    const reloaded = await import('../../../common/http/apiError');
    const { req, res } = createHttpObjects();
    const error = new reloaded.ApiHttpError(409, 'Revision conflict');
    expect(error).not.toBeInstanceOf(ApiHttpError);

    await createApiEntry({ requestI18n })(async () => {
      throw error;
    })(req, res);

    expect(res.statusCode).toBe(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 409 }));
  });

  it.each([
    { error: ERROR_ENUM.unAuthApiKey, status: 401, code: 514 },
    { error: TeamErrEnum.aiPointsNotEnough, status: 402, code: 500005 },
    { error: AppErrEnum.unAuthApp, status: 403, code: 502001 },
    { error: AppErrEnum.unExist, status: 404, code: 502000 },
    { error: SandboxErrEnum.agentSandboxInitializing, status: 409, code: 511001 },
    { error: ModelErrEnum.unConfigured, status: 500, code: 513001 }
  ])(
    'maps domain business error $error to HTTP $status while preserving business code $code',
    async ({ error, status, code }) => {
      const { req, res } = createHttpObjects();

      await createApiEntry({ requestI18n })(async () => {
        throw error;
      })(req, res);

      expect(res.statusCode).toBe(status);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          code,
          statusText: error
        })
      );
    }
  );

  it('distinguishes missing server default model (500 + span error) from empty request model ref (400)', async () => {
    const emptyHandle = createModelHandle({
      models: [],
      defaultModels: {},
      configuredDefaultModelIds: {},
      revision: 0,
      version: 'empty'
    });

    tracingMocks.setSpanError.mockClear();
    const serverMissing = createHttpObjects();
    await createApiEntry({ requestI18n })(async () => {
      emptyHandle.getDefaultModelData(ModelTypeEnum.llm);
    })(serverMissing.req, serverMissing.res);

    expect(serverMissing.res.statusCode).toBe(500);
    expect(serverMissing.res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 513001,
        statusText: ModelErrEnum.unConfigured
      })
    );
    expect(tracingMocks.setSpanError).toHaveBeenCalledTimes(1);

    tracingMocks.setSpanError.mockClear();
    const requestMissing = createHttpObjects();
    await createApiEntry({ requestI18n })(async () => {
      emptyHandle.getModelData({ modelId: '' }, { type: ModelTypeEnum.llm });
    })(requestMissing.req, requestMissing.res);

    expect(requestMissing.res.statusCode).toBe(400);
    expect(requestMissing.res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 513001,
        statusText: ModelErrEnum.unConfigured
      })
    );
    expect(tracingMocks.setSpanError).not.toHaveBeenCalled();
  });

  it('distinguishes disabled server default model (500 + span error) from explicit disabled model lookup (404)', async () => {
    const disabledDefault: LLMModelDataType = {
      modelId: '68ee0bd23d17260b7829b137',
      type: ModelTypeEnum.llm,
      scope: ModelScopeEnum.system,
      provider: 'OpenAI',
      model: 'default-llm',
      name: 'Default LLM',
      isActive: false,
      config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000, vision: false }
    };
    const handle = createModelHandle({
      models: [disabledDefault],
      defaultModels: { llm: disabledDefault },
      configuredDefaultModelIds: { llm: disabledDefault.modelId },
      revision: 1,
      version: 'disabled-default'
    });

    tracingMocks.setSpanError.mockClear();
    const defaultCall = createHttpObjects();
    await createApiEntry({ requestI18n })(async () => {
      handle.getDefaultModelData(ModelTypeEnum.llm, {
        authorizedIds: new Set([disabledDefault.modelId])
      });
    })(defaultCall.req, defaultCall.res);

    expect(defaultCall.res.statusCode).toBe(500);
    expect(defaultCall.res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 513000,
        statusText: ModelErrEnum.unExist,
        message: 'Model is disabled: Default LLM'
      })
    );
    expect(tracingMocks.setSpanError).toHaveBeenCalledTimes(1);

    tracingMocks.setSpanError.mockClear();
    const explicitCall = createHttpObjects();
    await createApiEntry({ requestI18n })(async () => {
      handle.getModelData({ modelId: disabledDefault.modelId }, { type: ModelTypeEnum.llm });
    })(explicitCall.req, explicitCall.res);

    expect(explicitCall.res.statusCode).toBe(404);
    expect(explicitCall.res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 513000,
        statusText: ModelErrEnum.unExist,
        message: 'Model is disabled: Default LLM'
      })
    );
    expect(tracingMocks.setSpanError).not.toHaveBeenCalled();
  });

  it('returns HTTP 503 and marks span error when instance externalChunkNotConfigured is thrown', async () => {
    tracingMocks.setSpanError.mockClear();
    const { req, res } = createHttpObjects();

    await createApiEntry({ requestI18n })(async () => {
      throw DatasetErrEnum.externalChunkNotConfigured;
    })(req, res);

    expect(res.statusCode).toBe(503);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 501015,
        statusText: DatasetErrEnum.externalChunkNotConfigured
      })
    );
    expect(tracingMocks.setSpanError).toHaveBeenCalledTimes(1);
  });

  it('emits x-fastgpt-error-retryable only for authenticated internal Pro RPC requests and omits it on public responses', async () => {
    const configuredProToken = serviceEnv.PRO_TOKEN;
    expect(configuredProToken).toBeTruthy();

    // 1. 公开 API（如 /api/core/dataset/search）遇到不可重试模型错误时，不得返回内部重试头
    const publicCall = createHttpObjects();
    publicCall.req.method = 'POST';
    publicCall.req.url = '/api/core/dataset/search';
    await createApiEntry({ requestI18n })(async () => {
      throw new ModelRequestError(ModelErrEnum.inputTooLong, {
        category: 'inputTooLong',
        retryable: false,
        errorCode: ModelErrEnum.inputTooLong,
        upstreamStatus: 400
      });
    })(publicCall.req, publicCall.res);
    expect(publicCall.res.statusCode).toBe(400);
    expect(publicCall.res.getHeader(FASTGPT_ERROR_RETRYABLE_HEADER)).toBeUndefined();

    // 2. 伪造或错误 PRO_TOKEN 的请求同样不得透出内部重试头
    const forgedCall = createHttpObjects();
    forgedCall.req.headers[FASTGPT_PRO_TOKEN_HEADER] = 'invalid_token_value';
    await createApiEntry({ requestI18n })(async () => {
      throw new ModelRequestError(ModelErrEnum.imageDownloadFailed, {
        category: 'imageDownloadFailed',
        retryable: false,
        errorCode: ModelErrEnum.imageDownloadFailed,
        upstreamStatus: 400
      });
    })(forgedCall.req, forgedCall.res);
    expect(forgedCall.res.statusCode).toBe(502);
    expect(forgedCall.res.getHeader(FASTGPT_ERROR_RETRYABLE_HEADER)).toBeUndefined();

    // 3. 携带合法 PRO_TOKEN 的内部 Pro RPC 请求保留已确认的 retryable 标记头
    const internalCall = createHttpObjects();
    internalCall.req.method = 'POST';
    internalCall.req.url = '/api/core/dataset/training/enhance';
    internalCall.req.headers[FASTGPT_PRO_TOKEN_HEADER] = configuredProToken;
    await createApiEntry({ requestI18n })(async () => {
      throw new ModelRequestError(ModelErrEnum.imageDownloadFailed, {
        category: 'imageDownloadFailed',
        retryable: false,
        errorCode: ModelErrEnum.imageDownloadFailed,
        upstreamStatus: 400
      });
    })(internalCall.req, internalCall.res);
    expect(internalCall.res.statusCode).toBe(502);
    expect(internalCall.res.getHeader(FASTGPT_ERROR_RETRYABLE_HEADER)).toBe('false');
  });

  it('destroys a partial response instead of appending a JSON error', async () => {
    tracingMocks.setSpanError.mockClear();
    tracingMocks.setAttribute.mockClear();
    httpErrorLoggerMocks.info.mockClear();
    httpErrorLoggerMocks.error.mockClear();
    const { req, res } = createHttpObjects();

    await createApiEntry({ requestI18n })(async () => {
      res.write('partial');
      throw new Error('Stream failed');
    })(req, res);

    expect(res.destroyed).toBe(true);
    expect(res.json).not.toHaveBeenCalled();
    expect(tracingMocks.setSpanError).toHaveBeenCalledTimes(1);
    expect(tracingMocks.setAttribute).toHaveBeenCalledWith('http.response.status_code', 200);
    expect(httpErrorLoggerMocks.error).toHaveBeenCalledWith(
      'API response stream failed',
      expect.objectContaining({
        url: '/api/test',
        statusCode: 500,
        error: expect.any(Error)
      })
    );
    expect(httpErrorLoggerMocks.info).not.toHaveBeenCalled();
  });

  it('destroys a partial response and logs info without span error for expected 4xx after headers sent', async () => {
    tracingMocks.setSpanError.mockClear();
    tracingMocks.setAttribute.mockClear();
    httpErrorLoggerMocks.info.mockClear();
    httpErrorLoggerMocks.error.mockClear();
    const { req, res } = createHttpObjects();

    await createApiEntry({ requestI18n })(async () => {
      res.write('partial');
      throw DatasetErrEnum.unExist;
    })(req, res);

    expect(res.headersSent).toBe(true);
    expect(res.destroyed).toBe(true);
    expect(res.json).not.toHaveBeenCalled();
    expect(tracingMocks.setSpanError).not.toHaveBeenCalled();
    expect(tracingMocks.setAttribute).toHaveBeenCalledWith('http.response.status_code', 200);
    expect(httpErrorLoggerMocks.error).not.toHaveBeenCalled();
    expect(httpErrorLoggerMocks.info).toHaveBeenCalledWith(
      'API response stream failed',
      expect.objectContaining({
        url: '/api/test',
        statusCode: 404,
        error: DatasetErrEnum.unExist
      })
    );
    expect(httpErrorLoggerMocks.info.mock.calls[0]?.[1]).not.toHaveProperty('otel');
  });

  it('marks otel: false on info logs when UserConfigError is thrown after headers sent', async () => {
    tracingMocks.setSpanError.mockClear();
    tracingMocks.setAttribute.mockClear();
    httpErrorLoggerMocks.info.mockClear();
    httpErrorLoggerMocks.error.mockClear();
    const { req, res } = createHttpObjects();
    const configError = new UserConfigError(CommonErrEnum.pdfParseFailed, 'Invalid key', {
      cause: new Error('upstream rejected key')
    });

    await createApiEntry({ requestI18n })(async () => {
      res.write('partial');
      throw configError;
    })(req, res);

    expect(res.headersSent).toBe(true);
    expect(res.destroyed).toBe(true);
    expect(res.json).not.toHaveBeenCalled();
    expect(tracingMocks.setSpanError).not.toHaveBeenCalled();
    expect(tracingMocks.setAttribute).toHaveBeenCalledWith('http.response.status_code', 200);
    expect(httpErrorLoggerMocks.error).not.toHaveBeenCalled();
    expect(httpErrorLoggerMocks.info).toHaveBeenCalledWith(
      'API response stream failed',
      expect.objectContaining({
        url: '/api/test',
        statusCode: 400,
        error: configError,
        otel: false
      })
    );
  });

  it.each([
    {
      name: 'DatasetErrEnum.unExist (404)',
      throwError: () => {
        throw DatasetErrEnum.unExist;
      },
      expectedStatus: 404,
      expectLocalOnly: false
    },
    {
      name: 'UserConfigError (400)',
      throwError: () => {
        throw new UserConfigError('Invalid API key');
      },
      expectedStatus: 400,
      expectLocalOnly: true
    },
    {
      name: 'UserConfigError wrapping 500 registered code (400)',
      throwError: () => {
        throw new UserConfigError(CommonErrEnum.pdfParseFailed, 'Invalid config');
      },
      expectedStatus: 400,
      expectLocalOnly: true
    },
    {
      name: 'unregistered UserError (400)',
      throwError: () => {
        throw new UserError('链接超出使用限制');
      },
      expectedStatus: 400,
      expectLocalOnly: false
    },
    {
      name: 'ApiHttpError 409',
      throwError: () => {
        throw new ApiHttpError(409, 'Revision conflict');
      },
      expectedStatus: 409,
      expectLocalOnly: false
    },
    {
      name: 'API input ZodError (400)',
      throwError: (req: NodeApiRequest) => {
        parseApiInput({ req, bodySchema: z.object({ value: z.string() }) });
      },
      expectedStatus: 400,
      expectLocalOnly: false
    },
    {
      name: 'WorkflowTransportError 404',
      throwError: () => {
        throw new WorkflowTransportError({
          code: 501002,
          httpStatus: 404,
          statusText: DatasetErrEnum.unExist,
          message: 'Dataset not found'
        });
      },
      expectedStatus: 404,
      expectLocalOnly: false
    }
  ])(
    'logs info and skips span error when client disconnects before headers and throws $name',
    async ({ throwError, expectedStatus, expectLocalOnly }) => {
      tracingMocks.setSpanError.mockClear();
      tracingMocks.setAttribute.mockClear();
      httpErrorLoggerMocks.info.mockClear();
      httpErrorLoggerMocks.error.mockClear();
      const { req, res } = createHttpObjects();

      await createApiEntry({ requestI18n })(async () => {
        res.destroy();
        throwError(req);
      })(req, res);

      expect(res.headersSent).toBe(false);
      expect(res.json).not.toHaveBeenCalled();
      expect(tracingMocks.setSpanError).not.toHaveBeenCalled();
      expect(tracingMocks.setAttribute).toHaveBeenCalledWith(
        'http.response.status_code',
        expectedStatus
      );
      expect(httpErrorLoggerMocks.error).not.toHaveBeenCalled();
      expect(httpErrorLoggerMocks.info).toHaveBeenCalledWith(
        'API request failed after connection closed',
        expect.objectContaining({
          url: '/api/test',
          statusCode: expectedStatus,
          ...(expectLocalOnly ? { otel: false } : {})
        })
      );
      if (!expectLocalOnly) {
        expect(httpErrorLoggerMocks.info.mock.calls[0]?.[1]).not.toHaveProperty('otel');
      }
    }
  );

  it.each([
    {
      name: 'ServerConfigError wrapping 404 enum (500)',
      throwError: () => {
        throw new ServerConfigError(ModelErrEnum.unExist, 'Model is disabled');
      },
      expectedStatus: 500
    },
    {
      name: 'DatasetErrEnum.externalChunkNotConfigured (503)',
      throwError: () => {
        throw DatasetErrEnum.externalChunkNotConfigured;
      },
      expectedStatus: 503
    },
    {
      name: 'ApiHttpError 503',
      throwError: () => {
        throw new ApiHttpError(503, 'Storage unavailable');
      },
      expectedStatus: 503
    },
    {
      name: 'internal ZodError (500)',
      throwError: () => {
        z.string().parse(undefined);
      },
      expectedStatus: 500
    },
    {
      name: 'WorkflowServiceUnavailableError (503)',
      throwError: () => {
        throw new WorkflowServiceUnavailableError({
          reason: 'queue_timeout',
          message: 'Queue timeout'
        });
      },
      expectedStatus: 503
    },
    {
      name: 'WorkflowTransportError 502',
      throwError: () => {
        throw new WorkflowTransportError({
          code: 502,
          httpStatus: 502,
          statusText: 'error',
          message: 'Bad gateway'
        });
      },
      expectedStatus: 502
    },
    {
      name: 'unexpected Error (500)',
      throwError: () => {
        throw new Error('Unexpected DB failure');
      },
      expectedStatus: 500
    }
  ])(
    'keeps error log and span error when client disconnects before headers and throws $name',
    async ({ throwError, expectedStatus }) => {
      tracingMocks.setSpanError.mockClear();
      tracingMocks.setAttribute.mockClear();
      httpErrorLoggerMocks.info.mockClear();
      httpErrorLoggerMocks.error.mockClear();
      const { req, res } = createHttpObjects();

      await createApiEntry({ requestI18n })(async () => {
        res.destroy();
        throwError();
      })(req, res);

      expect(res.headersSent).toBe(false);
      expect(res.json).not.toHaveBeenCalled();
      expect(tracingMocks.setSpanError).toHaveBeenCalledTimes(1);
      expect(tracingMocks.setAttribute).toHaveBeenCalledWith(
        'http.response.status_code',
        expectedStatus
      );
      expect(httpErrorLoggerMocks.info).not.toHaveBeenCalled();
      expect(httpErrorLoggerMocks.error).toHaveBeenCalledWith(
        'API request failed after connection closed',
        expect.objectContaining({
          url: '/api/test',
          statusCode: expectedStatus
        })
      );
    }
  );

  it('sanitizes AxiosError credentials when logging after connection closed', async () => {
    tracingMocks.setSpanError.mockClear();
    httpErrorLoggerMocks.error.mockClear();
    const { req, res } = createHttpObjects();
    const secret = 'Bearer top-secret-axios-token';
    const axiosError = new AxiosError(
      'Request failed with status code 502',
      'ERR_BAD_RESPONSE',
      {
        url: 'https://upstream.example/private',
        headers: new AxiosHeaders({ Authorization: secret })
      },
      undefined,
      {
        status: 502,
        statusText: 'Bad Gateway',
        headers: {},
        config: { headers: new AxiosHeaders({ Authorization: secret }) },
        data: { secret }
      }
    );

    await createApiEntry({ requestI18n })(async () => {
      res.destroy();
      throw axiosError;
    })(req, res);

    expect(tracingMocks.setSpanError).toHaveBeenCalledTimes(1);
    expect(httpErrorLoggerMocks.error).toHaveBeenCalledWith(
      'API request failed after connection closed',
      expect.objectContaining({
        url: '/api/test',
        statusCode: 500,
        error: expect.objectContaining({
          name: 'HttpRequestError',
          code: 'ERR_BAD_RESPONSE',
          status: 502
        })
      })
    );
    expect(JSON.stringify(httpErrorLoggerMocks.error.mock.calls)).not.toContain(secret);
  });

  it.each(['ended', 'destroyed'] as const)(
    'does not append an error to an already %s response',
    async (state) => {
      tracingMocks.setSpanError.mockClear();
      tracingMocks.setAttribute.mockClear();
      httpErrorLoggerMocks.info.mockClear();
      httpErrorLoggerMocks.error.mockClear();
      const { req, res } = createHttpObjects();

      await createApiEntry({ requestI18n })(async () => {
        if (state === 'ended') res.end('success');
        else res.destroy();
        throw new Error('Response already closed');
      })(req, res);

      expect(res.json).not.toHaveBeenCalled();
      expect(tracingMocks.setSpanError).toHaveBeenCalledTimes(1);
      expect(tracingMocks.setAttribute).toHaveBeenCalledWith(
        'http.response.status_code',
        state === 'ended' ? 200 : 500
      );
      expect(httpErrorLoggerMocks.error).toHaveBeenCalledWith(
        state === 'ended'
          ? 'API response stream failed'
          : 'API request failed after connection closed',
        expect.objectContaining({ url: '/api/test', statusCode: 500 })
      );
    }
  );
});
