import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { z } from 'zod';
import { ApiRequestInputParseError } from '../../../common/zod/requestParseError';
import { getOpenTelemetrySink } from '@fastgpt-sdk/otel/logger';
import { ServerConfigError, UserError, UserConfigError } from '@fastgpt/global/common/error/utils';
import { parseSupportedOutboundProxyUrl } from '@fastgpt/global/common/proxy/utils';
import { ERROR_ENUM, ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { SandboxErrEnum } from '@fastgpt/global/common/error/code/sandbox';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { EventEmitter } from 'node:events';
import {
  ChatEntryModerationError,
  ChatGeneratingConflictError,
  isChatEntryModerationError
} from '@fastgpt/global/core/chat/error';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { S3ErrEnum } from '@fastgpt/global/common/error/code/s3';
import { FASTGPT_ERROR_RETRYABLE_HEADER } from '@fastgpt/global/common/system/constants';
import { ModelRequestError } from '../../../core/ai/error';
import {
  MODERATION_BLOCKED_ERROR_MESSAGE,
  MODERATION_ERROR_BLOCKED_MESSAGE
} from '@fastgpt/global/core/plugin/moderation/constants';

vi.unmock('@fastgpt/service/common/response');

const { logger } = vi.hoisted(() => ({
  logger: {
    info: vi.fn(),
    error: vi.fn()
  }
}));

vi.mock('@fastgpt/service/common/logger', () => ({
  getLogger: () => logger,
  LogCategories: {
    HTTP: {
      ERROR: 'http.error'
    }
  }
}));

const profilingMocks = vi.hoisted(() => ({ markProfileError: vi.fn() }));

vi.mock('@fastgpt/service/common/profiling', () => profilingMocks);

const { getSseErrorResponse, jsonRes, processError, responseWrite, sseErrRes } =
  await import('../../../common/response');

type JsonResResponse = Parameters<typeof jsonRes>[0];

const createMockJsonResponse = (): JsonResResponse => {
  const partial: Partial<JsonResResponse> = {
    status: vi.fn<JsonResResponse['status']>().mockReturnThis(),
    json: vi.fn<JsonResResponse['json']>(),
    setHeader: vi.fn<JsonResResponse['setHeader']>()
  };
  return partial as JsonResResponse;
};

describe('chat generating conflict recovery target', () => {
  it.each([{ responseChatItemId: 'active-A' }, { reusePreviousAi: true as const }])(
    'preserves the recovery target in both JSON and SSE errors: %o',
    (data) => {
      const error = new ChatGeneratingConflictError(data);
      const res = createMockJsonResponse();
      jsonRes(res, { code: 409, error });
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          statusText: ChatErrEnum.chatIsGenerating,
          data
        })
      );
      expect(JSON.parse(getSseErrorResponse(error).data)).toMatchObject({
        statusText: ChatErrEnum.chatIsGenerating,
        data
      });
    }
  );

  it('does not expose arbitrary data attached to ordinary business errors', () => {
    expect(
      processError({
        error: {
          message: ChatErrEnum.chatIsGenerating,
          data: { responseChatItemId: 'untrusted' }
        }
      }).data
    ).toBeNull();
  });

  it.each([MODERATION_BLOCKED_ERROR_MESSAGE, MODERATION_ERROR_BLOCKED_MESSAGE])(
    'marks ChatEntryModerationError with chatEntryModerationBlocked in JSON and SSE while keeping ordinary moderation errors distinct: %s',
    (moderationMessage) => {
      const entryError = new ChatEntryModerationError(moderationMessage);
      const res = createMockJsonResponse();
      jsonRes(res, { code: 500, error: entryError });
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          statusText: ChatErrEnum.chatEntryModerationBlocked,
          message: moderationMessage
        })
      );

      const ssePayload = JSON.parse(getSseErrorResponse(entryError).data);
      expect(ssePayload).toMatchObject({
        statusText: ChatErrEnum.chatEntryModerationBlocked,
        message: moderationMessage
      });
      expect(isChatEntryModerationError(ssePayload)).toBe(true);

      const postPersistError = new UserError(moderationMessage);
      const postPersistSsePayload = JSON.parse(getSseErrorResponse(postPersistError).data);
      expect(postPersistSsePayload).toEqual({ message: moderationMessage });
      expect(isChatEntryModerationError(postPersistSsePayload)).toBe(false);
    }
  );
});

