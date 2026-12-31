import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import OpenAI from '@fastgpt/global/core/ai';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { TTSModelDataType } from '@fastgpt/global/core/ai/model/schema';

const mocks = vi.hoisted(() => ({
  speechCreate: vi.fn(),
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  }
}));
const speechCreateMock = mocks.speechCreate;

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: () => mocks.logger
  };
});

vi.mock('@fastgpt/service/core/ai/config', () => ({
  getAIApi: () => ({
    ai: {
      audio: {
        speech: {
          create: speechCreateMock
        }
      }
    },
    requestMeta: { baseUrl: 'https://aiproxy.test/v1' }
  }),
  getModelOpenAIOptions: () => ({})
}));

import { requestSpeech, text2Speech } from '@fastgpt/service/core/ai/audio/speech';
import { ModelRequestError } from '@fastgpt/service/core/ai/error';

const createTTSModel = (pricing?: TTSModelDataType['pricing']): TTSModelDataType => ({
  modelId: '68ad85a7463006c963799a05',
  type: ModelTypeEnum.tts,
  model: 'qwen-audio-3.1-tts-flash',
  name: 'Qwen TTS Flash',
  provider: 'alibaba',
  scope: ModelScopeEnum.system,
  config: { voices: [{ label: 'Default', value: 'longanlingxin_v3.1' }] },
  pricing
});

const webStreamFromChunks = (chunks: (string | Uint8Array)[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? Buffer.from(chunk, 'utf-8') : chunk);
      }
      controller.close();
    }
  });

