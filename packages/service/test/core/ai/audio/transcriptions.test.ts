import { Readable } from 'node:stream';
import { AxiosError } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { STTModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { createAxiosError } from '../../../utils/axiosErrorFixture';

vi.unmock('@fastgpt/service/common/response');

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  }
}));

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: () => mocks.logger
  };
});

vi.mock('@fastgpt/service/core/ai/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/core/ai/config')>();
  return {
    ...actual,
    getModelAxiosConfig: vi.fn(() => ({
      url: 'https://provider.example/v1/audio/transcriptions',
      headers: { Authorization: 'Bearer sk-stt-secret' }
    })),
    getModelRequestClient: () => ({ post: mocks.post })
  };
});

import { processError } from '../../../../common/response';
import { aiTranscriptions } from '../../../../core/ai/audio/transcriptions';
import { ModelRequestError } from '../../../../core/ai/error';

const sttModel: STTModelDataType = {
  modelId: '65f000000000000000000072',
  model: 'whisper-1',
  name: 'Whisper 1',
  provider: 'OpenAI',
  type: ModelTypeEnum.stt,
  scope: ModelScopeEnum.system,
  isActive: true,
  config: {}
};

describe('aiTranscriptions error normalization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('normalizes upstream HTTP 400 AxiosError into ModelRequestError with redacted warn log and HTTP 400 response', async () => {
    const axiosError = createAxiosError({
      status: 400,
      authHeader: 'Bearer sk-stt-secret',
      data: {
        code: 'InvalidParameter',
        message: 'unsupported sample rate'
      }
    });
    mocks.post.mockRejectedValueOnce(axiosError);

    let caught: unknown;
    try {
      await aiTranscriptions({
        model: sttModel,
        fileStream: Readable.from(Buffer.from('audio-bytes')),
        filename: 'sample.mp3'
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ModelRequestError);
    expect(caught).toMatchObject({
      message: ModelErrEnum.invalidRequest,
      errorCode: ModelErrEnum.invalidRequest,
      category: 'invalidRequest',
      retryable: false,
      upstreamStatus: 400,
      upstreamCode: 'InvalidParameter',
      cause: axiosError
    });

    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'STT request failed',
      expect.objectContaining({
        model: sttModel.model,
        errorCategory: 'invalidRequest',
        errorCode: ModelErrEnum.invalidRequest,
        upstreamStatus: 400,
        upstreamCode: 'InvalidParameter'
      })
    );
    expect(JSON.stringify(mocks.logger.warn.mock.calls)).not.toContain('sk-stt-secret');
    expect(mocks.logger.error).not.toHaveBeenCalled();

    const processed = processError({ error: caught, url: '/api/v1/audio/transcriptions' });
    expect(processed).toMatchObject({
      statusText: ModelErrEnum.invalidRequest,
      httpStatus: 400
    });
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'only synthetic long opaque code',
      code: `opaque_stt_code_${'x'.repeat(2003)}`,
      type: 'invalid_request_error',
      retainedField: { upstreamType: 'invalid_request_error' },
      omittedKey: 'upstreamCode'
    },
    {
      label: 'only synthetic long opaque type',
      code: 'InvalidParameter',
      type: `opaque_stt_type_${'y'.repeat(2003)}`,
      retainedField: { upstreamCode: 'InvalidParameter' },
      omittedKey: 'upstreamType'
    }
  ])(
    'omits $label from STT warn logs while retaining the known sibling field and HTTP 400',
    async ({ code, type, retainedField, omittedKey }) => {
      const axiosError = createAxiosError({
        status: 400,
        authHeader: 'Bearer sk-stt-secret',
        data: {
          code,
          type,
          message: 'unsupported sample rate'
        }
      });
      mocks.post.mockRejectedValueOnce(axiosError);

      let caught: unknown;
      try {
        await aiTranscriptions({
          model: sttModel,
          fileStream: Readable.from(Buffer.from('audio-bytes')),
          filename: 'sample.mp3'
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ModelRequestError);
      expect(caught).toMatchObject({
        message: ModelErrEnum.invalidRequest,
        errorCode: ModelErrEnum.invalidRequest,
        category: 'invalidRequest',
        retryable: false,
        upstreamStatus: 400,
        cause: axiosError
      });
      expect(mocks.logger.warn).toHaveBeenCalledWith('STT request failed', {
        model: sttModel.model,
        errorCategory: 'invalidRequest',
        retryable: false,
        errorCode: ModelErrEnum.invalidRequest,
        upstreamStatus: 400,
        ...retainedField
      });
      const warnMeta = mocks.logger.warn.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(omittedKey in warnMeta).toBe(false);
      const serializedWarn = JSON.stringify(mocks.logger.warn.mock.calls);
      expect(serializedWarn).not.toContain('opaque_stt_');
      expect(processError({ error: caught, url: '/api/v1/audio/transcriptions' })).toMatchObject({
        statusText: ModelErrEnum.invalidRequest,
        httpStatus: 400
      });
    }
  );

  it('normalizes relay 404 no available channel into ModelRequestError', async () => {
    const axiosError = createAxiosError({
      status: 404,
      authHeader: 'Bearer sk-stt-secret',
      data: {
        error: { message: 'no available channel for model whisper-1' }
      }
    });
    mocks.post.mockRejectedValueOnce(axiosError);

    await expect(
      aiTranscriptions({
        model: sttModel,
        fileStream: Readable.from(Buffer.from('audio-bytes')),
        filename: 'sample.mp3'
      })
    ).rejects.toMatchObject({
      name: 'ModelRequestError',
      message: ModelErrEnum.noAvailableChannel,
      errorCode: ModelErrEnum.noAvailableChannel,
      upstreamStatus: 404,
      cause: axiosError
    });
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it('logs warn and rethrows original error when aborted by signal', async () => {
    const controller = new AbortController();
    const cancelError = new AxiosError('canceled', AxiosError.ERR_CANCELED);
    mocks.post.mockImplementationOnce(async () => {
      controller.abort();
      throw cancelError;
    });

    await expect(
      aiTranscriptions({
        model: sttModel,
        fileStream: Readable.from(Buffer.from('audio-bytes')),
        filename: 'sample.mp3',
        signal: controller.signal
      })
    ).rejects.toBe(cancelError);

    expect(mocks.logger.warn).toHaveBeenCalledWith('STT request aborted', {
      model: sttModel.model
    });
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it('logs error and preserves truly unknown non-HTTP errors', async () => {
    const unknownError = new Error('unexpected local failure');
    mocks.post.mockRejectedValueOnce(unknownError);

    await expect(
      aiTranscriptions({
        model: sttModel,
        fileStream: Readable.from(Buffer.from('audio-bytes')),
        filename: 'sample.mp3'
      })
    ).rejects.toBe(unknownError);

    expect(mocks.logger.error).toHaveBeenCalledWith('STT request failed', {
      model: sttModel.model,
      error: unknownError
    });
  });
});
