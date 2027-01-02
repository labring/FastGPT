import { describe, expect, it, vi } from 'vitest';
import OpenAI from '@fastgpt/global/core/ai';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';
import { getErrText, UserError } from '@fastgpt/global/common/error/utils';
import { isNonRetryableModelError } from '@fastgpt/global/common/error/model';
import { PRIVATE_URL_TEXT } from '@fastgpt/service/common/system/utils';
import {
  createEmptyInputEmbeddingError,
  createInvalidResponseEmbeddingError,
  EmbeddingRequestError,
  inspectEmbeddingFailure,
  isEmbeddingRequestError,
  normalizeEmbeddingError
} from '@fastgpt/service/core/ai/embedding/error';
import {
  classifyModelUpstreamError,
  getModelRetryDirective,
  isFixedUpstreamModelError,
  isModelRequestError
} from '@fastgpt/service/core/ai/error';

vi.unmock('@fastgpt/service/common/response');
const { processError } = await import('@fastgpt/service/common/response');

const makeApiError = ({
  status,
  message,
  code,
  type,
  param
}: {
  status?: number;
  message: string;
  code?: string;
  type?: string;
  param?: string;
}) =>
  Object.assign(new Error(status !== undefined ? `${status} ${message}` : message), {
    status,
    code,
    type,
    ...(param !== undefined ? { param } : {}),
    error: {
      message,
      ...(code !== undefined ? { code } : {}),
      ...(type !== undefined ? { type } : {}),
      ...(param !== undefined ? { param } : {})
    }
  });

