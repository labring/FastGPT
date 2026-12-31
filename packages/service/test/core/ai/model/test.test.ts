import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Readable } from 'node:stream';
import { AxiosError } from 'axios';
import OpenAI from '@fastgpt/global/core/ai';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { UserError } from '@fastgpt/global/common/error/utils';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { AIModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { createAxiosError } from '../../../utils/axiosErrorFixture';

vi.unmock('@fastgpt/service/common/response');

const mocks = vi.hoisted(() => ({
  getAIApi: vi.fn(),
  createSpeech: vi.fn(),
  createLLMResponse: vi.fn(),
  getVectors: vi.fn(),
  aiTranscriptions: vi.fn(),
  reRankRecall: vi.fn(),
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
    getAIApi: mocks.getAIApi,
    getAiproxyScopeHeaders: vi.fn(() => ({}))
  };
});
vi.mock('@fastgpt/service/core/ai/llm/request', () => ({
  createLLMResponse: mocks.createLLMResponse
}));
vi.mock('@fastgpt/service/core/ai/embedding', () => ({ getVectors: mocks.getVectors }));
vi.mock('@fastgpt/service/core/ai/audio/transcriptions', () => ({
  aiTranscriptions: mocks.aiTranscriptions
}));
vi.mock('@fastgpt/service/core/ai/rerank', () => ({ reRankRecall: mocks.reRankRecall }));

import { processError } from '../../../../common/response';
import { EmbeddingRequestError } from '../../../../core/ai/embedding/error';
import { ModelRequestError } from '../../../../core/ai/error';
import {
  getSampleTestAudioBuffer,
  MODEL_TEST_TIMEOUT_MS,
  testModelConnection
} from '../../../../core/ai/model/test';
import { probeModelStatus } from '../../../../core/ai/modelStatus/service';

const ttsModel = {
  modelId: 'tts-timeout-test',
  type: ModelTypeEnum.tts,
  provider: 'OpenAI',
  model: 'tts-1',
  name: 'TTS test',
  scope: 'system',
  isActive: true,
  config: { voices: [{ label: 'Alloy', value: 'alloy' }] }
} as AIModelDataType;

const createModel = (type: ModelTypeEnum, config = {}) =>
  ({
    modelId: `model-status-${type}-test`,
    type,
    provider: 'OpenAI',
    model: `${type}-test`,
    name: `${type} test`,
    scope: 'system',
    isActive: true,
    config
  }) as AIModelDataType;

const waitForAbort = (signal: AbortSignal, onAbort?: () => void) =>
  new Promise<void>((_, reject) => {
    signal.addEventListener(
      'abort',
      () => {
        onAbort?.();
        reject(new Error('request aborted'));
      },
      { once: true }
    );
  });

describe('testModelConnection request timeout', () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    mocks.getAIApi.mockReturnValue({
      requestMeta: { baseUrl: 'https://provider.example/v1' },
      ai: { audio: { speech: { create: mocks.createSpeech } } }
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes one 60-second timeout and aborts the provider request at the deadline', async () => {
    vi.useFakeTimers();
    mocks.createSpeech.mockImplementation((_body: unknown, options: { signal: AbortSignal }) =>
      waitForAbort(options.signal)
    );

    const onRequestStart = vi.fn();
    const probe = testModelConnection({ model: ttsModel, onRequestStart });
    const expectation = expect(probe).rejects.toThrow(
      `Model test timed out after ${MODEL_TEST_TIMEOUT_MS}ms`
    );
    await vi.advanceTimersByTimeAsync(MODEL_TEST_TIMEOUT_MS);

    await expectation;
    expect(mocks.getAIApi).toHaveBeenCalledWith({ timeout: MODEL_TEST_TIMEOUT_MS });
    expect(mocks.createSpeech).toHaveBeenCalledWith(
      expect.objectContaining({ model: ttsModel.model }),
      expect.objectContaining({ signal: expect.any(AbortSignal), maxRetries: 0 })
    );
    expect(mocks.createSpeech.mock.calls[0][1].signal.aborted).toBe(true);
    expect(onRequestStart).toHaveBeenCalledTimes(1);
  });

  it.each([ModelTypeEnum.llm, ModelTypeEnum.embedding, ModelTypeEnum.stt, ModelTypeEnum.rerank])(
    'passes an abort signal to the %s transport',
    async (type) => {
      vi.useFakeTimers();
      const model = createModel(type);

      if (type === ModelTypeEnum.llm) {
        mocks.createLLMResponse.mockImplementation(({ signal }: { signal: AbortSignal }) =>
          waitForAbort(signal)
        );
      } else if (type === ModelTypeEnum.embedding) {
        mocks.getVectors.mockImplementation(({ signal }: { signal: AbortSignal }) =>
          waitForAbort(signal)
        );
      } else if (type === ModelTypeEnum.stt) {
        mocks.aiTranscriptions.mockImplementation(
          ({ fileStream, signal }: { fileStream: Readable; signal: AbortSignal }) =>
            waitForAbort(signal, () => fileStream.destroy())
        );
      } else {
        mocks.reRankRecall.mockImplementation(({ signal }: { signal: AbortSignal }) =>
          waitForAbort(signal)
        );
      }

      const probe = testModelConnection({
        model,
        ...(type === ModelTypeEnum.llm ? { teamId: 'team-test' } : {})
      });
      const expectation = expect(probe).rejects.toThrow(
        `Model test timed out after ${MODEL_TEST_TIMEOUT_MS}ms`
      );

      await vi.advanceTimersByTimeAsync(MODEL_TEST_TIMEOUT_MS);
      await expectation;

      const requestOptions =
        type === ModelTypeEnum.llm
          ? mocks.createLLMResponse.mock.calls[0][0]
          : type === ModelTypeEnum.embedding
            ? mocks.getVectors.mock.calls[0][0]
            : type === ModelTypeEnum.stt
              ? mocks.aiTranscriptions.mock.calls[0][0]
              : mocks.reRankRecall.mock.calls[0][0];
      expect(requestOptions.signal).toBeInstanceOf(AbortSignal);
      expect(requestOptions.signal.aborted).toBe(true);
    }
  );

  it('streams a structurally complete MPEG-1 Layer 3 sample audio for STT without filesystem access', async () => {
    const sampleBuffer = getSampleTestAudioBuffer();
    expect(sampleBuffer.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfb]));
    expect(sampleBuffer.length).toBeLessThan(8192);

    // 逐帧校验 MPEG-1 Layer 3 帧头与总字节边界，避免截断或损坏的 Base64 常量回归
    const bitrateTable = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
    const sampleRateTable = [44100, 48000, 32000, 0];
    let offset = 0;
    let frameCount = 0;
    while (offset < sampleBuffer.length) {
      expect(offset + 4).toBeLessThanOrEqual(sampleBuffer.length);
      const b0 = sampleBuffer[offset];
      const b1 = sampleBuffer[offset + 1];
      const b2 = sampleBuffer[offset + 2];
      // Frame sync (11 bits) + MPEG-1 (version=3) + Layer 3 (layer=1)
      expect(b0).toBe(0xff);
      expect((b1 & 0xfe) === 0xfa).toBe(true);
      const bitrateKbps = bitrateTable[(b2 >> 4) & 0x0f];
      const sampleRate = sampleRateTable[(b2 >> 2) & 0x03];
      const padding = (b2 >> 1) & 0x01;
      expect(bitrateKbps).toBeGreaterThan(0);
      expect(sampleRate).toBeGreaterThan(0);
      const frameLen = Math.floor((144 * bitrateKbps * 1000) / sampleRate) + padding;
      offset += frameLen;
      frameCount += 1;
    }
    expect(offset).toBe(sampleBuffer.length);
    expect(frameCount).toBeGreaterThan(20);

    const receivedChunks: Buffer[] = [];
    mocks.aiTranscriptions.mockImplementation(async ({ fileStream }: { fileStream: Readable }) => {
      for await (const chunk of fileStream) {
        receivedChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return { text: 'ok' };
    });

    await testModelConnection({ model: createModel(ModelTypeEnum.stt) });

    expect(mocks.aiTranscriptions).toHaveBeenCalledWith(
      expect.objectContaining({
        filename: 'test.mp3'
      })
    );
    expect(Buffer.concat(receivedChunks)).toEqual(sampleBuffer);
  });
});

