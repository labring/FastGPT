import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatGenerationLeaseCache } from '@fastgpt/dal/redis/lease/chat/chatGenerationLease';
import { RedisCacheAdapter } from '@fastgpt/dal/redis/adapter';

describe('ChatGenerationLeaseCache.tryAcquire', () => {
  const redis = new RedisCacheAdapter({
    getCommandClient: () => {
      throw new Error('unexpected command client access');
    }
  });
  const evalScript = vi.spyOn(redis, 'evalScript');
  const cache = new ChatGenerationLeaseCache({ redis });
  const params = { sourceType: 'app', sourceId: '507F1F77BCF86CD799439012', chatId: 'chat-1' };

  beforeEach(() => {
    evalScript.mockReset().mockResolvedValue([1, null]);
  });

  it('acquires and returns the stop snapshot without deleting it', async () => {
    evalScript.mockResolvedValueOnce([1, 'old-stop']);
    await expect(cache.tryAcquire({ params, token: 'token', ttlMs: 60_000 })).resolves.toEqual({
      acquired: true,
      stopSignal: 'old-stop',
      occupiedValue: null
    });
    expect(evalScript).toHaveBeenCalledWith({
      script: expect.any(String),
      keys: [
        'chat:generation:lease:app:507f1f77bcf86cd799439012:chat-1',
        'agent_runtime_stopping:app:507f1f77bcf86cd799439012:chat-1'
      ],
      args: ['token', 60_000]
    });
    evalScript.mockResolvedValue([0, 'active-lease']);
    await expect(cache.tryAcquire({ params, token: 'other', ttlMs: 60_000 })).resolves.toEqual({
      acquired: false,
      stopSignal: null,
      occupiedValue: 'active-lease'
    });
  });

  it('propagates Redis errors and rejects unsupported results for service-level degradation', async () => {
    const error = new Error('Redis unavailable');
    evalScript.mockRejectedValueOnce(error);
    await expect(cache.tryAcquire({ params, token: 'token', ttlMs: 60_000 })).rejects.toBe(error);
    evalScript.mockResolvedValue('OK');
    await expect(cache.tryAcquire({ params, token: 'token', ttlMs: 60_000 })).rejects.toThrow(
      'unsupported response'
    );
  });

  it.each([
    { token: '', ttlMs: 60_000 },
    { token: 'token', ttlMs: 0 },
    { token: 'token', ttlMs: 1.5 }
  ])('rejects invalid lease input before writing %#', async (input) => {
    await expect(cache.tryAcquire({ params, ...input })).rejects.toThrow();
    expect(evalScript).not.toHaveBeenCalled();
  });
});

describe('ChatGenerationLeaseCache.updateToken', () => {
  const redis = new RedisCacheAdapter({
    getCommandClient: () => {
      throw new Error('unexpected command client access');
    }
  });
  const evalScript = vi.spyOn(redis, 'evalScript');
  const cache = new ChatGenerationLeaseCache({ redis });
  const params = { sourceType: 'app', sourceId: '507F1F77BCF86CD799439012', chatId: 'chat-1' };

  beforeEach(() => {
    evalScript.mockReset().mockResolvedValue(1);
  });

  it('atomically swaps token via Lua CAS with KEEPTTL, handles mismatch, and validates inputs/responses', async () => {
    await expect(
      cache.updateToken({ params, oldToken: 'old-token', newToken: 'new-token' })
    ).resolves.toBe(true);
    expect(evalScript).toHaveBeenCalledWith({
      script: expect.stringContaining('KEEPTTL'),
      keys: ['chat:generation:lease:app:507f1f77bcf86cd799439012:chat-1'],
      args: ['old-token', 'new-token']
    });

    evalScript.mockResolvedValueOnce(0);
    await expect(
      cache.updateToken({ params, oldToken: 'stale-token', newToken: 'new-token' })
    ).resolves.toBe(false);

    evalScript.mockClear();
    await expect(cache.updateToken({ params, oldToken: '', newToken: 'new' })).rejects.toThrow(
      'oldToken'
    );
    await expect(cache.updateToken({ params, oldToken: 'old', newToken: '' })).rejects.toThrow(
      'newToken'
    );
    expect(evalScript).not.toHaveBeenCalled();

    evalScript.mockResolvedValueOnce('OK');
    await expect(cache.updateToken({ params, oldToken: 'old', newToken: 'new' })).rejects.toThrow(
      'unsupported response'
    );
  });
});