describe('classifyModelUpstreamError & normalizeEmbeddingError', () => {
  describe('real production error signatures', () => {
    it('hides internal aiproxy postgres details behind serviceUnavailable (retryable)', () => {
      const raw = makeApiError({
        status: 500,
        type: 'aiproxy_error',
        message:
          'failed to get group: failed to connect to `user=postgres database=aiproxy`: dial tcp 10.96.188.19:5432 (aiproxy-new-postgresql.ns-bjwgfnik.svc): connect: operation not permitted'
      });

      const classified = classifyModelUpstreamError(raw);
      expect(classified).toMatchObject({
        category: 'upstreamUnavailable',
        retryable: true,
        errorCode: ModelErrEnum.serviceUnavailable,
        upstreamStatus: 500,
        upstreamType: 'aiproxy_error'
      });

      const normalized = normalizeEmbeddingError(raw);
      expect(isEmbeddingRequestError(normalized)).toBe(true);
      expect(isNonRetryableModelError(normalized)).toBe(false);
      expect(getErrText(normalized)).toBe('common:code_error.model_error.service_unavailable');
      expect(getErrText(normalized)).not.toContain('postgres');
      expect(getErrText(normalized)).not.toContain('10.96.188.19');
      expect(processError({ error: normalized })).toMatchObject({
        statusText: ModelErrEnum.serviceUnavailable,
        httpStatus: 503,
        message: 'common:code_error.model_error.service_unavailable'
      });
    });

    it('does not misclassify 500 database auth failure text as client authFailed', () => {
      const raw = makeApiError({
        status: 500,
        type: 'aiproxy_error',
        message: 'FATAL: password authentication failed for user "postgres"'
      });

      expect(classifyModelUpstreamError(raw)).toMatchObject({
        category: 'upstreamUnavailable',
        retryable: true,
        errorCode: ModelErrEnum.serviceUnavailable
      });
    });

    it('classifies 429 bad response status code as retryable rateLimited', () => {
      const raw = makeApiError({
        status: 429,
        code: 'bad_response',
        type: 'upstream_error',
        message: 'bad response status code 429'
      });

      const normalized = normalizeEmbeddingError(raw);
      expect(classifyModelUpstreamError(raw)).toMatchObject({
        category: 'rateLimited',
        retryable: true,
        errorCode: ModelErrEnum.rateLimited
      });
      expect(getErrText(normalized)).toBe('common:code_error.model_error.rate_limited');
      expect(processError({ error: normalized }).httpStatus).toBe(429);
    });

    it('classifies HTTP 400 wrapped service_unavailable as retryable upstreamUnavailable rather than invalidRequest', () => {
      const raw = makeApiError({
        status: 400,
        code: 'service_unavailable',
        type: 'upstream_error',
        message: 'upstream temporary failure'
      });

      const classified = classifyModelUpstreamError(raw);
      expect(classified).toMatchObject({
        category: 'upstreamUnavailable',
        retryable: true,
        errorCode: ModelErrEnum.serviceUnavailable
      });

      const normalized = normalizeEmbeddingError(raw);
      expect(isNonRetryableModelError(normalized)).toBe(false);
      expect(getErrText(normalized)).toBe('common:code_error.model_error.service_unavailable');
    });

    it('keeps generic HTTP 400 BadRequest with upstream_error type as non-retryable invalidRequest', () => {
      const raw = makeApiError({
        status: 400,
        code: 'BadRequest',
        type: 'upstream_error',
        message: 'dimensions must be <= 1024'
      });

      expect(classifyModelUpstreamError(raw)).toMatchObject({
        category: 'invalidRequest',
        retryable: false,
        errorCode: ModelErrEnum.invalidRequest
      });
    });

    it.each([
      'overloaded',
      'rate_limit',
      'unauthorized',
      'insufficient_quota',
      'failed to download image: 500',
      'Error while downloading: https://example.com/a.png, status code: 403'
    ])(
      'keeps HTTP 400 invalid_request_error non-retryable when parameter value echoes %s',
      (echoedValue) => {
        const raw = makeApiError({
          status: 400,
          code: 'invalid_value',
          type: 'invalid_request_error',
          message: `Unsupported value: '${echoedValue}' for 'encoding_format'.`
        });

        const classified = classifyModelUpstreamError(raw);
        expect(classified).toMatchObject({
          category: 'invalidRequest',
          retryable: false,
          errorCode: ModelErrEnum.invalidRequest
        });

        const normalized = normalizeEmbeddingError(raw);
        expect(isNonRetryableModelError(normalized)).toBe(true);
        expect(getErrText(normalized)).toBe('common:code_error.model_error.invalid_request');
      }
    );

    it('parses x-should-retry, retry-after-ms, and Retry-After seconds/date', () => {
      expect(
        getModelRetryDirective({ headers: new Headers({ 'x-should-retry': 'false' }) })
      ).toEqual({ allowsRequestRetry: false });

      expect(
        getModelRetryDirective({
          headers: new Headers({ 'x-should-retry': 'false', 'retry-after': '180' })
        })
      ).toEqual({ allowsRequestRetry: false, retryAfterMs: 180_000 });

      expect(
        getModelRetryDirective({ headers: new Headers({ 'retry-after-ms': '1500' }) })
      ).toEqual({ allowsRequestRetry: true, retryAfterMs: 1500 });

      expect(getModelRetryDirective({ headers: new Headers({ 'retry-after': '2' }) })).toEqual({
        allowsRequestRetry: true,
        retryAfterMs: 2000
      });

      const futureDate = new Date(Date.now() + 2500).toUTCString();
      const dateDirective = getModelRetryDirective({
        headers: { 'Retry-After': futureDate }
      });
      expect(dateDirective.allowsRequestRetry).toBe(true);
      expect(dateDirective.retryAfterMs).toBeGreaterThanOrEqual(0);
      expect(dateDirective.retryAfterMs).toBeLessThanOrEqual(4000);

      expect(getModelRetryDirective({ headers: new Headers({ 'retry-after': '60' }) })).toEqual({
        allowsRequestRetry: true,
        retryAfterMs: 60_000
      });
    });

    it('classifies HTTP 400 transient image download 500 failure as retryable and hides signed file URL', () => {
      const raw = makeApiError({
        status: 400,
        code: 'BadRequest',
        type: 'upstream_error',
        message:
          "Failed to download images: 500, message='Internal Server Error', url='https://cloud.fastgpt.cn/api/system/file/d/404/secret-token'"
      });

      const classified = classifyModelUpstreamError(raw);
      expect(classified).toMatchObject({
        category: 'imageDownloadFailed',
        retryable: true,
        errorCode: ModelErrEnum.imageDownloadFailed
      });

      const normalized = normalizeEmbeddingError(raw);
      expect(getErrText(normalized)).toBe('common:code_error.model_error.image_download_failed');
      expect(getErrText(normalized)).not.toContain('secret-token');
    });

    it.each([
      "Failed to download images: 404, message='Not Found', url='https://example.com/500/a.png'",
      "Failed to download images: 401, message='Unauthorized', url='https://example.com/a.png'",
      "Failed to download images: 403, message='Forbidden', url='https://example.com/a.png'",
      'Error while downloading: https://www.maptive.com/wp-content/uploads/2016/03/Screen-Shot-2016-02-29-at-11.32.42-PM-1024x483.png, status code: 403 Request id: 021796971949368014068356f17e9165d8c1063ce78244a13218b',
      'Error while downloading: https://example.com/500/img.png, status code: 403 Request id: req-500-abc',
      'Error while downloading https://example.com/missing.png, status code: 404',
      '下载图片失败: 403 Forbidden'
    ])(
      'classifies permanent image download error (%s) as non-retryable imageDownloadFailed',
      (message) => {
        const raw = makeApiError({
          status: 400,
          code: 'InvalidParameter',
          type: 'BadRequest',
          param: 'image_url',
          message
        });

        const classified = classifyModelUpstreamError(raw);
        expect(classified).toMatchObject({
          category: 'imageDownloadFailed',
          retryable: false,
          errorCode: ModelErrEnum.imageDownloadFailed
        });
        expect(isFixedUpstreamModelError(classified)).toBe(true);

        const normalized = normalizeEmbeddingError(raw);
        expect(isNonRetryableModelError(normalized)).toBe(true);
        expect(getErrText(normalized)).toBe('common:code_error.model_error.image_download_failed');
      }
    );

    it.each([
      {
        name: 'Volcengine download 500 error',
        error: makeApiError({
          status: 400,
          code: 'InvalidParameter',
          type: 'BadRequest',
          param: 'image_url',
          message:
            'Error while downloading: https://example.com/403/img.png, status code: 500 Request id: req-403-xyz'
        })
      },
      {
        name: 'Volcengine download 408 timeout status',
        error: makeApiError({
          status: 400,
          code: 'InvalidParameter',
          type: 'BadRequest',
          param: 'image_url',
          message: 'Error while downloading: https://example.com/img.png, status code: 408'
        })
      },
      {
        name: 'OpenAI Timeout while downloading URL',
        error: makeApiError({
          status: 400,
          code: 'invalid_image_url',
          type: 'invalid_request_error',
          message: 'Timeout while downloading https://example.com/img.png.'
        })
      },
      {
        name: 'OpenAI Error while downloading URL without status code',
        error: makeApiError({
          status: 400,
          code: 'invalid_image_url',
          type: 'invalid_request_error',
          message: 'Error while downloading https://example.com/img.png.'
        })
      },
      {
        name: 'DashScope media resource download timeout',
        error: makeApiError({
          status: 400,
          code: 'InvalidParameter',
          type: 'invalid_request_error',
          message:
            '<400> InternalError.Algo.InvalidParameter: Download the media resource timed out'
        })
      },
      {
        name: 'Chinese image download timeout',
        error: makeApiError({
          status: 400,
          code: 'InvalidParameter',
          message: '图片下载超时'
        })
      }
    ])('classifies transient $name as retryable imageDownloadFailed', ({ error }) => {
      const classified = classifyModelUpstreamError(error);
      expect(classified).toMatchObject({
        category: 'imageDownloadFailed',
        retryable: true,
        errorCode: ModelErrEnum.imageDownloadFailed
      });
      expect(isFixedUpstreamModelError(classified)).toBe(false);
    });

    it('classifies image_url param download error without explicit URL and invalid_image_url code', () => {
      const redactedParamError = makeApiError({
        status: 400,
        code: 'InvalidParameter',
        type: 'BadRequest',
        param: 'image_url',
        message: 'Error while downloading: [redacted], status code: 403'
      });
      expect(classifyModelUpstreamError(redactedParamError)).toMatchObject({
        category: 'imageDownloadFailed',
        retryable: false,
        errorCode: ModelErrEnum.imageDownloadFailed
      });

      const invalidImageUrlCodeError = makeApiError({
        status: 400,
        code: 'invalid_image_url',
        type: 'invalid_request_error',
        message: 'Invalid image URL'
      });
      expect(classifyModelUpstreamError(invalidImageUrlCodeError)).toMatchObject({
        category: 'imageDownloadFailed',
        retryable: false,
        errorCode: ModelErrEnum.imageDownloadFailed
      });
    });

    it('recognizes aborted requests without wrapping them', () => {
      const sdkAbort = new OpenAI.APIUserAbortError();
      const plainAbort = new Error('Request was aborted.');
      const controller = new AbortController();
      controller.abort();

      for (const err of [sdkAbort, plainAbort]) {
        expect(classifyModelUpstreamError(err)).toMatchObject({
          category: 'aborted',
          retryable: false
        });
        expect(normalizeEmbeddingError(err)).toBe(err);
      }

      const canceled = new Error('any');
      expect(classifyModelUpstreamError(canceled, { signal: controller.signal })).toMatchObject({
        category: 'aborted',
        retryable: false
      });
      expect(normalizeEmbeddingError(canceled, { signal: controller.signal })).toBe(canceled);
    });
  });

  describe('deterministic non-retryable errors', () => {
    it.each([
      {
        name: 'no available channel (404 relay)',
        error: makeApiError({
          status: 404,
          message: 'no available channel for model text-embedding-3'
        }),
        category: 'noAvailableChannel',
        errorCode: ModelErrEnum.noAvailableChannel,
        httpStatus: 404
      },
      {
        name: 'auth failed (401)',
        error: makeApiError({
          status: 401,
          code: 'invalid_api_key',
          message: 'Incorrect API key provided: sk-123'
        }),
        category: 'authFailed',
        errorCode: ModelErrEnum.authFailed,
        httpStatus: 502
      },
      {
        name: 'quota exceeded on HTTP 429',
        error: makeApiError({
          status: 429,
          code: 'insufficient_quota',
          message: 'You exceeded your current quota, please check your plan and billing details.'
        }),
        category: 'quotaExceeded',
        errorCode: ModelErrEnum.upstreamQuotaExceeded,
        httpStatus: 502
      },
      {
        name: 'quota exceeded on HTTP 402',
        error: makeApiError({ status: 402, message: 'Insufficient Balance' }),
        category: 'quotaExceeded',
        errorCode: ModelErrEnum.upstreamQuotaExceeded,
        httpStatus: 502
      },
      {
        name: 'permission denied (403)',
        error: makeApiError({ status: 403, message: 'Access denied for this model' }),
        category: 'permissionDenied',
        errorCode: ModelErrEnum.permissionDenied,
        httpStatus: 502
      },
      {
        name: 'model not found (404)',
        error: makeApiError({
          status: 404,
          code: 'model_not_found',
          message: 'The model foo does not exist'
        }),
        category: 'modelNotFound',
        errorCode: ModelErrEnum.modelNotFound,
        httpStatus: 502
      },
      {
        name: 'content moderation (400 data_inspection_failed)',
        error: makeApiError({
          status: 400,
          code: 'data_inspection_failed',
          message: 'Input data may contain inappropriate content.'
        }),
        category: 'contentModeration',
        errorCode: ModelErrEnum.contentBlocked,
        httpStatus: 400
      },
      {
        name: 'input too long (400 context length)',
        error: makeApiError({
          status: 400,
          code: 'context_length_exceeded',
          message: "This model's maximum context length is 8192 tokens"
        }),
        category: 'inputTooLong',
        errorCode: ModelErrEnum.inputTooLong,
        httpStatus: 400
      },
      {
        name: 'input too long (413)',
        error: makeApiError({ status: 413, message: 'Request Entity Too Large' }),
        category: 'inputTooLong',
        errorCode: ModelErrEnum.inputTooLong,
        httpStatus: 400
      },
      {
        name: 'invalid / unsupported image format',
        error: makeApiError({ status: 400, message: 'Unsupported image format: image/bmp' }),
        category: 'invalidImage',
        errorCode: ModelErrEnum.invalidImage,
        httpStatus: 400
      },
      {
        name: 'generic 400 invalid request',
        error: makeApiError({
          status: 400,
          type: 'invalid_request_error',
          message: 'dimensions must be <= 1024'
        }),
        category: 'invalidRequest',
        errorCode: ModelErrEnum.invalidRequest,
        httpStatus: 400
      },
      {
        name: 'private endpoint blocked inside APIConnectionError cause',
        error: new OpenAI.APIConnectionError({ cause: new Error(PRIVATE_URL_TEXT) }),
        category: 'privateUrl',
        errorCode: ModelErrEnum.privateEndpointBlocked,
        httpStatus: 400
      }
    ])(
      'classifies $name as non-retryable and maps to explicit i18n prompt',
      ({ error, category, errorCode, httpStatus }) => {
        const classified = classifyModelUpstreamError(error);
        expect(classified).toMatchObject({
          category,
          retryable: false,
          errorCode
        });

        const normalized = normalizeEmbeddingError(error);
        expect(normalized).toBeInstanceOf(EmbeddingRequestError);
        expect((normalized as EmbeddingRequestError).cause).toBe(error);
        expect(isNonRetryableModelError(normalized)).toBe(true);
        expect(getErrText(normalized)).toBe(ERROR_RESPONSE[errorCode].message);
        expect(processError({ error: normalized })).toMatchObject({
          statusText: errorCode,
          httpStatus,
          message: ERROR_RESPONSE[errorCode].message
        });
      }
    );

    it('preserves model config UserError identity while marking non-retryable', () => {
      const configErr = new UserError(ModelErrEnum.unExist);
      expect(classifyModelUpstreamError(configErr)).toMatchObject({
        category: 'modelConfig',
        retryable: false,
        errorCode: ModelErrEnum.unExist
      });
      expect(normalizeEmbeddingError(configErr)).toBe(configErr);
    });

    it('creates non-retryable empty input error with localized key', () => {
      const err = createEmptyInputEmbeddingError();
      expect(classifyModelUpstreamError(err)).toMatchObject({
        category: 'emptyInput',
        retryable: false,
        errorCode: ModelErrEnum.embeddingEmptyInput
      });
      expect(getErrText(err)).toBe('common:code_error.model_error.embedding_empty_input');
    });
  });

  describe('transient retryable errors & fallback', () => {
    it.each([
      {
        name: 'SDK timeout error',
        error: new OpenAI.APIConnectionTimeoutError(),
        category: 'timeout',
        errorCode: ModelErrEnum.requestTimeout
      },
      {
        name: 'HTTP 504 gateway timeout',
        error: makeApiError({ status: 504, message: 'Gateway Timeout' }),
        category: 'timeout',
        errorCode: ModelErrEnum.requestTimeout
      },
      {
        name: 'HTTP 400 wrapped gateway_timeout code',
        error: makeApiError({
          status: 400,
          code: 'gateway_timeout',
          type: 'upstream_error',
          message: 'upstream gateway timed out'
        }),
        category: 'timeout',
        errorCode: ModelErrEnum.requestTimeout
      },
      {
        name: 'nested cause UND_ERR_CONNECT_TIMEOUT',
        error: new OpenAI.APIConnectionError({
          cause: Object.assign(new TypeError('fetch failed'), {
            cause: Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' })
          })
        }),
        category: 'timeout',
        errorCode: ModelErrEnum.requestTimeout
      },
      {
        name: 'HTTP 502 HTML gateway error',
        error: makeApiError({ status: 502, message: '<html><body>502 Bad Gateway</body></html>' }),
        category: 'upstreamUnavailable',
        errorCode: ModelErrEnum.serviceUnavailable
      },
      {
        name: 'HTTP 409 conflict',
        error: makeApiError({ status: 409, message: 'Conflict' }),
        category: 'upstreamUnavailable',
        errorCode: ModelErrEnum.serviceUnavailable
      },
      {
        name: 'nested cause ECONNRESET',
        error: new OpenAI.APIConnectionError({
          cause: Object.assign(new TypeError('fetch failed'), {
            cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
          })
        }),
        category: 'networkError',
        errorCode: ModelErrEnum.networkError
      },
      {
        name: 'invalid response (empty embedding)',
        error: createInvalidResponseEmbeddingError(new Error('empty data')),
        category: 'invalidResponse',
        errorCode: ModelErrEnum.invalidResponse
      },
      {
        name: 'truncated/malformed JSON SyntaxError',
        error: new SyntaxError('Unexpected end of JSON input'),
        category: 'invalidResponse',
        errorCode: ModelErrEnum.invalidResponse
      }
    ])('classifies $name as retryable with clean message', ({ error, category, errorCode }) => {
      const classified = classifyModelUpstreamError(error);
      expect(classified).toMatchObject({
        category,
        retryable: true,
        errorCode
      });

      const normalized = normalizeEmbeddingError(error);
      expect(isNonRetryableModelError(normalized)).toBe(false);
      expect(getErrText(normalized)).toBe(ERROR_RESPONSE[errorCode].message);
    });

    it('falls back to original error for truly unclassified errors and guards cyclic cause chains', () => {
      const cyclic: Error & { cause?: unknown } = new Error('unexpected local error');
      cyclic.cause = cyclic;

      expect(classifyModelUpstreamError(cyclic)).toMatchObject({
        category: 'unknown',
        retryable: true
      });
      expect(normalizeEmbeddingError(cyclic)).toBe(cyclic);
    });

    it('is idempotent when normalizing an already normalized EmbeddingRequestError', () => {
      const raw = makeApiError({ status: 401, message: 'Incorrect API key' });
      const once = normalizeEmbeddingError(raw);
      const twice = normalizeEmbeddingError(once);
      expect(twice).toBe(once);
    });

    it.each([
      {
        code: 'Arrearage',
        message: 'Access denied, please make sure your account is in good standing.',
        category: 'quotaExceeded',
        retryable: false,
        errorCode: ModelErrEnum.upstreamQuotaExceeded
      },
      {
        code: 'DataInspectionFailed',
        message: 'Input rejected by policy.',
        category: 'contentModeration',
        retryable: false,
        errorCode: ModelErrEnum.contentBlocked
      },
      {
        code: 'InvalidApiKey',
        message: 'Credential rejected.',
        category: 'authFailed',
        retryable: false,
        errorCode: ModelErrEnum.authFailed
      },
      {
        code: 'InvalidParameter',
        message: 'Failed to download image: 500 Internal Server Error',
        category: 'imageDownloadFailed',
        retryable: true,
        errorCode: ModelErrEnum.imageDownloadFailed
      }
    ])(
      'normalizes PascalCase provider error code $code properly',
      ({ code, message, category, retryable, errorCode }) => {
        const raw = makeApiError({ status: 400, code, message });
        expect(classifyModelUpstreamError(raw)).toMatchObject({
          category,
          retryable,
          errorCode
        });
      }
    );
    it.each([429, 403])(
      'keeps HTTP %d generic invalid_request_error quota message deterministic as quotaExceeded',
      (status) => {
        const raw = makeApiError({
          status,
          type: 'invalid_request_error',
          message: 'You exceeded your current quota, please check your plan and billing details.'
        });

        expect(classifyModelUpstreamError(raw)).toMatchObject({
          category: 'quotaExceeded',
          retryable: false,
          errorCode: ModelErrEnum.upstreamQuotaExceeded
        });
      }
    );

    it.each([
      { status: undefined, echoedValue: 'rate_limit' },
      { status: 200, echoedValue: 'rate_limit' },
      { status: undefined, echoedValue: 'request timed out' },
      { status: 200, echoedValue: 'request timed out' },
      { status: undefined, echoedValue: 'failed to download image: 500' },
      { status: 400, echoedValue: 'failed to download image: 500' }
    ])(
      'keeps status=$status structured invalid_request_error echoing "$echoedValue" deterministic as invalidRequest',
      ({ status, echoedValue }) => {
        const raw = {
          ...(status !== undefined ? { status } : {}),
          type: 'invalid_request_error',
          message: `Unsupported value: '${echoedValue}' for 'encoding_format'.`
        };

        expect(classifyModelUpstreamError(raw)).toMatchObject({
          category: 'invalidRequest',
          retryable: false,
          errorCode: ModelErrEnum.invalidRequest
        });
      }
    );

    it('classifies HTTP 400 with type: gateway_timeout and no code as retryable timeout', () => {
      const raw = makeApiError({
        status: 400,
        type: 'gateway_timeout',
        message: 'Upstream did not respond in time.'
      });

      expect(classifyModelUpstreamError(raw)).toMatchObject({
        category: 'timeout',
        retryable: true,
        errorCode: ModelErrEnum.requestTimeout
      });
    });

    it('keeps stateless generic invalid_request_error with complete "Request timed out." message retryable as timeout', () => {
      const raw = {
        type: 'invalid_request_error',
        message: 'Request timed out.'
      };

      expect(classifyModelUpstreamError(raw)).toMatchObject({
        category: 'timeout',
        retryable: true,
        errorCode: ModelErrEnum.requestTimeout
      });
    });

    it.each([
      {
        name: 'HTTP 403 Cloudflare HTML',
        status: 403,
        message:
          '<html><head><title>403 Forbidden</title></head><body>Attention Required! | Cloudflare</body></html>',
        category: 'permissionDenied',
        retryable: false,
        errorCode: ModelErrEnum.permissionDenied
      },
      {
        name: 'HTTP 413 Nginx HTML',
        status: 413,
        message:
          '<html><head><title>413 Request Entity Too Large</title></head><body>nginx</body></html>',
        category: 'inputTooLong',
        retryable: false,
        errorCode: ModelErrEnum.inputTooLong
      },
      {
        name: 'HTTP 404 Nginx HTML',
        status: 404,
        message: '<html><head><title>404 Not Found</title></head><body>nginx</body></html>',
        category: 'modelNotFound',
        retryable: false,
        errorCode: ModelErrEnum.modelNotFound
      },
      {
        name: 'HTTP 500 empty body',
        status: 500,
        message: '',
        category: 'upstreamUnavailable',
        retryable: true,
        errorCode: ModelErrEnum.serviceUnavailable
      }
    ])(
      'hides raw HTML/empty upstream payload on $name',
      ({ status, message, category, retryable, errorCode }) => {
        const raw = makeApiError({ status, message });
        expect(classifyModelUpstreamError(raw)).toMatchObject({
          category,
          retryable,
          errorCode
        });
        const normalized = normalizeEmbeddingError(raw);
        expect(getErrText(normalized)).toBe(ERROR_RESPONSE[errorCode].message);
      }
    );

    it.each([
      {
        name: 'image_url_unsafe content moderation',
        status: 400,
        code: 'image_url_unsafe',
        type: 'unsafe_request',
        message: 'the content of image_url.url field is unsafe',
        category: 'contentModeration',
        retryable: false,
        errorCode: ModelErrEnum.contentBlocked
      },
      {
        name: 'DashScope DataInspectionFailed',
        status: 400,
        code: 'data_inspection_failed',
        type: 'data_inspection_failed',
        message:
          '<400> InternalError.Algo.DataInspectionFailed: Input text data may contain inappropriate content.',
        category: 'contentModeration',
        retryable: false,
        errorCode: ModelErrEnum.contentBlocked
      },
      {
        name: 'multimodal download failure',
        status: 400,
        code: 'invalid_parameter_error',
        type: 'invalid_request_error',
        message: '<400> InternalError.Algo.InvalidParameter: Failed to download multimodal content',
        category: 'imageDownloadFailed',
        retryable: false,
        errorCode: ModelErrEnum.imageDownloadFailed
      },
      {
        name: 'fetch object failed',
        status: 400,
        code: 'invalid_argument',
        type: 'invalid_request_error',
        message: 'fetch object failed',
        category: 'imageDownloadFailed',
        retryable: false,
        errorCode: ModelErrEnum.imageDownloadFailed
      },
      {
        name: 'tongyi-embedding-vision-plus Failed to process image',
        status: 400,
        code: 'BadRequest',
        type: 'upstream_error',
        message: 'get feature error: Failed to process image',
        category: 'invalidImage',
        retryable: false,
        errorCode: ModelErrEnum.invalidImage
      },
      {
        name: 'invalid base64 url',
        status: 400,
        code: 'invalid_argument',
        type: 'invalid_request_error',
        message: 'invalid base64 url',
        category: 'invalidImage',
        retryable: false,
        errorCode: ModelErrEnum.invalidImage
      },
      {
        name: 'DashScope image length and width restriction',
        status: 400,
        code: 'InvalidParameter',
        type: 'invalid_request_error',
        message:
          '<400> InternalError.Algo.InvalidParameter: The image length and width do not meet the model restrictions. [height:1 or width:1 must be larger than 10]',
        category: 'invalidImage',
        retryable: false,
        errorCode: ModelErrEnum.invalidImage
      },
      {
        name: 'Chinese image dimension limit exceeded',
        status: 400,
        code: 'InvalidParameter',
        type: 'invalid_request_error',
        message: '图片尺寸超过最大限制',
        category: 'invalidImage',
        retryable: false,
        errorCode: ModelErrEnum.invalidImage
      },
      {
        name: 'vision image patch limit exceeded with resize guidance',
        status: 400,
        code: 'invalid_value',
        type: 'invalid_request_error',
        param: 'input',
        message:
          'The image you provided requires 101232 patches after processing, exceeding the limit of 30000. Please resize the image and try again.',
        category: 'invalidImage',
        retryable: false,
        errorCode: ModelErrEnum.invalidImage,
        fixedUpstream: true
      },
      {
        name: 'vision image patch limit exceeded without resize guidance',
        status: 400,
        code: 'invalid_value',
        type: 'invalid_request_error',
        param: 'input',
        message:
          'The image you provided requires 101232 patches after processing, exceeding the limit of 30000.',
        category: 'invalidImage',
        retryable: false,
        errorCode: ModelErrEnum.invalidImage,
        fixedUpstream: true
      },
      {
        name: 'InvalidParameter.OversizeImage with size of the input image message',
        status: 400,
        code: 'InvalidParameter.OversizeImage',
        type: 'invalid_request_error',
        message: 'The size of the input image exceeds the maximum limit.',
        category: 'invalidImage',
        retryable: false,
        errorCode: ModelErrEnum.invalidImage,
        fixedUpstream: true
      },
      {
        name: 'InvalidParameter.OversizeImage structured code without image wording in message',
        status: 400,
        code: 'InvalidParameter.OversizeImage',
        type: 'invalid_request_error',
        message: 'Request rejected by upstream model.',
        category: 'invalidImage',
        retryable: false,
        errorCode: ModelErrEnum.invalidImage,
        fixedUpstream: true
      },
      {
        name: 'size of the input image phrasing with generic code',
        status: 400,
        code: 'InvalidParameter',
        type: 'invalid_request_error',
        message: 'The size of the input image exceeds the maximum limit.',
        category: 'invalidImage',
        retryable: false,
        errorCode: ModelErrEnum.invalidImage,
        fixedUpstream: true
      },
      {
        name: 'non-image patch limit stays invalidRequest',
        status: 400,
        code: 'invalid_value',
        type: 'invalid_request_error',
        param: 'input',
        message:
          'The patch payload requires 101232 patches after processing, exceeding the limit of 30000.',
        category: 'invalidRequest',
        retryable: false,
        errorCode: ModelErrEnum.invalidRequest,
        fixedUpstream: false
      },
      {
        name: 'non-image input array size limit stays invalidRequest',
        status: 400,
        code: 'InvalidParameter',
        type: 'invalid_request_error',
        message: 'The size of the input array exceeds the maximum limit.',
        category: 'invalidRequest',
        retryable: false,
        errorCode: ModelErrEnum.invalidRequest,
        fixedUpstream: false
      },
      {
        name: 'Chinese image patch limit exceeded',
        status: 400,
        code: 'InvalidParameter',
        type: 'invalid_request_error',
        message: '图片切片数超过最大限制',
        category: 'invalidImage',
        retryable: false,
        errorCode: ModelErrEnum.invalidImage,
        fixedUpstream: true
      },
      {
        name: 'context length overflow mentioning image inputs stays inputTooLong',
        status: 400,
        code: 'invalid_request_error',
        type: 'invalid_request_error',
        message:
          "This model's maximum context length is 128000 tokens. However, your messages (including image inputs) resulted in 140000 tokens.",
        category: 'inputTooLong',
        retryable: false,
        errorCode: ModelErrEnum.inputTooLong,
        fixedUpstream: true
      },
      {
        name: 'context length overflow mentioning image patches stays inputTooLong',
        status: 400,
        code: 'invalid_request_error',
        type: 'invalid_request_error',
        message:
          "This model's maximum context length is 128000 tokens. However, your messages (including image patches) resulted in 140000 tokens.",
        category: 'inputTooLong',
        retryable: false,
        errorCode: ModelErrEnum.inputTooLong,
        fixedUpstream: true
      },
      {
        name: 'context length overflow with image patches before exceeded stays inputTooLong',
        status: 400,
        code: 'invalid_request_error',
        type: 'invalid_request_error',
        message:
          'Your messages (including image patches) exceeded the maximum context length of 128000 tokens.',
        category: 'inputTooLong',
        retryable: false,
        errorCode: ModelErrEnum.inputTooLong,
        fixedUpstream: true
      },
      {
        name: 'token count overflow after processing image patches stays inputTooLong',
        status: 400,
        code: 'invalid_request_error',
        type: 'invalid_request_error',
        message: 'After processing image patches, the input token count exceeds the limit.',
        category: 'inputTooLong',
        retryable: false,
        errorCode: ModelErrEnum.inputTooLong,
        fixedUpstream: true
      },
      {
        name: '500 upstream outage mentioning image patches remains retryable unavailable',
        status: 500,
        code: 'internal_error',
        type: 'server_error',
        message: 'Internal error while counting image patches',
        category: 'upstreamUnavailable',
        retryable: true,
        errorCode: ModelErrEnum.serviceUnavailable,
        fixedUpstream: false
      },
      {
        name: 'HTTP 400 wrapped internal_error mentioning image patches remains retryable unavailable',
        status: 400,
        code: 'internal_error',
        type: 'server_error',
        message: 'Internal error while counting image patches',
        category: 'upstreamUnavailable',
        retryable: true,
        errorCode: ModelErrEnum.serviceUnavailable,
        fixedUpstream: false
      },
      {
        name: 'HTTP 400 wrapped internal_error checking image patch limit remains retryable unavailable',
        status: 400,
        code: 'internal_error',
        type: 'server_error',
        message: 'Internal error while checking the image patch limit',
        category: 'upstreamUnavailable',
        retryable: true,
        errorCode: ModelErrEnum.serviceUnavailable,
        fixedUpstream: false
      },
      {
        name: 'HTTP 400 wrapped internal_error failing to resize image remains retryable unavailable',
        status: 400,
        code: 'internal_error',
        type: 'server_error',
        message: 'Internal error: failed to resize the image',
        category: 'upstreamUnavailable',
        retryable: true,
        errorCode: ModelErrEnum.serviceUnavailable,
        fixedUpstream: false
      },
      {
        name: 'HTTP 400 wrapped internal_error mentioning Chinese image patches remains retryable unavailable',
        status: 400,
        code: 'internal_error',
        type: 'server_error',
        message: '计算图片切片时发生内部错误',
        category: 'upstreamUnavailable',
        retryable: true,
        errorCode: ModelErrEnum.serviceUnavailable,
        fixedUpstream: false
      },
      {
        name: 'DashScope corrupted video file',
        status: 400,
        code: 'InvalidParameter',
        type: 'invalid_request_error',
        message: '<400> InternalError.Algo.InvalidParameter: Invalid video file.',
        category: 'invalidMedia',
        retryable: false,
        errorCode: ModelErrEnum.invalidMedia
      },
      {
        name: 'Corrupted audio decode failure',
        status: 400,
        code: 'invalid_request_error',
        type: 'invalid_request_error',
        message: 'Failed to decode audio file',
        category: 'invalidMedia',
        retryable: false,
        errorCode: ModelErrEnum.invalidMedia
      },
      {
        name: '500 upstream outage mentioning video remains retryable unavailable',
        status: 500,
        code: 'internal_error',
        type: 'server_error',
        message: 'Internal server error while processing video',
        category: 'upstreamUnavailable',
        retryable: true,
        errorCode: ModelErrEnum.serviceUnavailable
      },
      {
        name: 'HTTP 415 Unsupported Media Type stays invalidRequest instead of invalidMedia',
        status: 415,
        code: 'unsupported_media_type',
        type: 'invalid_request_error',
        message: 'Unsupported Media Type: expected application/json',
        category: 'invalidRequest',
        retryable: false,
        errorCode: ModelErrEnum.invalidRequest
      },
      {
        name: 'Chinese text length limit exceeded',
        status: 400,
        code: 'InvalidParameter',
        type: 'invalid_request_error',
        message: '文本长度超过最大限制',
        category: 'inputTooLong',
        retryable: false,
        errorCode: ModelErrEnum.inputTooLong
      },
      {
        name: 'VLM invalid_argument inner error',
        status: 400,
        code: 'invalid_argument',
        type: 'invalid_request_error',
        message: 'inner error',
        category: 'invalidRequest',
        retryable: false,
        errorCode: ModelErrEnum.invalidRequest
      }
    ])(
      'classifies production upstream error ($name) into ModelErrEnum',
      ({ status, code, type, param, message, category, retryable, errorCode, fixedUpstream }) => {
        const raw = makeApiError({ status, code, type, param, message });
        const classified = classifyModelUpstreamError(raw);
        expect(classified).toMatchObject({
          category,
          retryable,
          errorCode
        });
        if (fixedUpstream !== undefined) {
          expect(isFixedUpstreamModelError(classified)).toBe(fixedUpstream);
        }

        const normalized = normalizeEmbeddingError(raw);
        expect(getErrText(normalized)).toBe(ERROR_RESPONSE[errorCode].message);
        expect(processError({ error: normalized }).statusText).toBe(errorCode);
      }
    );

    it.each([
      'Internal error while counting image patches',
      'Internal error while checking the image patch limit',
      'Internal error: failed to resize the image'
    ])(
      'preserves embedding and training retry eligibility for HTTP 400 wrapped internal_error (%s)',
      (message) => {
        const raw = makeApiError({
          status: 400,
          code: 'internal_error',
          type: 'server_error',
          message
        });

        const failure = inspectEmbeddingFailure(raw);
        expect(failure.classification).toMatchObject({
          category: 'upstreamUnavailable',
          retryable: true,
          errorCode: ModelErrEnum.serviceUnavailable
        });
        expect(failure.retryDirective).toEqual({ allowsRequestRetry: true });

        const normalized = normalizeEmbeddingError(raw);
        expect(isNonRetryableModelError(normalized)).toBe(false);
      }
    );

    it('rejects retryable transient imageDownloadFailed and invalidRequest in isFixedUpstreamModelError and validates structural guards strictly', () => {
      const transientDownload = classifyModelUpstreamError(
        makeApiError({
          status: 400,
          code: 'BadRequest',
          type: 'upstream_error',
          message: "Failed to download images: 500, message='Internal Server Error'"
        })
      );
      expect(transientDownload.retryable).toBe(true);
      expect(isFixedUpstreamModelError(transientDownload)).toBe(false);

      const invalidArgument = classifyModelUpstreamError(
        makeApiError({
          status: 400,
          code: 'invalid_argument',
          type: 'invalid_request_error',
          message: 'inner error'
        })
      );
      expect(invalidArgument.category).toBe('invalidRequest');
      expect(isFixedUpstreamModelError(invalidArgument)).toBe(false);

      expect(
        isModelRequestError({
          name: 'ModelRequestError',
          message: ModelErrEnum.contentBlocked,
          category: 'contentModeration',
          retryable: false,
          errorCode: ModelErrEnum.contentBlocked,
          upstreamStatus: 400
        })
      ).toBe(true);

      // 字段类型或枚举不合法时不得通过跨 bundle 结构守卫
      expect(
        isModelRequestError({
          name: 'ModelRequestError',
          message: ModelErrEnum.contentBlocked,
          category: 'not-a-valid-category',
          retryable: false
        })
      ).toBe(false);
      expect(
        isModelRequestError({
          name: 'ModelRequestError',
          message: ModelErrEnum.contentBlocked,
          category: 'contentModeration',
          retryable: false,
          errorCode: 'fake_code',
          upstreamStatus: '400'
        })
      ).toBe(false);
    });
  });
});
