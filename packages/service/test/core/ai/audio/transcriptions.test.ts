import { Readable } from 'node:stream';
import {
  AxiosError,
  AxiosHeaders,
  type AxiosResponse,
  type InternalAxiosRequestConfig
} from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { STTModelDataType } from '@fastgpt/global/core/ai/model/schema';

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

const makeAxiosError = (status: number, data: unknown, code = AxiosError.ERR_BAD_REQUEST) => {
  const config: InternalAxiosRequestConfig = {
    headers: new AxiosHeaders({ Authorization: 'Bearer sk-stt-secret' })
  };
  const response: AxiosResponse = {
    status,
    statusText: 'Error',
    headers: {},
    config,
    data
  };
  return new AxiosError(
    `Request failed with status code ${status}`,
    code,
    config,
    undefined,
    response
  );
};

describe('aiTranscriptions error normalization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('normalizes upstream HTTP 400 AxiosError into ModelRequestError with redacted warn log and HTTP 400 response', async () => {
    const axiosError = makeAxiosError(400, {
      code: 'InvalidParameter',
      message: 'unsupported sample rate'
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

  it('omits synthetic opaque upstream code/type from STT warn logs while preserving classification and HTTP 400', async () => {
    const opaqueCode = 'opaque_stt_code_7a6b5c';
    const opaqueType = 'opaque_stt_type_3d2e1f';
    const axiosError = makeAxiosError(400, {
      code: opaqueCode,
      type: opaqueType,
      message: 'unsupported sample rate'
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
      upstreamStatus: 400
    });
    const serializedWarn = JSON.stringify(mocks.logger.warn.mock.calls);
    expect(serializedWarn).not.toContain(opaqueCode);
    expect(serializedWarn).not.toContain(opaqueType);
    expect(processError({ error: caught, url: '/api/v1/audio/transcriptions' })).toMatchObject({
      statusText: ModelErrEnum.invalidRequest,
      httpStatus: 400
    });
  });

  it('normalizes relay 404 no available channel into ModelRequestError', async () => {
    const axiosError = makeAxiosError(404, {
      error: { message: 'no available channel for model whisper-1' }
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
