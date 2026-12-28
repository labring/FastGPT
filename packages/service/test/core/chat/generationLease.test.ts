import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FASTGPT_REDIS_PREFIX, getRedisRuntime } from '@fastgpt/dal/redis/runtime';
import { ChatSourceTypeEnum, ChatGenerateStatusEnum } from '@fastgpt/global/core/chat/constants';
import {
  ChatGenerationLeaseCache,
  getChatGenerationLeaseKey
} from '@fastgpt/dal/redis/lease/chat/chatGenerationLease';
import {
  CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS,
  CHAT_GENERATION_LEASE_TTL_MS,
  createGenerationLeaseReleaser,
  getChatGenerationLeaseState,
  takeoverChatGenerationLease,
  tryStartChatGenerationLease,
  getChatGenerationStatuses
} from '@fastgpt/service/core/chat/generationLease';
import {
  createChatStopController,
  setAgentRuntimeStop,
  shouldWorkflowStop
} from '@fastgpt/service/core/chat/stop';
import { ChatGeneratingConflictError } from '@fastgpt/global/core/chat/error';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { cancelChatActiveInterrupts } from '@fastgpt/service/core/chat/interrupt/service';
import { chatCheckpointService } from '@fastgpt/service/core/workflow/checkpoint/service';

const params = { sourceType: ChatSourceTypeEnum.app, sourceId: 'app-1', chatId: 'chat-1' };
const key = `${FASTGPT_REDIS_PREFIX}${getChatGenerationLeaseKey(params)}`;
const releases: (() => Promise<void>)[] = [];

/** 测例拥有取得的租约，统一收尾，避免续租定时器跨用例运行。 */
const startLease = async (input: Parameters<typeof tryStartChatGenerationLease>[0] = params) => {
  const lease = await tryStartChatGenerationLease(input);
  if (lease) releases.push(lease.release);
  return lease;
};