function buildZodError() {
  try {
    z.object({ name: z.string() }).parse({});
  } catch (error) {
    return error as z.ZodError;
  }

  throw new Error('Expected zod parse to fail');
}

describe('processError zod logging', () => {
  beforeEach(() => {
    logger.info.mockClear();
    logger.error.mockClear();
  });

  it('does not log request input ZodError through the otel logger', () => {
    const error = new ApiRequestInputParseError(buildZodError(), { inputSource: 'body' });
    const processed = processError({
      error,
      url: '/api/test',
      defaultCode: 400
    });

    expect(processed.httpStatus).toBe(400);
    expect(processed.zodError).toBeTruthy();
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('keeps field errors when the request error comes from another module instance', () => {
    const error = new ApiRequestInputParseError(buildZodError(), { inputSource: 'body' });
    // 模拟热更新或其他 bundle 的类身份：Symbol.for 标识与字段仍存在，instanceof 不再成立。
    Object.setPrototypeOf(error, Error.prototype);
    expect(error).not.toBeInstanceOf(ApiRequestInputParseError);
    const processed = processError({ error, url: '/api/test', defaultCode: 400 });
    expect(processed.httpStatus).toBe(400);
    expect(processed.zodError).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: ['name'] })])
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('does not require an api key header context to suppress request input ZodError logs', () => {
    const error = new ApiRequestInputParseError(buildZodError(), { inputSource: 'query' });
    const processed = processError({
      error,
      url: '/api/test',
      defaultCode: 400
    });

    expect(processed.httpStatus).toBe(400);
    expect(processed.zodError).toBeTruthy();
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('keeps unclassified ZodError at error level', () => {
    const error = buildZodError();
    processError({
      error,
      url: '/api/test',
      defaultCode: 500
    });

    expect(logger.error).toHaveBeenCalledWith(
      'Zod validation error',
      expect.objectContaining({
        url: '/api/test',
        error
      })
    );
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('does not log expected user config errors', () => {
    const processed = processError({
      error: new UserConfigError('Invalid MCP URL'),
      url: '/api/test',
      defaultCode: 400
    });

    expect(processed).toMatchObject({
      message: 'Invalid MCP URL',
      httpStatus: 400
    });
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('falls back safely when a serialized user config error has a non-string display message', () => {
    const processed = processError({
      error: {
        name: 'UserConfigError',
        message: 'Invalid API key',
        displayMessage: { text: 'unexpected object' }
      } as any,
      url: '/api/test',
      defaultCode: 400
    });

    expect(processed.message).toBe('Invalid API key');
  });
});

describe('processError HTTP status mapping', () => {
  it('keeps model codes stable while returning specific messages in JSON and SSE', () => {
    const error = new UserError(ModelErrEnum.unExist, 'Model is disabled: GPT-5');
    const processed = processError({ error });
    expect(processed).toMatchObject({
      code: 513000,
      statusText: ModelErrEnum.unExist,
      message: 'Model is disabled: GPT-5'
    });
    expect(JSON.parse(getSseErrorResponse(error).data)).toMatchObject({
      code: 513000,
      statusText: ModelErrEnum.unExist,
      message: 'Model is disabled: GPT-5'
    });
    const res = createMockJsonResponse();
    jsonRes(res, { error });
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 513000,
        message: 'Model is disabled: GPT-5',
        errorType: 'UserError'
      })
    );
  });
  it('does not trust custom display fields on non-business errors and masks trusted messages', () => {
    expect(
      processError({
        error: Object.assign(new Error(ModelErrEnum.unExist), { displayMessage: 'override' })
      }).message
    ).toBe(ERROR_RESPONSE[ModelErrEnum.unExist].message);
    expect(
      processError({
        error: new UserError(
          ModelErrEnum.unExist,
          'Model type mismatch: https://private.example/model'
        )
      }).message
    ).toBe('Model type mismatch: https://xxx');
    expect(processError({ error: new UserError('custom', '具体提示') }).message).toBe('具体提示');
  });
  it('maps a config UserError to HTTP 400 even when defaultCode is 500', () => {
    const error = new UserConfigError('MCP protocol mismatch');
    const processed = processError({ error, defaultCode: 500 });
    expect(processed.httpStatus).toBe(400);
    expect(processed.code).toBe(400);

    const res = createMockJsonResponse();
    jsonRes(res, { error, code: 500 });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 400,
        message: 'MCP protocol mismatch'
      })
    );
  });

  it('maps a missing file to HTTP 404', () => {
    const processed = processError({
      error: CommonErrEnum.fileNotFound
    });

    expect(processed.code).toBe(507002);
    expect(processed.httpStatus).toBe(404);
  });

  it('returns HTTP 403 with the existing business code for unauthorized files', () => {
    const res = createMockJsonResponse();
    jsonRes(res, {
      code: 403,
      error: CommonErrEnum.unAuthFile
    });

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 507003, statusText: CommonErrEnum.unAuthFile })
    );
  });
});

