import { describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import {
  DEFAULT_TTS_BUFFER_DELETE_BATCH_LIMIT,
  TTS_BUFFER_TTL_MS,
  type TTSBufferAudioDTO,
  type TTSBufferDomainDTO,
  type TTSBufferRepository
} from '@fastgpt/dal/db/repos/ttsBuffer/repo.type';
import {
  TTSBufferService,
  buildTTSBufferCacheKey
} from '@fastgpt/service/common/buffer/tts/service';

const createTestDbSession = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

const createMockRepo = () => {
  const findAudioByKey = vi.fn<TTSBufferRepository['findAudioByKey']>(async () => null);
  const create = vi.fn<TTSBufferRepository['create']>(
    async ({ data }): Promise<TTSBufferDomainDTO> => ({
      _id: data._id ?? createEntityId(),
      bufferId: data.bufferId,
      text: data.text,
      buffer: Buffer.isBuffer(data.buffer)
        ? data.buffer
        : Buffer.from(data.buffer.buffer, data.buffer.byteOffset, data.buffer.byteLength),
      createTime: data.createTime
    })
  );
  const deleteExpiredBefore = vi.fn<TTSBufferRepository['deleteExpiredBefore']>(async () => 0);

  const repo: TTSBufferRepository = {
    findById: vi.fn(async () => null),
    findAudioByKey,
    create,
    deleteExpiredBefore
  };

  return { repo, findAudioByKey, create, deleteExpiredBefore };
};

describe('TTSBufferService (DI unit tests)', () => {
  it('builds cache keys matching legacy buffer_tts document format', () => {
    expect(
      buildTTSBufferCacheKey({
        model: 'tts-1',
        voice: 'alloy',
        text: 'hello',
        speed: 1
      })
    ).toEqual({
      bufferId: 'tts-1-alloy',
      text: '{"text":"hello","speed":1}'
    });

    expect(
      buildTTSBufferCacheKey({
        model: 'tts-1',
        voice: 'alloy',
        text: 'hello'
      })
    ).toEqual({
      bufferId: 'tts-1-alloy',
      text: '{"text":"hello"}'
    });
  });

  it('computes inline TTL cutoff on getAudioBuffer and forwards optional tx', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-11-30T12:00:00.000Z');
    const fakeTx = createTestDbSession();
    const service = new TTSBufferService({
      ttsBufferRepo: mocks.repo,
      now: () => fixedNow
    });

    const cachedAudio = Buffer.from('cached-mp3');
    const hit: TTSBufferAudioDTO = {
      _id: createEntityId(),
      buffer: cachedAudio,
      createTime: new Date('2026-11-30T11:30:00.000Z')
    };
    mocks.findAudioByKey.mockResolvedValueOnce(hit);

    const result = await service.getAudioBuffer({
      bufferId: 'tts-1-alloy',
      text: '{"text":"hi","speed":1}',
      tx: fakeTx
    });

    expect(result).toBe(cachedAudio);
    expect(mocks.findAudioByKey).toHaveBeenCalledWith({
      bufferId: 'tts-1-alloy',
      text: '{"text":"hi","speed":1}',
      minCreateTime: new Date(fixedNow.getTime() - TTS_BUFFER_TTL_MS),
      tx: fakeTx
    });

    mocks.findAudioByKey.mockResolvedValueOnce(null);
    expect(
      await service.getAudioBuffer({
        bufferId: 'tts-1-alloy',
        text: '{"text":"miss"}'
      })
    ).toBeNull();
  });

  it('writes audio buffer with injected clock default or explicit createTime', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-11-30T12:00:00.000Z');
    const explicitTime = new Date('2026-11-30T08:00:00.000Z');
    const fakeTx = createTestDbSession();
    const service = new TTSBufferService({
      ttsBufferRepo: mocks.repo,
      now: () => fixedNow
    });

    const payload = Buffer.from([0x49, 0x44, 0x33]);
    const saved = await service.saveAudioBuffer({
      bufferId: 'tts-1-nova',
      text: '{"text":"speak"}',
      buffer: payload,
      tx: fakeTx
    });

    expect(saved.buffer).toEqual(payload);
    expect(saved.createTime).toEqual(fixedNow);
    expect(mocks.create).toHaveBeenCalledWith({
      data: {
        bufferId: 'tts-1-nova',
        text: '{"text":"speak"}',
        buffer: payload,
        createTime: fixedNow
      },
      tx: fakeTx
    });

    await service.saveAudioBuffer({
      bufferId: 'tts-1-nova',
      text: '{"text":"explicit"}',
      buffer: new Uint8Array([1, 2, 3]),
      createTime: explicitTime
    });
    expect(mocks.create).toHaveBeenLastCalledWith({
      data: {
        bufferId: 'tts-1-nova',
        text: '{"text":"explicit"}',
        buffer: new Uint8Array([1, 2, 3]),
        createTime: explicitTime
      },
      tx: undefined
    });
  });

  it('delegates expired buffer cleanup with default TTL cutoff or explicit cutoff/limit', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-11-30T12:00:00.000Z');
    const customTtlMs = 60_000;
    const fakeTx = createTestDbSession();
    const service = new TTSBufferService({
      ttsBufferRepo: mocks.repo,
      now: () => fixedNow,
      ttlMs: customTtlMs
    });

    mocks.deleteExpiredBefore.mockResolvedValueOnce(4);
    expect(await service.deleteExpiredBuffers({ limit: 100, tx: fakeTx })).toBe(4);
    expect(mocks.deleteExpiredBefore).toHaveBeenCalledWith({
      before: new Date(fixedNow.getTime() - customTtlMs),
      limit: 100,
      tx: fakeTx
    });

    const explicitBefore = new Date('2026-11-29T00:00:00.000Z');
    mocks.deleteExpiredBefore.mockResolvedValueOnce(2);
    expect(await service.deleteExpiredBuffers({ before: explicitBefore })).toBe(2);
    expect(mocks.deleteExpiredBefore).toHaveBeenLastCalledWith({
      before: explicitBefore,
      limit: DEFAULT_TTS_BUFFER_DELETE_BATCH_LIMIT,
      tx: undefined
    });
  });
});