describe('chat generation lease', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    await (getRedisRuntime().getCommandConnection() as any).flushdb();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const release of releases.splice(0)) await release();
    vi.useRealTimers();
  });

  it('keeps a long generation alive without any stream activity', async () => {
    await startLease();
    const redis = getRedisRuntime().getCommandConnection() as any;
    const token = await redis.get(key);
    expect(token).toBeTruthy();
    expect(await redis.ttl(key)).toBe(60);
    const renew = vi.spyOn(ChatGenerationLeaseCache.prototype, 'renew');
    await vi.advanceTimersByTimeAsync(9999);
    expect(renew).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(renew).toHaveBeenCalledOnce();
    expect(await redis.ttl(key)).toBe(60);
    await vi.advanceTimersByTimeAsync(CHAT_GENERATION_LEASE_TTL_MS * 2);
    expect(await redis.get(key)).toBe(token);
  });

  it('rejects the same chat while allowing a different source', async () => {
    await startLease();
    expect(await startLease()).toBeUndefined();
    expect((await startLease({ ...params, sourceId: 'app-2' }))?.release).toBeTypeOf('function');
    expect(
      (await startLease({ ...params, sourceType: ChatSourceTypeEnum.skillEdit }))?.release
    ).toBeTypeOf('function');
  });

  it('returns the actual occupied AI message ID, including interactive reuse with a different owner token', async () => {
    const lease = await startLease({ ...params, responseChatItemId: 'active-A' });
    const redis = getRedisRuntime().getCommandConnection() as any;
    const firstToken = await redis.get(key);
    await expect(startLease({ ...params, responseChatItemId: 'rejected-B' })).rejects.toMatchObject(
      {
        message: 'chatIsGenerating',
        data: { responseChatItemId: 'active-A' }
      }
    );
    await lease?.release();
    await startLease({ ...params, responseChatItemId: 'active-A' });
    const nextToken = await redis.get(key);
    expect(nextToken).not.toBe(firstToken);
    await lease?.release();
    expect(await redis.get(key)).toBe(nextToken);
    await expect(startLease({ ...params, responseChatItemId: 'active-A' })).rejects.toBeInstanceOf(
      ChatGeneratingConflictError
    );
  });

  it('atomically updates recovery to reusePreviousAi, keeps renew/release synced, and refuses when replaced', async () => {
    const lease = await startLease({
      ...params,
      responseChatItemId: 'initial-id',
      leaseToken: 'token-cas-1'
    });
    expect(lease).toBeDefined();
    const redis = getRedisRuntime().getCommandConnection() as any;

    expect(await lease!.updateRecovery({ reusePreviousAi: true })).toBe(true);
    const updatedValue = await redis.get(key);
    expect(JSON.parse(updatedValue)).toEqual({
      token: 'token-cas-1',
      recovery: { reusePreviousAi: true },
      runId: expect.any(String),
      epoch: 1
    });

    // 并发冲突返回更新后的 reusePreviousAi；心跳续租使用新 currentToken
    await expect(startLease({ ...params, responseChatItemId: 'other-id' })).rejects.toMatchObject({
      message: 'chatIsGenerating',
      data: { reusePreviousAi: true }
    });
    await vi.advanceTimersByTimeAsync(CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS);
    expect(await redis.get(key)).toBe(updatedValue);
    expect(await redis.ttl(key)).toBe(60);

    // 释放使用新 currentToken，干净删除 Redis key
    await lease!.release();
    expect(await redis.get(key)).toBeNull();

    // 租约被其他持有者覆盖后 updateRecovery 与 release 均拒绝覆盖
    const secondLease = await startLease({ ...params, responseChatItemId: 'second-id' });
    await redis.set(key, 'replacement-owner', 'PX', CHAT_GENERATION_LEASE_TTL_MS);
    expect(await secondLease!.updateRecovery({ reusePreviousAi: true })).toBe(false);
    await secondLease!.release();
    expect(await redis.get(key)).toBe('replacement-owner');
  });

  it('resets an old stop only when acquiring a new lease, preserving the active run stop on contention', async () => {
    await setAgentRuntimeStop(params);
    await startLease();
    expect(await shouldWorkflowStop(params)).toBe(false);

    await setAgentRuntimeStop(params);
    expect(await startLease()).toBeUndefined();
    expect(await shouldWorkflowStop(params)).toBe(true);
  });

  it('releases idempotently and stops renewal when the request ends', async () => {
    const lease = await startLease();
    const renew = vi.spyOn(ChatGenerationLeaseCache.prototype, 'renew');
    await lease?.release();
    await lease?.release();
    expect(lease?.leaseLostSignal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(CHAT_GENERATION_LEASE_TTL_MS * 2);
    expect(renew).not.toHaveBeenCalled();
    expect(await (getRedisRuntime().getCommandConnection() as any).get(key)).toBeNull();
    expect((await startLease())?.release).toBeTypeOf('function');
  });

  it('does not release a replacement lease after the original expires', async () => {
    const lease = await startLease();
    const redis = getRedisRuntime().getCommandConnection() as any;
    expect(lease?.leaseLostSignal.aborted).toBe(false);
    await redis.set(key, 'replacement', 'PX', CHAT_GENERATION_LEASE_TTL_MS);
    await vi.advanceTimersByTimeAsync(CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS);
    expect(lease?.leaseLostSignal.aborted).toBe(true);
    await lease?.release();
    expect(await redis.get(key)).toBe('replacement');
    expect(await startLease()).toBeUndefined();
    await redis.del(key);
    expect((await startLease())?.release).toBeTypeOf('function');
  });

  it('retries a transient renewal failure on the next heartbeat', async () => {
    const lease = await startLease();
    const renew = vi
      .spyOn(ChatGenerationLeaseCache.prototype, 'renew')
      .mockRejectedValueOnce(new Error('temporary Redis outage'));
    await vi.advanceTimersByTimeAsync(CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS * 2);
    expect(renew).toHaveBeenCalledTimes(2);
    expect(lease?.leaseLostSignal.aborted).toBe(false);
  });

  it('does not override a completed request when release fails', async () => {
    const lease = await startLease();
    vi.spyOn(ChatGenerationLeaseCache.prototype, 'release').mockRejectedValueOnce(
      new Error('redis down')
    );
    await expect(lease?.release()).resolves.toBeUndefined();
  });

  it('allows generation without renewal or release when acquiring the lease fails', async () => {
    vi.spyOn(ChatGenerationLeaseCache.prototype, 'tryAcquire').mockRejectedValueOnce(
      new Error('Redis unavailable')
    );
    const renew = vi.spyOn(ChatGenerationLeaseCache.prototype, 'renew');
    const releaseLease = vi.spyOn(ChatGenerationLeaseCache.prototype, 'release');
    const lease = await startLease();
    expect(lease?.release).toBeTypeOf('function');
    expect(await lease?.updateRecovery({ reusePreviousAi: true })).toBe(false);
    await vi.advanceTimersByTimeAsync(CHAT_GENERATION_LEASE_TTL_MS * 2);
    await expect(lease?.release()).resolves.toBeUndefined();
    await expect(lease?.release()).resolves.toBeUndefined();
    expect(renew).not.toHaveBeenCalled();
    expect(releaseLease).not.toHaveBeenCalled();
  });

  it.each([1, 0])(
    'allows generation at the default 3-second deadline and ignores a late %j response',
    async (lateResponse) => {
      const pending = Promise.withResolvers<[number, null]>();
      const redis = getRedisRuntime().getCommandConnection() as any;
      const evalScript = vi.spyOn(redis, 'eval').mockClear().mockReturnValueOnce(pending.promise);
      const renew = vi.spyOn(ChatGenerationLeaseCache.prototype, 'renew');
      const releaseLease = vi.spyOn(ChatGenerationLeaseCache.prototype, 'release');
      let settled = false;
      const generation = startLease().then((lease) => {
        settled = true;
        return lease;
      });

      await vi.advanceTimersByTimeAsync(2999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      const lease = await generation;
      expect(lease?.release).toBeTypeOf('function');

      pending.resolve([lateResponse, null]);
      await vi.advanceTimersByTimeAsync(CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS * 2);
      await expect(lease?.release()).resolves.toBeUndefined();
      expect(evalScript).toHaveBeenCalledOnce();
      expect(renew).not.toHaveBeenCalled();
      expect(releaseLease).not.toHaveBeenCalled();
    }
  );

  it('rejects an occupied response received just before the acquisition deadline', async () => {
    const pending = Promise.withResolvers<[number, null]>();
    const redis = getRedisRuntime().getCommandConnection() as any;
    vi.spyOn(redis, 'eval').mockReturnValueOnce(pending.promise);
    const generation = startLease();
    await vi.advanceTimersByTimeAsync(2999);
    pending.resolve([0, null]);
    await expect(generation).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
  });

  it('allows only one renewal in flight while Redis is slow', async () => {
    await startLease();
    const pending = Promise.withResolvers<boolean>();
    const renew = vi
      .spyOn(ChatGenerationLeaseCache.prototype, 'renew')
      .mockReturnValueOnce(pending.promise);
    vi.advanceTimersByTime(CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS * 2);
    expect(renew).toHaveBeenCalledOnce();
    pending.resolve(true);
    await Promise.resolve();
  });

  it('preserves a new stop when a timed-out acquisition actually executes after fail-open', async () => {
    const redis = getRedisRuntime().getCommandConnection() as any;
    const execute = redis.eval.getMockImplementation();
    const pending = Promise.withResolvers<unknown>();
    let queued: any[] = [];
    const evalScript = vi
      .spyOn(redis, 'eval')
      .mockClear()
      .mockImplementationOnce((...args: any[]) => {
        queued = args;
        return pending.promise;
      });
    const generation = startLease();
    await vi.advanceTimersByTimeAsync(3000);
    const lease = await generation;
    expect(lease?.release).toBeTypeOf('function');

    await setAgentRuntimeStop(params);
    // 实际执行迟到脚本的 Redis 副作用，而非仅返回一个成功响应。
    pending.resolve(await execute(...queued));
    await pending.promise;
    await vi.advanceTimersByTimeAsync(0);
    expect(await redis.get(key)).toBeTruthy();
    expect(evalScript).toHaveBeenCalledOnce();

    const controller = await createChatStopController(params);
    try {
      expect(controller.checkIsStopping()).toBe(true);
    } finally {
      await controller.cleanup();
    }
  });

  it('preserves a replacement stop when confirmed-acquisition cleanup times out and executes late', async () => {
    await setAgentRuntimeStop(params);
    const redis = getRedisRuntime().getCommandConnection() as any;
    const execute = redis.eval.getMockImplementation();
    const pending = Promise.withResolvers<unknown>();
    let queued: any[] = [];
    vi.spyOn(redis, 'eval')
      .mockImplementationOnce((...args: any[]) => execute(...args))
      .mockImplementationOnce((...args: any[]) => {
        queued = args;
        return pending.promise;
      });
    const generation = startLease();
    await vi.advanceTimersByTimeAsync(0);
    await setAgentRuntimeStop(params);
    await vi.advanceTimersByTimeAsync(3000);
    const lease = await generation;
    expect(lease?.release).toBeTypeOf('function');

    pending.resolve(await execute(...queued));
    await pending.promise;
    expect(await shouldWorkflowStop(params)).toBe(true);
    await lease?.release();
  });

  it('batch reads deduplicated chat IDs and isolates different resources', async () => {
    const lease = await startLease();
    const redis = getRedisRuntime().getCommandConnection() as any;
    redis.mget.mockClear();
    const statuses = await getChatGenerationStatuses({
      ...params,
      chatIds: ['chat-1', 'idle', 'chat-1']
    });
    expect([...statuses]).toEqual([
      ['chat-1', ChatGenerateStatusEnum.generating],
      ['idle', ChatGenerateStatusEnum.done]
    ]);
    expect(redis.mget).toHaveBeenCalledOnce();
    expect(
      (await getChatGenerationStatuses({ ...params, sourceId: 'other', chatIds: ['chat-1'] })).get(
        'chat-1'
      )
    ).toBe(ChatGenerateStatusEnum.done);
    await lease?.release();
    expect(
      (await getChatGenerationStatuses({ ...params, chatIds: ['chat-1'] })).get('chat-1')
    ).toBe(ChatGenerateStatusEnum.done);
  });

  it('returns an empty status map without a Redis request', async () => {
    const redis = getRedisRuntime().getCommandConnection() as any;
    redis.mget.mockClear();
    expect((await getChatGenerationStatuses({ ...params, chatIds: [] })).size).toBe(0);
    expect(redis.mget).not.toHaveBeenCalled();
  });

  it('reports expired or unreadable leases as idle and recovers on the next read', async () => {
    const redis = getRedisRuntime().getCommandConnection() as any;
    await redis.set(key, 'abandoned', 'PX', 100);
    await vi.advanceTimersByTimeAsync(101);
    expect(
      (await getChatGenerationStatuses({ ...params, chatIds: ['chat-1'] })).get('chat-1')
    ).toBe(ChatGenerateStatusEnum.done);
    await startLease();
    vi.spyOn(ChatGenerationLeaseCache.prototype, 'getTokens').mockRejectedValueOnce(
      new Error('Redis unavailable')
    );
    const statuses = await getChatGenerationStatuses({
      ...params,
      chatIds: ['chat-1', 'idle', 'chat-1']
    });
    expect([...statuses]).toEqual([
      ['chat-1', ChatGenerateStatusEnum.done],
      ['idle', ChatGenerateStatusEnum.done]
    ]);
    expect(
      (await getChatGenerationStatuses({ ...params, chatIds: ['chat-1'] })).get('chat-1')
    ).toBe(ChatGenerateStatusEnum.generating);
  });

  it('treats an empty lease value as idle', async () => {
    await (getRedisRuntime().getCommandConnection() as any).set(key, '');
    expect(
      (await getChatGenerationStatuses({ ...params, chatIds: ['chat-1'] })).get('chat-1')
    ).toBe(ChatGenerateStatusEnum.done);
  });

  it('propagates lease read errors when fallback is disabled and recovers on the next read', async () => {
    await startLease();
    const error = new Error('Redis unavailable');
    vi.spyOn(ChatGenerationLeaseCache.prototype, 'getTokens').mockRejectedValueOnce(error);
    await expect(
      getChatGenerationStatuses({ ...params, chatIds: ['chat-1'], fallbackOnError: false })
    ).rejects.toBe(error);
    expect(
      (
        await getChatGenerationStatuses({ ...params, chatIds: ['chat-1'], fallbackOnError: false })
      ).get('chat-1')
    ).toBe(ChatGenerateStatusEnum.generating);
  });

  it('propagates Redis read timeouts after DAL retries when fallback is disabled', async () => {
    const redis = getRedisRuntime().getCommandConnection() as any;
    const pending = Promise.withResolvers<(string | null)[]>();
    vi.spyOn(redis, 'mget')
      .mockReturnValueOnce(pending.promise)
      .mockReturnValueOnce(pending.promise);
    const read = getChatGenerationStatuses({
      ...params,
      chatIds: ['chat-1'],
      fallbackOnError: false
    });
    const rejection = expect(read).rejects.toMatchObject({
      code: 'REDIS_OPERATION_TIMEOUT',
      attempt: 2
    });
    await vi.advanceTimersByTimeAsync(6000);
    await rejection;
    pending.resolve([null]);
    await pending.promise;
  });

  it('uses the same lease for equivalent Mongo source ID casing', async () => {
    await startLease({ ...params, sourceId: '507F1F77BCF86CD799439012' });
    const statuses = await getChatGenerationStatuses({
      ...params,
      sourceId: '507f1f77bcf86cd799439012',
      chatIds: [params.chatId]
    });
    expect(statuses.get(params.chatId)).toBe(ChatGenerateStatusEnum.generating);
  });

  it('binds explicit leaseToken and exposes it via getChatGenerationLeaseState', async () => {
    const lease = await startLease({
      ...params,
      responseChatItemId: 'resp-round-1',
      leaseToken: 'round-token-1'
    });
    expect(await getChatGenerationLeaseState(params)).toEqual({
      status: ChatGenerateStatusEnum.generating,
      token: 'round-token-1',
      runId: expect.any(String),
      epoch: 1
    });

    await lease?.release();
    expect(await getChatGenerationLeaseState(params)).toEqual({
      status: ChatGenerateStatusEnum.done,
      token: undefined
    });

    // 兼容旧版纯字符串 lease
    await (getRedisRuntime().getCommandConnection() as any).set(key, 'legacy-plain-token');
    expect(await getChatGenerationLeaseState(params)).toEqual({
      status: ChatGenerateStatusEnum.generating,
      token: 'legacy-plain-token'
    });
  });

  it('stores optional runId/epoch, supports HTTP handoff and Worker CAS takeover with transient error resilience', async () => {
    const httpLease = await startLease({
      ...params,
      responseChatItemId: 'resp-cas-1',
      leaseToken: 'http-token-1',
      runId: 'run-cas-1',
      epoch: 1
    });
    expect(httpLease).toBeDefined();

    const expectedValue = httpLease!.getLeaseValue();
    expect(await getChatGenerationLeaseState(params)).toEqual({
      status: ChatGenerateStatusEnum.generating,
      token: 'http-token-1',
      runId: 'run-cas-1',
      epoch: 1
    });

    // HTTP handoff stops HTTP renew timer without deleting the key in Redis or triggering leaseLostSignal
    const renewSpy = vi.spyOn(ChatGenerationLeaseCache.prototype, 'renew');
    httpLease!.handoff();
    await vi.advanceTimersByTimeAsync(CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS * 2);
    expect(renewSpy).not.toHaveBeenCalled();
    expect(httpLease!.leaseLostSignal.aborted).toBe(false);

    // CAS takeover with wrong expectedValue fails cleanly
    const failedTakeover = await takeoverChatGenerationLease({
      ...params,
      expectedValue: 'stale-value',
      recovery: { responseChatItemId: 'resp-cas-1' },
      runId: 'run-cas-1',
      epoch: 1
    });
    expect(failedTakeover.acquired).toBe(false);

    // CAS takeover with matching expectedValue rotates token while preserving runId/epoch
    const onLeaseLost = vi.fn();
    const workerLease = await takeoverChatGenerationLease({
      ...params,
      expectedValue,
      recovery: { responseChatItemId: 'resp-cas-1' },
      runId: 'run-cas-1',
      epoch: 1,
      onLeaseLost
    });
    releases.push(workerLease.release);
    expect(workerLease.acquired).toBe(true);
    expect(workerLease.leaseValue).toBeDefined();
    expect(workerLease.leaseValue).not.toBe(expectedValue);

    const stateAfterTakeover = await getChatGenerationLeaseState(params);
    expect(stateAfterTakeover.status).toBe(ChatGenerateStatusEnum.generating);
    expect(stateAfterTakeover.runId).toBe('run-cas-1');
    expect(stateAfterTakeover.epoch).toBe(1);
    // 轮次 token 保持不变以兼容滚动升级旧 Pod，通过 ownerId 实现完整字符串 CAS 隔离
    expect(stateAfterTakeover.token).toBe('http-token-1');
    expect(JSON.parse(workerLease.leaseValue!).ownerId).toEqual(expect.any(String));

    // HTTP releasing its stale token cannot delete Worker's rotated lease and reports false via releaseIfOwned
    await expect(httpLease!.releaseIfOwned()).resolves.toBe(false);
    await httpLease!.release();
    expect((await getChatGenerationLeaseState(params)).status).toBe(
      ChatGenerateStatusEnum.generating
    );

    // Transient Redis error during Worker renew MUST NOT trigger onLeaseLost
    renewSpy.mockRejectedValueOnce(new Error('ETIMEDOUT transient redis blip'));
    await vi.advanceTimersByTimeAsync(CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS);
    expect(onLeaseLost).not.toHaveBeenCalled();

    // Next tick succeeds normally after Redis recovers
    await vi.advanceTimersByTimeAsync(CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS);
    expect(onLeaseLost).not.toHaveBeenCalled();

    // Explicit CAS mismatch (e.g. lease overwritten/expired) triggers onLeaseLost
    await getRedisRuntime().getCommandConnection().set(key, 'someone-else-token');
    await vi.advanceTimersByTimeAsync(CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS);
    expect(onLeaseLost).toHaveBeenCalledTimes(1);
  });

  it('retains runId for run-scoped stop routing while marking streamResumeEnabled=false for non-streaming requests, and reports releaseIfOwned=true when owned', async () => {
    const nonStreamLease = await startLease({
      ...params,
      responseChatItemId: 'resp-nonstream-1',
      leaseToken: 'nonstream-token-1',
      runId: 'run-nonstream-stop-routing',
      streamResumeEnabled: false
    });
    expect(nonStreamLease).toBeDefined();

    const state = await getChatGenerationLeaseState(params);
    expect(state).toEqual({
      status: ChatGenerateStatusEnum.generating,
      token: 'nonstream-token-1',
      runId: 'run-nonstream-stop-routing',
      epoch: 1,
      streamResumeEnabled: false
    });

    await expect(nonStreamLease!.releaseIfOwned()).resolves.toBe(true);
    // 幂等复用首次释放结果，且已释放后租约进入 done
    await expect(nonStreamLease!.releaseIfOwned()).resolves.toBe(true);
    expect((await getChatGenerationLeaseState(params)).status).toBe(ChatGenerateStatusEnum.done);
  });

  it('keeps fail-open degradation for normal generation while rejecting cancelChatActiveInterrupts with zero DB writes on cache-layer Redis failures', async () => {
    const deleteSpy = vi.spyOn(chatCheckpointService, 'deleteByChat');
    const findSpy = vi.spyOn(chatCheckpointService, 'findByChat');

    // 1) 普通生成（默认 fallbackOnError=true）在 tryAcquire 抛错时仍返回降级空句柄保持可用性
    vi.spyOn(ChatGenerationLeaseCache.prototype, 'tryAcquire').mockRejectedValueOnce(
      new Error('redis write unavailable')
    );
    const degradedHandle = await tryStartChatGenerationLease(params);
    expect(degradedHandle).toBeDefined();
    expect(degradedHandle!.getLeaseValue()).toBe('');

    // 2) 严格租约模式（fallbackOnError=false）必须透传缓存层异常，绝不返回空句柄
    vi.spyOn(ChatGenerationLeaseCache.prototype, 'tryAcquire').mockRejectedValueOnce(
      new Error('redis write unavailable')
    );
    await expect(
      tryStartChatGenerationLease({ ...params, fallbackOnError: false })
    ).rejects.toThrow('redis write unavailable');

    // 3) cancelChatActiveInterrupts 真实调用链：从缓存层注入 getTokens + tryAcquire 拒绝，断言零断点查询与删除写入
    vi.spyOn(ChatGenerationLeaseCache.prototype, 'getTokens').mockRejectedValueOnce(
      new Error('redis read unavailable')
    );
    await expect(cancelChatActiveInterrupts(params)).rejects.toBe(ChatErrEnum.chatIsGenerating);
    expect(findSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();

    // 4) getTokens 空闲但 tryAcquire 抛错时，取消同样必须拒绝进入清理事务
    vi.spyOn(ChatGenerationLeaseCache.prototype, 'tryAcquire').mockRejectedValueOnce(
      new Error('redis acquire unavailable')
    );
    await expect(cancelChatActiveInterrupts(params)).rejects.toBe(ChatErrEnum.chatIsGenerating);
    expect(findSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();
  });
});

describe('createGenerationLeaseReleaser', () => {
  it('runs the underlying release callback at most once across concurrent callers', async () => {
    const release = vi.fn(async () => {});
    const releaseOnce = createGenerationLeaseReleaser(() => release);

    await Promise.all([releaseOnce(), releaseOnce()]);
    await releaseOnce();

    expect(release).toHaveBeenCalledTimes(1);
  });

  it('resolves without throwing when no lease callback exists or when release rejects', async () => {
    const missingReleaseOnce = createGenerationLeaseReleaser(() => undefined);
    await expect(missingReleaseOnce()).resolves.toBeUndefined();

    const failingRelease = vi.fn(async () => {
      throw new Error('redis release failed');
    });
    const failingReleaseOnce = createGenerationLeaseReleaser(() => failingRelease);

    await expect(failingReleaseOnce()).resolves.toBeUndefined();
    await expect(failingReleaseOnce()).resolves.toBeUndefined();
    expect(failingRelease).toHaveBeenCalledTimes(1);
  });
});