describe('jsonRes HTTP status mapping', () => {
  const createResponse = () => createMockJsonResponse();

  it.each([
    [ERROR_ENUM.unAuthApiKey, 401],
    [ERROR_ENUM.insufficientQuota, 402],
    [TeamErrEnum.aiPointsNotEnough, 402],
    [ModelErrEnum.unAuthModel, 403],
    [ModelErrEnum.unConfigured, 500],
    [AppErrEnum.unAuthApp, 403],
    [DatasetErrEnum.unExist, 404],
    [DatasetErrEnum.unExistData, 404],
    [DatasetErrEnum.externalChunkNotConfigured, 503],
    [ChatErrEnum.chatIsGenerating, 409],
    [ChatErrEnum.chatFileExpired, 404],
    [ChatErrEnum.chatItemNotFound, 404],
    [UserErrEnum.invalidVerificationCode, 400],
    [UserErrEnum.sendVerificationCodeTooFrequently, 429],
    [UserErrEnum.verifyCodeTooFrequently, 429],
    [UserErrEnum.captchaRenderQueueFull, 429],
    [UserErrEnum.captchaRenderQueueTimeout, 503],
    [UserErrEnum.verifiedAccountMismatch, 403],
    [SandboxErrEnum.agentSandboxInitializing, 409],
    [SandboxErrEnum.agentSandboxLimitReached, 409],
    [SandboxErrEnum.agentSandboxTeamLimitReached, 409],
    [SandboxErrEnum.agentSandboxMigrationInProgress, 409],
    [SandboxErrEnum.agentSandboxDiskQuotaExceeded, 403],
    [AppErrEnum.workflowBuilderVersionExpired, 410],
    [AppErrEnum.workflowBuilderVersionNotFound, 404]
  ] as const)('uses the configured HTTP status for %s', (errorKey, httpStatus) => {
    const res = createResponse();

    jsonRes(res, { code: 500, error: new UserError(errorKey) });

    expect(res.status).toHaveBeenCalledWith(httpStatus);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: ERROR_RESPONSE[errorKey].code,
        statusText: errorKey,
        message: ERROR_RESPONSE[errorKey].message,
        errorType: 'UserError'
      })
    );
  });

  it('only sets x-fastgpt-error-retryable header when includeRetryableHeader is explicitly enabled', () => {
    const modelError = new ModelRequestError(ModelErrEnum.imageDownloadFailed, {
      category: 'imageDownloadFailed',
      retryable: false,
      errorCode: ModelErrEnum.imageDownloadFailed,
      upstreamStatus: 400
    });

    // 默认公开路径不得向外透出内部重试标记头
    const publicRes = createResponse();
    jsonRes(publicRes, { error: modelError });
    expect(publicRes.status).toHaveBeenCalledWith(502);
    expect(publicRes.setHeader).not.toHaveBeenCalledWith(
      FASTGPT_ERROR_RETRYABLE_HEADER,
      expect.anything()
    );

    const permanentRes = createResponse();
    jsonRes(permanentRes, {
      error: modelError,
      includeRetryableHeader: true
    });

    expect(permanentRes.status).toHaveBeenCalledWith(502);
    expect(permanentRes.setHeader).toHaveBeenCalledWith(FASTGPT_ERROR_RETRYABLE_HEADER, 'false');
    expect(permanentRes.json).toHaveBeenCalledWith({
      code: ERROR_RESPONSE[ModelErrEnum.imageDownloadFailed].code,
      statusText: ModelErrEnum.imageDownloadFailed,
      message: ERROR_RESPONSE[ModelErrEnum.imageDownloadFailed].message,
      data: null,
      zodError: undefined,
      errorType: undefined
    });

    const retryableRes = createResponse();
    jsonRes(retryableRes, {
      error: new ModelRequestError(ModelErrEnum.imageDownloadFailed, {
        category: 'imageDownloadFailed',
        retryable: true,
        errorCode: ModelErrEnum.imageDownloadFailed,
        upstreamStatus: 400
      }),
      includeRetryableHeader: true
    });
    expect(retryableRes.setHeader).toHaveBeenCalledWith(FASTGPT_ERROR_RETRYABLE_HEADER, 'true');

    const userRes = createResponse();
    jsonRes(userRes, { error: new UserError(ModelErrEnum.unExist), includeRetryableHeader: true });
    expect(userRes.setHeader).not.toHaveBeenCalledWith(
      FASTGPT_ERROR_RETRYABLE_HEADER,
      expect.anything()
    );
  });

  it('logs unExistData at info level and responds with HTTP 404 without System unexpected error', () => {
    logger.info.mockClear();
    logger.error.mockClear();
    const res = createResponse();

    jsonRes(res, {
      code: 500,
      url: '/api/core/dataset/data/detail',
      error: DatasetErrEnum.unExistData
    });

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 501034,
        statusText: DatasetErrEnum.unExistData,
        message: ERROR_RESPONSE[DatasetErrEnum.unExistData].message,
        data: null
      })
    );
    expect(logger.info).toHaveBeenCalledWith(
      'API response error',
      expect.objectContaining({
        url: '/api/core/dataset/data/detail',
        code: 501034,
        statusText: DatasetErrEnum.unExistData,
        message: ERROR_RESPONSE[DatasetErrEnum.unExistData].message
      })
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('logs chatItemNotFound at info level and responds with HTTP 404 without System unexpected error', () => {
    logger.info.mockClear();
    logger.error.mockClear();
    const res = createResponse();

    jsonRes(res, {
      code: 500,
      url: '/api/core/chat/feedback/updateUserFeedback',
      error: ChatErrEnum.chatItemNotFound
    });

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 504006,
        statusText: ChatErrEnum.chatItemNotFound,
        message: ERROR_RESPONSE[ChatErrEnum.chatItemNotFound].message,
        data: null
      })
    );
    expect(logger.info).toHaveBeenCalledWith(
      'API response error',
      expect.objectContaining({
        url: '/api/core/chat/feedback/updateUserFeedback',
        code: 504006,
        statusText: ChatErrEnum.chatItemNotFound,
        message: ERROR_RESPONSE[ChatErrEnum.chatItemNotFound].message
      })
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('logs verifiedAccountMismatch at info level and responds with HTTP 403', () => {
    logger.info.mockClear();
    logger.error.mockClear();
    const res = createResponse();

    jsonRes(res, {
      code: 500,
      url: '/api/support/user/account/password/authorization',
      error: new UserError(UserErrEnum.verifiedAccountMismatch)
    });

    expect(logger.info).toHaveBeenCalledWith(
      'API response error',
      expect.objectContaining({
        url: '/api/support/user/account/password/authorization',
        code: 503017,
        statusText: UserErrEnum.verifiedAccountMismatch
      })
    );
    expect(logger.error).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 503017,
        statusText: UserErrEnum.verifiedAccountMismatch
      })
    );
  });

  it.each([
    [S3ErrEnum.invalidUploadFileType, 510000, 400],
    [S3ErrEnum.uploadFileTypeMismatch, 510001, 400],
    [S3ErrEnum.fileUploadDisabled, 510002, 400],
    [S3ErrEnum.emptyUploadFile, 510003, 400],
    [S3ErrEnum.entityTooLarge, 510004, 413]
  ] as const)(
    'returns configured business status and info log for registered upload validation error %s',
    (errorKey, code, httpStatus) => {
      logger.info.mockClear();
      logger.error.mockClear();
      const res = createResponse();

      jsonRes(res, {
        code: 500,
        error: new Error(errorKey),
        url: '/api/core/chat/file/presignChatFilePostUrl'
      });

      expect(res.status).toHaveBeenCalledWith(httpStatus);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          code,
          statusText: errorKey,
          message: ERROR_RESPONSE[errorKey].message
        })
      );
      expect(logger.info).toHaveBeenCalledWith(
        'API response error',
        expect.objectContaining({
          url: '/api/core/chat/file/presignChatFilePostUrl',
          code,
          statusText: errorKey,
          message: ERROR_RESPONSE[errorKey].message
        })
      );
      expect(logger.error).not.toHaveBeenCalled();
    }
  );

  it('keeps an explicitly configured server status for an S3 business error', () => {
    const entry = ERROR_RESPONSE[S3ErrEnum.uploadFileTypeMismatch];
    const original = entry.httpStatus;
    const res = createResponse();

    try {
      entry.httpStatus = 503;
      jsonRes(res, { code: 400, error: new Error(S3ErrEnum.uploadFileTypeMismatch) });
      expect(res.status).toHaveBeenCalledWith(503);
    } finally {
      entry.httpStatus = original;
    }
  });

  it('logs System unexpected error and maps unregistered ServerConfigError to HTTP 500', () => {
    logger.info.mockClear();
    logger.error.mockClear();

    const serverError = new ServerConfigError('Invalid outbound proxy URL configuration');
    const processed = processError({ error: serverError, url: '/api/test', defaultCode: 500 });

    expect(processed).toMatchObject({
      code: 500,
      httpStatus: 500,
      message: 'Invalid outbound proxy URL configuration'
    });
    expect(logger.error).toHaveBeenCalledWith(
      'System unexpected error',
      expect.objectContaining({
        url: '/api/test',
        message: 'Invalid outbound proxy URL configuration',
        error: serverError
      })
    );
    expect(logger.info).not.toHaveBeenCalled();

    const res = createResponse();
    jsonRes(res, { code: 500, error: serverError, url: '/api/test' });
    expect(res.status).toHaveBeenCalledWith(500);
  });

  it('logs sanitized OTel payloads when ServerConfigError originates from an invalid proxy URL', () => {
    logger.info.mockClear();
    logger.error.mockClear();

    let proxyError: unknown;
    try {
      parseSupportedOutboundProxyUrl('http://user:proxy-secret@bad host:8080');
    } catch (error) {
      proxyError = error;
    }

    const processed = processError({
      error: proxyError,
      url: '/api/core/app/httpTools/getApiSchemaByUrl',
      defaultCode: 500
    });

    expect(processed.httpStatus).toBe(500);
    expect(logger.error).toHaveBeenCalledTimes(1);
    const [logMessage, logProps] = logger.error.mock.calls[0];

    const emittedRecords: unknown[] = [];
    const sink = getOpenTelemetrySink({
      loggerProvider: {
        getLogger: () => ({
          emit: (record: unknown) => {
            emittedRecords.push(record);
          }
        })
      } as any
    });
    sink({
      category: ['http', 'error'],
      level: 'error',
      timestamp: Date.now(),
      message: [logMessage],
      rawMessage: logMessage,
      properties: logProps
    });

    const serialized = JSON.stringify(emittedRecords);
    expect(serialized).toContain('ERR_INVALID_URL');
    expect(serialized).not.toContain('proxy-secret');
    expect(serialized).not.toContain('bad host');
  });

  it('maps ServerConfigError(ModelErrEnum.unExist) to HTTP 500 while keeping explicit UserError at 404', () => {
    const serverError = new ServerConfigError(ModelErrEnum.unExist, 'Model is disabled: GPT-5');
    const explicitError = new UserError(ModelErrEnum.unExist, 'Model is disabled: GPT-5');

    expect(processError({ error: serverError })).toMatchObject({
      code: 513000,
      statusText: ModelErrEnum.unExist,
      message: 'Model is disabled: GPT-5',
      httpStatus: 500
    });
    expect(processError({ error: explicitError })).toMatchObject({
      code: 513000,
      statusText: ModelErrEnum.unExist,
      message: 'Model is disabled: GPT-5',
      httpStatus: 404
    });

    const serverRes = createResponse();
    jsonRes(serverRes, { code: 500, error: serverError });
    expect(serverRes.status).toHaveBeenCalledWith(500);
    expect(serverRes.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 513000,
        statusText: ModelErrEnum.unExist,
        message: 'Model is disabled: GPT-5'
      })
    );

    const explicitRes = createResponse();
    jsonRes(explicitRes, { code: 500, error: explicitError });
    expect(explicitRes.status).toHaveBeenCalledWith(404);
  });

  it('maps UserConfigError(ModelErrEnum.unConfigured) to HTTP 400 while preserving code 513001', () => {
    const error = new UserConfigError(ModelErrEnum.unConfigured);
    const processed = processError({ error });

    expect(processed).toMatchObject({
      code: 513001,
      statusText: ModelErrEnum.unConfigured,
      httpStatus: 400
    });

    const res = createResponse();
    jsonRes(res, { code: 500, error });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 513001,
        statusText: ModelErrEnum.unConfigured
      })
    );
  });

  it('preserves caller-provided 4xx status when a runtime error entry lacks httpStatus', () => {
    const syntheticKey = 'syntheticMissingHttpStatusTestError';
    const res = createResponse();
    (ERROR_RESPONSE as Record<string, any>)[syntheticKey] = {
      code: 599999,
      statusText: syntheticKey,
      message: 'Synthetic validation failure',
      data: null
    };

    try {
      jsonRes(res, { code: 403, error: syntheticKey });
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: 599999, statusText: syntheticKey })
      );
    } finally {
      delete (ERROR_RESPONSE as Record<string, any>)[syntheticKey];
    }
  });

  it('keeps unregistered internal errors at HTTP 500 even with an S3-range fallback code', () => {
    const res = createResponse();

    jsonRes(res, { code: 510001, error: new Error('Unexpected storage failure') });

    expect(res.status).toHaveBeenCalledWith(500);
  });

  it('logs IP rate-limit 429 UserError at info level instead of System unexpected error', () => {
    logger.info.mockClear();
    logger.error.mockClear();

    const res = createResponse();
    const message = 'Too many request, request 10 times every 60 seconds';
    const error = new UserError(ERROR_ENUM.tooManyRequest, message);

    jsonRes(res, { code: 429, error });

    expect(logger.info).toHaveBeenCalledWith('API response error', {
      url: undefined,
      code: 429,
      message,
      statusText: ERROR_ENUM.tooManyRequest,
      data: null
    });
    expect(logger.error).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 429,
        statusText: ERROR_ENUM.tooManyRequest,
        message,
        data: null,
        errorType: 'UserError'
      })
    );
  });

  it.each(['httpStatus', 'statusCode'] as const)(
    'does not trust a third-party %s field',
    (statusField) => {
      const res = createResponse();
      const error = Object.assign(new Error('Upstream failure'), { [statusField]: 404 });

      jsonRes(res, { code: 500, error });

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 500 }));
    }
  );
});

