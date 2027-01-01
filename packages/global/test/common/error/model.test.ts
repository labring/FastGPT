import { describe, expect, it } from 'vitest';
import {
  getModelErrorRetryable,
  getModelErrorRetryDelayMs,
  isModelConfigError,
  isNonRetryableModelError
} from '../../../common/error/model';
import { CommonErrEnum } from '../../../common/error/code/common';
import modelErrs, { ModelErrEnum } from '../../../common/error/code/model';
import { ERROR_RESPONSE } from '../../../common/error/errorCode';
import { UserError } from '../../../common/error/utils';

describe('isModelConfigError', () => {
  it.each([ModelErrEnum.unExist, ModelErrEnum.unConfigured])(
    'recognizes the model error code %s regardless of display text',
    (code) => {
      expect(isModelConfigError(new UserError(code))).toBe(true);
      expect(isModelConfigError(new UserError(code, 'Model is disabled: Example'))).toBe(true);
    }
  );

  it.each([
    undefined,
    null,
    '',
    ModelErrEnum.unExist,
    new Error('request timeout'),
    new Error(ModelErrEnum.unExist),
    new UserError('unAuth'),
    new UserError('requestFailed', ModelErrEnum.unExist),
    { message: ModelErrEnum.unExist }
  ])('rejects unrelated or non-business errors (%s)', (error) => {
    expect(isModelConfigError(error)).toBe(false);
  });
});

describe('isNonRetryableModelError', () => {
  it.each([
    ModelErrEnum.unExist,
    ModelErrEnum.unConfigured,
    ModelErrEnum.noAvailableChannel,
    ModelErrEnum.authFailed,
    ModelErrEnum.upstreamQuotaExceeded,
    ModelErrEnum.permissionDenied,
    ModelErrEnum.modelNotFound,
    ModelErrEnum.contentBlocked,
    ModelErrEnum.inputTooLong,
    ModelErrEnum.invalidImage,
    ModelErrEnum.invalidMedia,
    ModelErrEnum.invalidRequest,
    ModelErrEnum.privateEndpointBlocked,
    ModelErrEnum.embeddingEmptyInput
  ])('recognizes non-retryable model error code %s as string or Error', (code) => {
    expect(isNonRetryableModelError(code)).toBe(true);
    expect(isNonRetryableModelError(new Error(code))).toBe(true);
    expect(isNonRetryableModelError(new UserError(code))).toBe(true);
  });

  it.each([
    ModelErrEnum.rateLimited,
    ModelErrEnum.requestTimeout,
    ModelErrEnum.serviceUnavailable,
    ModelErrEnum.networkError,
    ModelErrEnum.invalidResponse,
    ModelErrEnum.imageDownloadFailed
  ])('keeps transient model error code %s retryable by default', (code) => {
    expect(isNonRetryableModelError(code)).toBe(false);
    expect(isNonRetryableModelError(new Error(code))).toBe(false);
  });

  it('prioritizes explicit retryable flag on EmbeddingRequestError-like objects', () => {
    expect(
      isNonRetryableModelError({
        name: 'EmbeddingRequestError',
        message: ModelErrEnum.imageDownloadFailed,
        retryable: false
      })
    ).toBe(true);
    expect(
      isNonRetryableModelError({
        name: 'EmbeddingRequestError',
        message: ModelErrEnum.imageDownloadFailed,
        retryable: true
      })
    ).toBe(false);
    expect(
      isNonRetryableModelError({
        name: 'EmbeddingRequestError',
        message: ModelErrEnum.invalidRequest,
        retryable: true
      })
    ).toBe(false);
    expect(
      isNonRetryableModelError({
        name: 'ModelRequestError',
        message: ModelErrEnum.imageDownloadFailed,
        retryable: false
      })
    ).toBe(true);
    expect(
      isNonRetryableModelError({
        name: 'ModelRequestError',
        message: ModelErrEnum.imageDownloadFailed,
        retryable: true
      })
    ).toBe(false);
  });

  it('recognizes translated cross-service error payloads by matching (statusText, code) and explicit retryable flag', () => {
    expect(
      isNonRetryableModelError({
        code: modelErrs[ModelErrEnum.contentBlocked].code,
        statusText: ModelErrEnum.contentBlocked,
        message: '输入内容触发安全风控'
      })
    ).toBe(true);
    expect(
      isNonRetryableModelError({
        code: 500,
        statusText: ModelErrEnum.contentBlocked,
        message: '输入内容触发安全风控'
      })
    ).toBe(false);
    expect(
      isNonRetryableModelError({
        code: modelErrs[ModelErrEnum.imageDownloadFailed].code,
        statusText: ModelErrEnum.imageDownloadFailed,
        message: '模型拉取图片失败'
      })
    ).toBe(false);
    expect(
      isNonRetryableModelError({
        code: modelErrs[ModelErrEnum.imageDownloadFailed].code,
        statusText: ModelErrEnum.imageDownloadFailed,
        message: '模型拉取图片失败',
        retryable: false
      })
    ).toBe(true);
    expect(
      isNonRetryableModelError({
        code: modelErrs[ModelErrEnum.imageDownloadFailed].code,
        statusText: ModelErrEnum.imageDownloadFailed,
        message: '模型拉取图片失败',
        retryable: true
      })
    ).toBe(false);
    // 未登记、业务码不匹配或非模型业务码对象不得采信 retryable 字段（且不得回退到 message 匹配）
    expect(
      getModelErrorRetryable({
        code: 500,
        statusText: ModelErrEnum.imageDownloadFailed,
        message: ModelErrEnum.imageDownloadFailed,
        retryable: false
      })
    ).toBeUndefined();
    expect(
      getModelErrorRetryable({
        code: ERROR_RESPONSE[CommonErrEnum.pdfEncrypted].code,
        statusText: CommonErrEnum.pdfEncrypted,
        retryable: true
      })
    ).toBeUndefined();
    expect(
      isNonRetryableModelError({
        code: 500,
        statusText: 'error',
        retryable: false
      })
    ).toBe(false);
  });

  it.each([undefined, null, '', new Error('stage failed'), { message: 'unknown error' }])(
    'keeps unclassified errors retryable (%s)',
    (error) => {
      expect(isNonRetryableModelError(error)).toBe(false);
    }
  );
});

describe('getModelErrorRetryDelayMs', () => {
  it('returns finite non-negative retryAfterMs only for retryable errors', () => {
    expect(
      getModelErrorRetryDelayMs({
        name: 'EmbeddingRequestError',
        message: ModelErrEnum.rateLimited,
        retryable: true,
        retryAfterMs: 180_000
      })
    ).toBe(180_000);

    expect(
      getModelErrorRetryDelayMs({
        name: 'EmbeddingRequestError',
        message: ModelErrEnum.upstreamQuotaExceeded,
        retryable: false,
        retryAfterMs: 180_000
      })
    ).toBeUndefined();

    expect(getModelErrorRetryDelayMs({ retryAfterMs: -1 })).toBeUndefined();
    expect(getModelErrorRetryDelayMs({ retryAfterMs: Number.NaN })).toBeUndefined();
    expect(getModelErrorRetryDelayMs(null)).toBeUndefined();
  });
});