describe('testModelConnection upstream error normalization', () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    mocks.getAIApi.mockReturnValue({
      requestMeta: { baseUrl: 'https://provider.example/v1' },
      ai: { audio: { speech: { create: mocks.createSpeech } } }
    });
  });

  it.each([
    {
      label: 'STT AxiosError 400',
      type: ModelTypeEnum.stt,
      setup: (err: unknown) => mocks.aiTranscriptions.mockRejectedValueOnce(err),
      rawError: createAxiosError({
        status: 400,
        statusText: 'Bad Request',
        authHeader: 'Bearer sk-super-secret',
        data: {
          error: {
            message: 'bad parameter',
            code: 'invalid_parameter',
            type: 'invalid_request_error'
          }
        }
      }),
      expectedCode: ModelErrEnum.invalidRequest,
      expectedCategory: 'invalidRequest',
      expectedUpstreamStatus: 400,
      expectedUpstreamCode: 'invalid_parameter',
      expectedHttpStatus: 400
    },
    {
      label: 'Rerank AxiosError 400',
      type: ModelTypeEnum.rerank,
      setup: (err: unknown) => mocks.reRankRecall.mockRejectedValueOnce(err),
      rawError: createAxiosError({
        status: 400,
        statusText: 'Bad Request',
        authHeader: 'Bearer sk-super-secret',
        data: { message: 'invalid rerank parameter' }
      }),
      expectedCode: ModelErrEnum.invalidRequest,
      expectedCategory: 'invalidRequest',
      expectedUpstreamStatus: 400,
      expectedUpstreamCode: AxiosError.ERR_BAD_REQUEST,
      expectedHttpStatus: 400
    },
    {
      label: 'LLM OpenAI APIError 401',
      type: ModelTypeEnum.llm,
      setup: (err: unknown) => mocks.createLLMResponse.mockRejectedValueOnce(err),
      rawError: new OpenAI.APIError(
        401,
        {
          code: 'invalid_api_key',
          type: 'authentication_error',
          message: 'Invalid API key sk-secret'
        },
        'Invalid API key sk-secret',
        new Headers()
      ),
      expectedCode: ModelErrEnum.authFailed,
      expectedCategory: 'authFailed',
      expectedUpstreamStatus: 401,
      expectedUpstreamCode: 'invalid_api_key',
      expectedHttpStatus: 502
    },
    {
      label: 'TTS OpenAI APIError 429',
      type: ModelTypeEnum.tts,
      setup: (err: unknown) => mocks.createSpeech.mockRejectedValueOnce(err),
      rawError: new OpenAI.APIError(
        429,
        { code: 'rate_limit_exceeded', type: 'rate_limit_error', message: 'Rate limit exceeded' },
        'Rate limit exceeded',
        new Headers({ 'retry-after': '5' })
      ),
      expectedCode: ModelErrEnum.rateLimited,
      expectedCategory: 'rateLimited',
      expectedUpstreamStatus: 429,
      expectedUpstreamCode: 'rate_limit_exceeded',
      expectedHttpStatus: 429
    }
  ])(
    'normalizes $label into ModelRequestError, logs redacted warn metadata, and avoids HTTP 500 in processError',
    async ({
      type,
      setup,
      rawError,
      expectedCode,
      expectedCategory,
      expectedUpstreamStatus,
      expectedUpstreamCode,
      expectedHttpStatus
    }) => {
      setup(rawError);
      const model = type === ModelTypeEnum.tts ? ttsModel : createModel(type);

      let caught: unknown;
      try {
        await testModelConnection({
          model,
          ...(type === ModelTypeEnum.llm ? { teamId: 'team-test' } : {}),
          channelId: 12
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ModelRequestError);
      const modelError = caught as ModelRequestError;
      expect(modelError).toMatchObject({
        message: expectedCode,
        errorCode: expectedCode,
        category: expectedCategory,
        upstreamStatus: expectedUpstreamStatus,
        upstreamCode: expectedUpstreamCode,
        cause: rawError
      });

      expect(mocks.logger.warn).toHaveBeenCalledWith(
        'Model connection test failed',
        expect.objectContaining({
          model: model.model,
          type: model.type,
          channelId: 12,
          errorCategory: expectedCategory,
          errorCode: expectedCode,
          upstreamStatus: expectedUpstreamStatus,
          upstreamCode: expectedUpstreamCode
        })
      );
      expect(JSON.stringify(mocks.logger.warn.mock.calls)).not.toContain('sk-super-secret');
      expect(JSON.stringify(mocks.logger.warn.mock.calls)).not.toContain('sk-secret');
      expect(mocks.logger.error).not.toHaveBeenCalled();

      const processed = processError({ error: caught, url: '/api/core/ai/model/test' });
      expect(processed).toMatchObject({
        statusText: expectedCode,
        httpStatus: expectedHttpStatus
      });
      expect(mocks.logger.error).not.toHaveBeenCalled();
    }
  );

  it.each([
    {
      label: 'synthetic long opaque code only',
      code: `opaque_vendor_code_${'a'.repeat(2000)}`,
      type: 'invalid_request_error',
      retainedField: { upstreamType: 'invalid_request_error' },
      omittedKey: 'upstreamCode'
    },
    {
      label: 'synthetic long opaque type only',
      code: 'invalid_parameter',
      type: `opaque_vendor_type_${'b'.repeat(2000)}`,
      retainedField: { upstreamCode: 'invalid_parameter' },
      omittedKey: 'upstreamType'
    }
  ])(
    'omits $label from model test logs while retaining the known sibling field and HTTP 400',
    async ({ code, type, retainedField, omittedKey }) => {
      const rawError = createAxiosError({
        status: 400,
        statusText: 'Bad Request',
        authHeader: 'Bearer sk-super-secret',
        data: {
          error: {
            message: 'opaque upstream detail',
            code,
            type
          }
        }
      });
      mocks.aiTranscriptions.mockRejectedValueOnce(rawError);

      const model = createModel(ModelTypeEnum.stt);
      let caught: unknown;
      try {
        await testModelConnection({ model, channelId: 12 });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ModelRequestError);
      expect(caught).toMatchObject({
        message: ModelErrEnum.invalidRequest,
        errorCode: ModelErrEnum.invalidRequest,
        category: 'invalidRequest',
        retryable: false,
        upstreamStatus: 400,
        cause: rawError
      });

      expect(mocks.logger.warn).toHaveBeenCalledWith('Model connection test failed', {
        model: model.model,
        type: model.type,
        channelId: 12,
        errorCategory: 'invalidRequest',
        retryable: false,
        errorCode: ModelErrEnum.invalidRequest,
        upstreamStatus: 400,
        ...retainedField
      });
      const warnMeta = mocks.logger.warn.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(omittedKey in warnMeta).toBe(false);
      const serializedWarn = JSON.stringify(mocks.logger.warn.mock.calls);
      expect(serializedWarn).not.toContain('opaque_vendor_');
      expect(mocks.logger.error).not.toHaveBeenCalled();

      expect(processError({ error: caught, url: '/api/core/ai/model/test' })).toMatchObject({
        statusText: ModelErrEnum.invalidRequest,
        httpStatus: 400
      });
    }
  );

  it('preserves local EMFILE exhaustion as HTTP 500 System unexpected error across TTS and model test, while mapping ECONNREFUSED to HTTP 502', async () => {
    const emfileError = new OpenAI.APIConnectionError({
      cause: Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('Too many open files'), { code: 'EMFILE' })
      })
    });
    mocks.createSpeech.mockRejectedValueOnce(emfileError);

    let emfileCaught: unknown;
    try {
      await testModelConnection({ model: ttsModel, channelId: 12 });
    } catch (err) {
      emfileCaught = err;
    }

    expect(emfileCaught).toBe(emfileError);
    expect(emfileCaught).not.toBeInstanceOf(ModelRequestError);
    expect(mocks.logger.warn).not.toHaveBeenCalled();
    expect(mocks.logger.error).toHaveBeenCalledWith('TTS request failed', {
      model: ttsModel.model,
      error: emfileError
    });

    const processedEmfile = processError({ error: emfileCaught, url: '/api/core/ai/model/test' });
    expect(processedEmfile).toMatchObject({
      statusText: 'error',
      httpStatus: 500
    });
    expect(mocks.logger.error).toHaveBeenCalledWith(
      'System unexpected error',
      expect.objectContaining({
        url: '/api/core/ai/model/test',
        error: emfileError
      })
    );

    vi.clearAllMocks();

    const connRefusedError = new OpenAI.APIConnectionError({
      cause: Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
          code: 'ECONNREFUSED'
        })
      })
    });
    mocks.createSpeech.mockRejectedValueOnce(connRefusedError);

    let connRefusedCaught: unknown;
    try {
      await testModelConnection({ model: ttsModel, channelId: 12 });
    } catch (err) {
      connRefusedCaught = err;
    }

    expect(connRefusedCaught).toBeInstanceOf(ModelRequestError);
    expect(connRefusedCaught).toMatchObject({
      message: ModelErrEnum.networkError,
      errorCode: ModelErrEnum.networkError,
      category: 'networkError',
      retryable: true,
      cause: connRefusedError
    });
    expect(mocks.logger.error).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalledWith('Model connection test failed', {
      model: ttsModel.model,
      type: ttsModel.type,
      channelId: 12,
      errorCategory: 'networkError',
      retryable: true,
      errorCode: ModelErrEnum.networkError
    });

    expect(
      processError({ error: connRefusedCaught, url: '/api/core/ai/model/test' })
    ).toMatchObject({
      statusText: ModelErrEnum.networkError,
      httpStatus: 502
    });
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it('preserves UserError, already-normalized ModelRequestError, registered ERROR_RESPONSE keys, parent abort, and unknown errors', async () => {
    // 1. 缺少 teamId 触发本地 UserError，原样保留
    await expect(testModelConnection({ model: createModel(ModelTypeEnum.llm) })).rejects.toThrow(
      new UserError('LLM model test requires a team')
    );

    // 2. 已归一化的 EmbeddingRequestError 原样透传，不二次包装
    const existing = new EmbeddingRequestError(ModelErrEnum.authFailed, {
      category: 'authFailed',
      retryable: false,
      errorCode: ModelErrEnum.authFailed,
      upstreamStatus: 401
    });
    mocks.getVectors.mockRejectedValueOnce(existing);
    await expect(testModelConnection({ model: createModel(ModelTypeEnum.embedding) })).rejects.toBe(
      existing
    );

    // 3. 已登记 ERROR_RESPONSE 字符串键原样保留
    mocks.createLLMResponse.mockRejectedValueOnce(ModelErrEnum.noAvailableChannel);
    await expect(
      testModelConnection({ model: createModel(ModelTypeEnum.llm), teamId: 'team-test' })
    ).rejects.toBe(ModelErrEnum.noAvailableChannel);

    // 4. 无法归类的空响应字符串原样保留
    mocks.createLLMResponse.mockResolvedValueOnce({ answerText: '' });
    await expect(
      testModelConnection({ model: createModel(ModelTypeEnum.llm), teamId: 'team-test' })
    ).rejects.toBe('Model response empty');

    // 5. 外部 parentSignal 主动取消时原样透传，不包装为 ModelRequestError
    const parentController = new AbortController();
    const cancelErr = new Error('caller cancelled');
    mocks.aiTranscriptions.mockImplementationOnce(async ({ signal }: { signal: AbortSignal }) => {
      parentController.abort(cancelErr);
      throw signal.reason ?? cancelErr;
    });
    mocks.logger.warn.mockClear();
    await expect(
      testModelConnection({
        model: createModel(ModelTypeEnum.stt),
        signal: parentController.signal
      })
    ).rejects.toBe(cancelErr);
    expect(mocks.logger.warn).not.toHaveBeenCalled();
  });

  it('keeps probeModelStatus red contract and formats ModelErrEnum with upstream HTTP status', async () => {
    vi.useFakeTimers();
    const sttModel = createModel(ModelTypeEnum.stt);
    const axios400 = createAxiosError({
      status: 400,
      statusText: 'Bad Request',
      authHeader: 'Bearer sk-super-secret',
      data: { error: { message: 'bad audio parameter' } }
    });
    mocks.aiTranscriptions.mockRejectedValue(axios400);

    const probePromise = probeModelStatus({
      model: sttModel,
      test: testModelConnection
    });
    await vi.runAllTimersAsync();
    const result = await probePromise;

    expect(result).toMatchObject({
      status: 'red',
      attempts: 4,
      error: `${sttModel.name}: ${ModelErrEnum.invalidRequest} (HTTP 400)`
    });
  });
});
