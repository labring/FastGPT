import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import { finished } from 'node:stream/promises';
import { ttsBufferService } from '@fastgpt/service/common/buffer/tts/service';

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: (category: Parameters<typeof actual.getLogger>[0]) =>
      category === actual.LogCategories.MODULE.WALLET.USAGE
        ? { error: mocks.logError, warn: mocks.logWarn }
        : actual.getLogger(category)
  };
});

const mocks = vi.hoisted(() => ({
  logError: vi.fn(),
  logWarn: vi.fn(),
  authChatTargetCrud: vi.fn(),
  authTargetModelResource: vi.fn(),
  getTTSModelData: vi.fn(),
  text2Speech: vi.fn(),
  pushAudioSpeechUsage: vi.fn(),
  jsonRes: vi.fn()
}));

vi.mock('@fastgpt/service/core/chat/auth', () => ({
  authChatTargetCrud: mocks.authChatTargetCrud
}));
vi.mock('@fastgpt/service/core/app/resource/service', () => ({
  authTargetModelResource: mocks.authTargetModelResource
}));
vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getSystemModelHandle: async () => ({
    getModelData: mocks.getTTSModelData,
    getTTSModelData: mocks.getTTSModelData
  }),
  getTeamModelHandle: async () => ({
    getModelData: mocks.getTTSModelData,
    getTTSModelData: mocks.getTTSModelData
  })
}));
vi.mock('@fastgpt/service/core/ai/audio/speech', () => ({ text2Speech: mocks.text2Speech }));
vi.mock('@fastgpt/service/common/response', () => ({ jsonRes: mocks.jsonRes }));
vi.mock('@/service/support/wallet/usage/push', () => ({
  pushAudioSpeechUsage: mocks.pushAudioSpeechUsage
}));

import handler from '@/pages/api/core/chat/record/getSpeech';