describe('text2Speech', () => {
  beforeEach(() => {
    speechCreateMock.mockReset();
  });

  it('requests SSE for token-billed TTS models, decodes audio chunks, and reports usage', async () => {
    const audio1 = Buffer.from('mp3-chunk-1-');
    const audio2 = Buffer.from('mp3-chunk-2');
    const ssePayload = [
      `data: {"type":"speech.audio.delta","audio":"${audio1.toString('base64')}"}\n\n`,
      `data: {"type":"speech.audio.delta","audio":"${audio2.toString('base64')}"}\n\n`,
      `data: {"type":"speech.audio.done","usage":{"input_tokens":14,"output_tokens":35,"total_tokens":49}}\n\n`,
      `data: [DONE]\n\n`
    ].join('');

    // Split mid-line to verify incremental SSE line buffering across TCP chunks.
    const splitAt = Math.floor(ssePayload.length / 2);
    speechCreateMock.mockResolvedValue({
      headers: new Headers({ 'content-type': 'text/event-stream; charset=utf-8' }),
      body: webStreamFromChunks([ssePayload.slice(0, splitAt), ssePayload.slice(splitAt)])
    });

    const res = new PassThrough();
    const written: Buffer[] = [];
    res.on('data', (chunk: Buffer) => written.push(chunk));

    const onSuccess = vi.fn();
    const onError = vi.fn();

    await text2Speech({
      res,
      model: createTTSModel({ type: 'tokens', inputPrice: 1.5, outputPrice: 12 }),
      voice: 'longanlingxin_v3.1',
      input: '你好，这是一条语音合成测试。',
      onSuccess,
      onError
    });

    expect(speechCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'qwen-audio-3.1-tts-flash',
        stream_format: 'sse'
      }),
      expect.anything()
    );
    expect(onError).not.toHaveBeenCalled();
    expect(Buffer.concat(written)).toEqual(Buffer.concat([audio1, audio2]));
    expect(onSuccess).toHaveBeenCalledWith({
      model: expect.objectContaining({ model: 'qwen-audio-3.1-tts-flash' }),
      buffer: Buffer.concat([audio1, audio2]),
      usage: { input_tokens: 14, output_tokens: 35, total_tokens: 49 }
    });
  });

  it('frames multi-line SSE data events and accepts done frames without usage', async () => {
    const audio = Buffer.from('multiline-mp3');
    const ssePayload = [
      `event: speech.audio.delta\n`,
      `data: {"type":"speech.audio.delta",\n`,
      `data: "audio":"${audio.toString('base64')}"}\n\n`,
      `data: {"type":"speech.audio.done"}\n\n`
    ].join('');

    speechCreateMock.mockResolvedValue({
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: webStreamFromChunks([ssePayload])
    });

    const res = new PassThrough();
    const written: Buffer[] = [];
    res.on('data', (chunk: Buffer) => written.push(chunk));
    const onSuccess = vi.fn();
    const onError = vi.fn();

    await text2Speech({
      res,
      model: createTTSModel({ type: 'tokens', inputPrice: 1.5, outputPrice: 12 }),
      voice: 'longanlingxin_v3.1',
      input: 'hello',
      onSuccess,
      onError
    });

    expect(onError).not.toHaveBeenCalled();
    expect(Buffer.concat(written)).toEqual(audio);
    expect(onSuccess).toHaveBeenCalledWith({
      model: expect.objectContaining({ model: 'qwen-audio-3.1-tts-flash' }),
      buffer: audio,
      usage: undefined
    });
  });

  it.each([
    {
      name: 'premature EOF without speech.audio.done',
      ssePayload: `data: {"type":"speech.audio.delta","audio":"${Buffer.from('partial').toString('base64')}"}\n\n`,
      expectedMessage: 'before speech.audio.done'
    },
    {
      name: 'unterminated speech.audio.done at EOF without trailing newline',
      ssePayload: [
        `data: {"type":"speech.audio.delta","audio":"${Buffer.from('partial').toString('base64')}"}\n\n`,
        `data: {"type":"speech.audio.done","usage":{"input_tokens":14,"output_tokens":35}}`
      ].join(''),
      expectedMessage: 'before speech.audio.done'
    },
    {
      name: 'unterminated speech.audio.done at EOF with single newline and no blank-line delimiter',
      ssePayload: [
        `data: {"type":"speech.audio.delta","audio":"${Buffer.from('partial').toString('base64')}"}\n\n`,
        `data: {"type":"speech.audio.done","usage":{"input_tokens":14,"output_tokens":35}}\n`
      ].join(''),
      expectedMessage: 'before speech.audio.done'
    },
    {
      name: 'speech.audio.done with empty audio',
      ssePayload: `data: {"type":"speech.audio.done","usage":{"input_tokens":21,"output_tokens":272}}\n\n`,
      expectedMessage: 'empty audio'
    },
    {
      name: 'explicit SSE error event with message payload',
      ssePayload: `event: error\ndata: {"message":"upstream quota exceeded"}\n\n`,
      expectedMessage: 'upstream quota exceeded'
    }
  ])(
    'fails via onError without calling onSuccess on $name',
    async ({ ssePayload, expectedMessage }) => {
      speechCreateMock.mockResolvedValue({
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body: webStreamFromChunks([ssePayload])
      });

      const res = new PassThrough();
      const onSuccess = vi.fn();
      const onError = vi.fn();

      await text2Speech({
        res,
        model: createTTSModel({ type: 'tokens', inputPrice: 600, outputPrice: 12000 }),
        voice: 'longanlingxin_v3.1',
        input: 'hello',
        onSuccess,
        onError
      });

      expect(onSuccess).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(1);
      expect(String(onError.mock.calls[0]?.[0])).toContain(expectedMessage);
    }
  );

  it('keeps raw audio streaming without stream_format for character-billed TTS models', async () => {
    const rawAudio = Buffer.from('raw-mp3-bytes');
    speechCreateMock.mockResolvedValue({
      headers: new Headers({ 'content-type': 'audio/mpeg' }),
      body: webStreamFromChunks([rawAudio])
    });

    const res = new PassThrough();
    const written: Buffer[] = [];
    res.on('data', (chunk: Buffer) => written.push(chunk));

    const onSuccess = vi.fn();
    const onError = vi.fn();

    await new Promise<void>((resolve) => {
      void text2Speech({
        res,
        model: createTTSModel({ type: 'characters', unitPrice: 3500 }),
        voice: 'longanlingxin_v3.1',
        input: 'hello',
        onSuccess: (payload) => {
          onSuccess(payload);
          resolve();
        },
        onError
      });
    });

    expect(speechCreateMock).toHaveBeenCalledWith(
      expect.not.objectContaining({ stream_format: 'sse' }),
      expect.anything()
    );
    expect(onError).not.toHaveBeenCalled();
    expect(Buffer.concat(written)).toEqual(rawAudio);
    expect(onSuccess).toHaveBeenCalledWith({
      model: expect.objectContaining({ model: 'qwen-audio-3.1-tts-flash' }),
      buffer: rawAudio
    });
  });

  it('falls back cleanly when a token-billed TTS upstream returns raw audio instead of SSE', async () => {
    const rawAudio = Buffer.from('raw-fallback-mp3');
    speechCreateMock.mockResolvedValue({
      headers: new Headers({ 'content-type': 'audio/mpeg' }),
      body: webStreamFromChunks([rawAudio])
    });

    const res = new PassThrough();
    const onSuccess = vi.fn();

    await new Promise<void>((resolve) => {
      void text2Speech({
        res,
        model: createTTSModel({ type: 'tokens', inputPrice: 1.5, outputPrice: 12 }),
        voice: 'longanlingxin_v3.1',
        input: 'hello',
        onSuccess: (payload) => {
          onSuccess(payload);
          resolve();
        },
        onError: vi.fn()
      });
    });

    expect(onSuccess).toHaveBeenCalledWith({
      model: expect.objectContaining({ model: 'qwen-audio-3.1-tts-flash' }),
      buffer: rawAudio
    });
  });
});