describe('getSseErrorResponse logging', () => {
  beforeEach(() => {
    logger.info.mockClear();
    logger.error.mockClear();
  });

  it('keeps UserError out of error-level otel logs', () => {
    const error = new UserError('Invalid stream input');

    const response = getSseErrorResponse(error);

    expect(JSON.parse(response.data)).toEqual({ message: 'Invalid stream input' });
    expect(logger.info).toHaveBeenCalledWith('Request error', {
      url: undefined,
      message: 'Invalid stream input'
    });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('keeps unexpected SSE failures at error level', () => {
    const error = new Error('Unexpected stream failure');

    const response = getSseErrorResponse(error);

    expect(JSON.parse(response.data)).toEqual({ message: 'Unexpected stream failure' });
    expect(logger.error).toHaveBeenCalledWith('System unexpected error', {
      url: undefined,
      message: 'Unexpected stream failure',
      error
    });
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('keeps specified SSE error fields including httpStatus consistent without clearing newer session cookies', () => {
    const authError = new UserError(ERROR_ENUM.unAuthorization);
    const authResponse = getSseErrorResponse(authError);
    const authRes = createMockJsonResponse();
    jsonRes(authRes, { error: authError });

    expect(JSON.parse(authResponse.data)).toEqual(ERROR_RESPONSE[ERROR_ENUM.unAuthorization]);
    expect(authRes.setHeader).not.toHaveBeenCalledWith('Set-Cookie', expect.anything());
    expect(logger.error).not.toHaveBeenCalled();

    const initError = new UserError(SandboxErrEnum.agentSandboxInitializing);
    const initPayload = JSON.parse(getSseErrorResponse(initError).data);

    expect(initPayload).toEqual({
      code: 511001,
      statusText: SandboxErrEnum.agentSandboxInitializing,
      message: ERROR_RESPONSE[SandboxErrEnum.agentSandboxInitializing].message,
      data: null,
      httpStatus: 409
    });
  });
});

describe('Provider error response messages', () => {
  it.each([
    { data: { message: 'hourly quota exhausted' }, expected: 'hourly quota exhausted' },
    { data: { msg: '飞书 Token 已过期' }, expected: '飞书 Token 已过期' },
    { data: { errmsg: 'access denied' }, expected: 'access denied' },
    { data: { error: { message: '具体权限缺失' } }, expected: '具体权限缺失' },
    { data: 'upstream text error', expected: 'upstream text error' },
    { data: { message: ' ' }, expected: 'Request failed with status code 429' },
    { data: { message: { unexpected: 'object' } }, expected: 'Request failed with status code 429' }
  ])('JSON 和 SSE 保留响应体原因：$expected', ({ data, expected }) => {
    const error = {
      message: 'Request failed with status code 429',
      response: { status: 429, statusText: 'Too Many Requests', data }
    };
    const res = createMockJsonResponse();
    jsonRes(res, { code: 500, error });
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 500, message: expected, data: null })
    );
    expect(res.setHeader).not.toHaveBeenCalledWith('Set-Cookie', expect.anything());
    expect(JSON.parse(getSseErrorResponse(error).data).message).toBe(expected);
  });

  it('上游原因仍经过统一脱敏，不返回请求配置', () => {
    const res = createMockJsonResponse();
    jsonRes(res, {
      code: 500,
      error: {
        response: { data: { msg: 'request https://private.example/path failed' } },
        config: { headers: { Authorization: 'secret' } }
      }
    });
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'request https://xxx failed' })
    );
    expect(JSON.stringify(vi.mocked(res.json).mock.calls)).not.toContain('secret');
  });
});