describe('getSpeech model resource permission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authChatTargetCrud.mockResolvedValue({
      teamId: 'team-id',
      tmbId: 'tmb-id',
      isRoot: false,
      authType: 'token',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '65f000000000000000000071'
    });
    mocks.authTargetModelResource.mockRejectedValue(ERROR_ENUM.unAuthModel);
    mocks.getTTSModelData.mockReturnValue({
      modelId: 'model-id',
      model: 'tts-1',
      config: { voices: [{ label: 'Voice', value: 'voice-id' }] }
    });
  });

  it('rejects a model that is not declared by the published App version', async () => {
    await handler(
      {
        headers: {},
        body: {
          appId: '65f000000000000000000071',
          ttsConfig: { type: 'model', modelId: 'model-id', voice: 'voice-id' },
          input: 'hello'
        }
      } as any,
      { end: vi.fn() } as any
    );

    expect(mocks.jsonRes).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ error: ERROR_ENUM.unAuthModel })
    );
    expect(mocks.authTargetModelResource).toHaveBeenCalledWith(
      expect.objectContaining({
        targetType: ChatSourceTypeEnum.app,
        modelId: 'model-id',
        teamId: 'team-id',
        tmbId: 'tmb-id',
        isRoot: false,
        authType: 'token',
        handle: expect.anything()
      })
    );
    expect(mocks.text2Speech).not.toHaveBeenCalled();
  });

  it('enforces model resource check when only legacy model is configured', async () => {
    await handler(
      {
        headers: {},
        body: {
          appId: '65f000000000000000000071',
          ttsConfig: { type: 'model', model: 'legacy-tts', voice: 'voice-id' },
          input: 'hello'
        }
      } as any,
      { end: vi.fn() } as any
    );

    expect(mocks.jsonRes).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ error: ERROR_ENUM.unAuthModel })
    );
    expect(mocks.authTargetModelResource).toHaveBeenCalledWith(
      expect.objectContaining({
        targetType: ChatSourceTypeEnum.app,
        modelId: 'model-id',
        teamId: 'team-id',
        tmbId: 'tmb-id',
        isRoot: false,
        authType: 'token',
        handle: expect.anything()
      })
    );
    expect(mocks.text2Speech).not.toHaveBeenCalled();
  });

  it.each(['stream', 'failed-usage', 'cached', 'error-before-audio', 'error-after-audio'])(
    'declares audio so the API entry never appends default JSON: %s',
    async (scenario) => {
      const { createApiEntry } = await vi.importActual<
        typeof import('@fastgpt/service/common/http/entry')
      >('@fastgpt/service/common/http/entry');
      const { jsonRes } = await vi.importActual<typeof import('@fastgpt/service/common/response')>(
        '@fastgpt/service/common/response'
      );
      mocks.jsonRes.mockImplementation(jsonRes);
      mocks.authTargetModelResource.mockResolvedValue(undefined);
      if (scenario === 'failed-usage')
        mocks.pushAudioSpeechUsage.mockRejectedValueOnce(
          Object.assign(new Error('sensitive payload'), { code: 'ECONNRESET' })
        );
      const cached = Buffer.from('cached-audio');
      const findBuffer = vi
        .spyOn(ttsBufferService, 'getAudioBuffer')
        .mockResolvedValue(scenario === 'cached' ? cached : null);
      const saveBuffer = vi.spyOn(ttsBufferService, 'saveAudioBuffer').mockResolvedValue({
        _id: '65f000000000000000000099',
        bufferId: 'tts-1-voice-id',
        text: JSON.stringify({ text: 'hello', speed: 1.25 }),
        buffer: Buffer.from('audio-startaudio-end'),
        createTime: new Date()
      });
      const headers = new Map<string, unknown>();
      const chunks: Buffer[] = [];
      const res = Object.assign(new PassThrough(), {
        headersSent: false,
        statusCode: 200,
        setHeader(name: string, value: unknown) {
          headers.set(name.toLowerCase(), value);
        },
        getHeader(name: string) {
          return headers.get(name.toLowerCase());
        },
        status(code: number) {
          this.statusCode = code;
          return this;
        },
        json(body: unknown) {
          this.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(body));
        }
      });
      res.on('data', (chunk) => {
        res.headersSent = true;
        chunks.push(chunk);
      });
      const req = Object.assign(new IncomingMessage(new Socket()), {
        method: 'POST',
        url: '/api/core/chat/record/getSpeech',
        query: {},
        body: {
          appId: '65f000000000000000000071',
          ttsConfig: { type: 'model', modelId: 'model-id', voice: 'voice-id', speed: 1.25 },
          input: 'hello'
        }
      });
      onTestFinished(() => {
        findBuffer.mockRestore();
        saveBuffer.mockRestore();
        res.destroy();
        req.socket.destroy();
      });
      mocks.text2Speech.mockImplementation(async ({ onSuccess, onError, model }) => {
        // 首包延后到入口已返回之后，验证只设置响应类型也不会触发默认 JSON。
        setImmediate(() => {
          if (scenario === 'error-before-audio') {
            onError(new Error('TTS failed'));
            return;
          }
          res.write('audio-start');
          setImmediate(() => {
            if (scenario === 'error-after-audio') {
              onError(new Error('TTS stream failed'));
            } else {
              void Promise.resolve(
                onSuccess({ model, buffer: Buffer.from('audio-startaudio-end') })
              ).finally(() => {
                res.end('audio-end');
              });
            }
          });
        });
      });

      const { apiI18n } = await import('@/service/middleware/i18n');
      await createApiEntry({ requestI18n: apiI18n })(handler as any)(req, res as any);

      expect(res.getHeader('Content-Type')).toBe('audio/mpeg');
      expect(mocks.jsonRes).not.toHaveBeenCalled();
      if (scenario !== 'cached') {
        expect(chunks).toHaveLength(0);
        expect(res.writableEnded).toBe(false);
      }
      if (scenario === 'error-after-audio') {
        await expect(finished(res, { cleanup: true })).rejects.toThrow();
        expect(Buffer.concat(chunks).toString()).toBe('audio-start');
        expect(mocks.jsonRes).not.toHaveBeenCalled();
      } else {
        await finished(res, { cleanup: true });
        const body = Buffer.concat(chunks).toString();
        if (scenario === 'error-before-audio') {
          expect(res.statusCode).toBe(500);
          expect(res.getHeader('Content-Type')).toBe('application/json');
          expect(JSON.parse(body).message).toBe('TTS failed');
          expect(mocks.jsonRes).toHaveBeenCalledOnce();
        } else {
          expect(body).toBe(scenario === 'cached' ? 'cached-audio' : 'audio-startaudio-end');
          expect(mocks.jsonRes).not.toHaveBeenCalled();
        }
      }
      expect(findBuffer).toHaveBeenCalledWith({
        bufferId: 'tts-1-voice-id',
        text: JSON.stringify({ text: 'hello', speed: 1.25 })
      });
      if (scenario === 'cached') {
        expect(mocks.text2Speech).not.toHaveBeenCalled();
      }
      if (scenario === 'stream' || scenario === 'failed-usage') {
        expect(mocks.pushAudioSpeechUsage).toHaveBeenCalledOnce();
        if (scenario === 'failed-usage') {
          expect(mocks.logError).toHaveBeenCalledWith(
            'TTS usage registration failed',
            expect.objectContaining({ error: expect.any(Error), code: 'ECONNRESET' })
          );
          const logged = mocks.logError.mock.calls[0][1].error;
          expect(logged.stack).toContain('getSpeech');
          expect(logged.stack).not.toContain('sensitive payload');
          expect(logged.cause).toBeUndefined();
        }
        expect(saveBuffer).toHaveBeenCalledTimes(1);
        expect(saveBuffer).toHaveBeenCalledWith({
          bufferId: 'tts-1-voice-id',
          text: JSON.stringify({ text: 'hello', speed: 1.25 }),
          buffer: Buffer.from('audio-startaudio-end')
        });
      } else {
        expect(saveBuffer).not.toHaveBeenCalled();
      }
    }
  );
});