describe('requestSpeech error normalization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('normalizes upstream 4xx APIError into ModelRequestError and logs redacted warn', async () => {
    const apiError = new OpenAI.APIError(
      400,
      { code: 'invalid_voice', type: 'invalid_request_error', message: 'Unsupported voice' },
      'Unsupported voice',
      new Headers()
    );
    speechCreateMock.mockRejectedValueOnce(apiError);

    let caught: unknown;
    try {
      await requestSpeech({
        model: createTTSModel(),
        voice: 'invalid-voice',
        input: 'Hi'
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ModelRequestError);
    expect(caught).toMatchObject({
      message: ModelErrEnum.invalidRequest,
      errorCode: ModelErrEnum.invalidRequest,
      category: 'invalidRequest',
      upstreamStatus: 400,
      upstreamCode: 'invalid_voice',
      cause: apiError
    });
    expect(mocks.logger.warn).toHaveBeenCalledWith('TTS request failed', {
      model: 'qwen-audio-3.1-tts-flash',
      errorCategory: 'invalidRequest',
      retryable: false,
      errorCode: ModelErrEnum.invalidRequest,
      upstreamStatus: 400,
      upstreamType: 'invalid_request_error'
    });
    expect(JSON.stringify(mocks.logger.warn.mock.calls)).not.toContain('invalid_voice');
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it('rethrows abort error with warn log when aborted by signal', async () => {
    const controller = new AbortController();
    const abortError = new OpenAI.APIUserAbortError();
    speechCreateMock.mockImplementationOnce(async () => {
      controller.abort();
      throw abortError;
    });

    await expect(
      requestSpeech({
        model: createTTSModel(),
        voice: 'longanlingxin_v3.1',
        input: 'Hi',
        signal: controller.signal
      })
    ).rejects.toBe(abortError);

    expect(mocks.logger.warn).toHaveBeenCalledWith('TTS request aborted', {
      model: 'qwen-audio-3.1-tts-flash'
    });
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it('preserves local EMFILE system exhaustion as error while keeping ECONNREFUSED normalized as networkError', async () => {
    const emfileError = new OpenAI.APIConnectionError({
      cause: Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('Too many open files'), { code: 'EMFILE' })
      })
    });
    speechCreateMock.mockRejectedValueOnce(emfileError);

    await expect(
      requestSpeech({
        model: createTTSModel(),
        voice: 'longanlingxin_v3.1',
        input: 'Hi'
      })
    ).rejects.toBe(emfileError);

    expect(mocks.logger.error).toHaveBeenCalledWith('TTS request failed', {
      model: 'qwen-audio-3.1-tts-flash',
      error: emfileError
    });
    expect(mocks.logger.warn).not.toHaveBeenCalled();

    vi.clearAllMocks();

    const connRefusedError = new OpenAI.APIConnectionError({
      cause: Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
          code: 'ECONNREFUSED'
        })
      })
    });
    speechCreateMock.mockRejectedValueOnce(connRefusedError);

    await expect(
      requestSpeech({
        model: createTTSModel(),
        voice: 'longanlingxin_v3.1',
        input: 'Hi'
      })
    ).rejects.toMatchObject({
      name: 'ModelRequestError',
      message: ModelErrEnum.networkError,
      errorCode: ModelErrEnum.networkError,
      category: 'networkError',
      retryable: true,
      cause: connRefusedError
    });
    expect(mocks.logger.warn).toHaveBeenCalledWith('TTS request failed', {
      model: 'qwen-audio-3.1-tts-flash',
      errorCategory: 'networkError',
      retryable: true,
      errorCode: ModelErrEnum.networkError
    });
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });
});