describe('SSE stream resume mirror', () => {
  it('keeps mirroring events after the original HTTP response is closed', async () => {
    const { createSseStreamContext } = await import('../../../common/response/sse');
    const response = Object.assign(new EventEmitter(), {
      closed: true,
      destroyed: true,
      writableEnded: false,
      headersSent: true,
      setHeader: vi.fn(),
      write: vi.fn(),
      end: vi.fn()
    });
    const mirroredEvents: string[] = [];
    const flushMirror = vi.fn(async () => undefined);
    const context = createSseStreamContext({
      res: response as any,
      streamResumeMirror: {
        enqueueRaw: (event) => {
          mirroredEvents.push(event);
        },
        flush: flushMirror,
        shrinkTTLAfterComplete: vi.fn(async () => undefined)
      }
    });

    context.write({ event: 'answer', data: 'continued output' });
    context.write({ event: 'done', data: '[DONE]' });
    await context.flushResume();

    expect(mirroredEvents).toEqual([
      'event: answer\ndata: continued output\n\n',
      'event: done\ndata: [DONE]\n\n'
    ]);
    expect(flushMirror).toHaveBeenCalledTimes(1);
    expect(response.write).not.toHaveBeenCalled();
  });
});

describe('SSE error response profiling', () => {
  beforeEach(() => {
    profilingMocks.markProfileError.mockClear();
  });

  it('marks the request profile as failed when building an SSE error payload', () => {
    const error = new Error('auth failed');

    const response = getSseErrorResponse(error);

    // 响应载荷保持原样，只是同时把请求标记为失败
    expect(response.event).toBe('error');
    expect(profilingMocks.markProfileError).toHaveBeenCalledWith(error);
  });

  it('marks the request profile as failed when a direct error event is written', () => {
    const res = { write: vi.fn(() => true) };

    responseWrite({ res: res as any, event: 'error', data: '{"message":"node failed"}' });
    expect(profilingMocks.markProfileError).toHaveBeenCalledWith('{"message":"node failed"}');

    profilingMocks.markProfileError.mockClear();
    responseWrite({ res: res as any, event: 'answer', data: 'content' });
    expect(profilingMocks.markProfileError).not.toHaveBeenCalled();
  });

  it('marks the request profile as failed when sseErrRes writes an SSE error', () => {
    const error = new Error('auth failed');
    const res = { write: vi.fn(() => true) };

    sseErrRes(res as any, error);

    expect(res.write).toHaveBeenCalled();
    expect(profilingMocks.markProfileError).toHaveBeenCalledWith(error);
  });

  it('sets SSE headers before writing when headers have not been sent and skips them once sent', () => {
    const { res: unsent } = createNextHttpContext();
    const unsentSetHeader = vi.spyOn(unsent, 'setHeader');
    const unsentWrite = vi.spyOn(unsent, 'write').mockReturnValue(true);

    sseErrRes(unsent, 'session_access_expired');
    expect(unsentSetHeader).toHaveBeenCalledWith('Content-Type', 'text/event-stream;charset=utf-8');
    expect(unsentSetHeader).toHaveBeenCalledWith('Cache-Control', 'no-cache, no-transform');
    expect(unsent.getHeader('Content-Type')).toBe('text/event-stream;charset=utf-8');
    expect(unsent.getHeader('Cache-Control')).toBe('no-cache, no-transform');
    expect(unsentWrite).toHaveBeenCalledWith(expect.stringContaining('session_access_expired'));

    const { res: sent } = createNextHttpContext();
    sent.flushHeaders();
    expect(sent.headersSent).toBe(true);
    const sentSetHeader = vi.spyOn(sent, 'setHeader');
    const sentWrite = vi.spyOn(sent, 'write').mockReturnValue(true);

    sseErrRes(sent, 'session_access_expired');
    expect(sentSetHeader).not.toHaveBeenCalled();
    expect(sentWrite).toHaveBeenCalledWith(expect.stringContaining('session_access_expired'));
  });
});
