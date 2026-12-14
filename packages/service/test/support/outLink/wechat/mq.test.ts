import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  OutLinkActiveWechatDTO,
  OutLinkRepository
} from '@fastgpt/dal/db/repos/outLink/repo.type';
import { bullMQ } from '@fastgpt/dal/redis/bullmq';
import { TimerIdEnum } from '@fastgpt/service/common/system/timerLock/constants';
import { resetDalRepoOverrides } from '../../../utils/dalRepoMock';

const mocks = vi.hoisted(() => ({
  getWorker: vi.fn(),
  getQueue: vi.fn(),
  getUpdates: vi.fn(),
  findActiveWechatByShareId: vi.fn<OutLinkRepository['findActiveWechatByShareId']>(),
  existsActiveWechatByShareId: vi.fn<OutLinkRepository['existsActiveWechatByShareId']>(),
  listOnlineWechatShareIds: vi.fn<OutLinkRepository['listOnlineWechatShareIds']>(),
  existsWechatCursorBinding: vi.fn<OutLinkRepository['existsWechatCursorBinding']>(),
  advanceWechatSyncBuf: vi.fn<OutLinkRepository['advanceWechatSyncBuf']>(),
  markWechatPollingError: vi.fn<OutLinkRepository['markWechatPollingError']>(),
  wechatOutlinkProvider: vi.fn(),
  increment: vi.fn(),
  clear: vi.fn(),
  queueAdd: vi.fn(),
  setCron: vi.fn(),
  checkTimerLock: vi.fn(),
  outLinkRepoOverrides: {} as Partial<OutLinkRepository>,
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

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('../../../utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'OutLinkRepository',
    overrides: mocks.outLinkRepoOverrides
  });
});

vi.mock('@fastgpt/service/support/outLink/wechat/provider', () => ({
  wechatOutlinkProvider: mocks.wechatOutlinkProvider
}));

vi.mock('@fastgpt/service/common/system/cron', () => ({
  setCron: mocks.setCron
}));

vi.mock('@fastgpt/service/common/system/timerLock/utils', () => ({
  checkTimerLock: mocks.checkTimerLock
}));

vi.mock('@fastgpt/dal/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/redis/caches')>();
  return {
    ...actual,
    wechatPollingFailureCache: {
      increment: mocks.increment,
      clear: mocks.clear
    }
  };
});

vi.mock('@fastgpt/global/common/system/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/global/common/system/utils')>();
  return {
    ...actual,
    retryFn: vi.fn(async (callback: () => Promise<unknown>) => callback())
  };
});

import {
  initWechatPollWorker,
  wechatPollingReconcileCron
} from '@fastgpt/service/support/outLink/wechat/mq';
import { ILinkClient } from '@fastgpt/service/support/outLink/wechat/ilinkClient';
import { WechatRequestPolicyError } from '@fastgpt/service/support/outLink/wechat/request';
import { getWechatBindingKey } from '@fastgpt/service/support/outLink/wechat/utils';

const bindingId = 'eab36734-81b6-4346-a623-fd3821712cd6';
const login = { token: 'token', loginTime: '2026-11-22T07:00:00.000Z' };
const bindingKey = getWechatBindingKey(login);
const outLink: OutLinkActiveWechatDTO = {
  _id: '507f1f77bcf86cd799439011',
  shareId: 'share-1',
  app: {
    status: 'online',
    ...login,
    bindingId,
    baseUrl: 'https://ilinkai.weixin.qq.com',
    syncBuf: 'cursor'
  }
};

const currentBinding = {
  token: outLink.app.token,
  baseUrl: outLink.app.baseUrl,
  loginTime: outLink.app.loginTime
};

const job = {
  id: 'job-1',
  data: { shareId: 'share-1' }
};

describe('Wechat polling worker and reconcile cron', () => {
  const workers: Array<{
    processor: (job: any) => Promise<unknown>;
    on: ReturnType<typeof vi.fn>;
  }> = [];

  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(mocks.outLinkRepoOverrides);
    mocks.outLinkRepoOverrides.findActiveWechatByShareId = mocks.findActiveWechatByShareId;
    mocks.outLinkRepoOverrides.existsActiveWechatByShareId = mocks.existsActiveWechatByShareId;
    mocks.outLinkRepoOverrides.listOnlineWechatShareIds = mocks.listOnlineWechatShareIds;
    mocks.outLinkRepoOverrides.existsWechatCursorBinding = mocks.existsWechatCursorBinding;
    mocks.outLinkRepoOverrides.advanceWechatSyncBuf = mocks.advanceWechatSyncBuf;
    mocks.outLinkRepoOverrides.markWechatPollingError = mocks.markWechatPollingError;
    workers.length = 0;

    vi.spyOn(bullMQ, 'getWorker').mockImplementation(mocks.getWorker);
    vi.spyOn(bullMQ, 'getQueue').mockImplementation(mocks.getQueue);
    mocks.getWorker.mockImplementation((_queueName: string, processor: any) => {
      const on = vi.fn();
      workers.push({ processor, on });
      return { on };
    });
    mocks.getQueue.mockReturnValue({
      add: mocks.queueAdd,
      remove: vi.fn()
    });
    mocks.listOnlineWechatShareIds.mockResolvedValue([]);
    mocks.findActiveWechatByShareId.mockResolvedValue(outLink);
    mocks.existsActiveWechatByShareId.mockResolvedValue(true);
    mocks.existsWechatCursorBinding.mockResolvedValue(true);
    mocks.advanceWechatSyncBuf.mockResolvedValue(true);
    mocks.markWechatPollingError.mockResolvedValue(true);
    vi.spyOn(ILinkClient.prototype, 'getUpdates').mockImplementation(mocks.getUpdates);
    mocks.getUpdates.mockResolvedValue({ ret: 0, msgs: [] });
    mocks.increment.mockResolvedValue(1);
    mocks.clear.mockResolvedValue(true);
    mocks.queueAdd.mockImplementation(async (_name, _data, { jobId }) => ({ id: jobId }));
    mocks.checkTimerLock.mockResolvedValue(true);
  });

  afterEach(() => vi.restoreAllMocks());

  const getPollProcessor = async () => {
    await initWechatPollWorker();
    return workers[0]?.processor;
  };

  it('initializes both poll and reply workers without scanning channels on startup', async () => {
    await initWechatPollWorker();
    expect(mocks.getWorker).toHaveBeenCalledTimes(2);
    for (const queueName of ['wechatPoll', 'wechatReply']) {
      expect(mocks.getWorker).toHaveBeenCalledWith(
        queueName,
        expect.any(Function),
        expect.objectContaining({ concurrency: 1000 })
      );
    }
    expect(mocks.listOnlineWechatShareIds).not.toHaveBeenCalled();
  });

  it('reconciles online channels every 10 minutes only when the timer lock is acquired', async () => {
    wechatPollingReconcileCron();
    expect(mocks.setCron).toHaveBeenCalledWith({
      time: '*/10 * * * *',
      cb: expect.any(Function)
    });
    const callback = mocks.setCron.mock.calls[0]?.[0]?.cb;

    mocks.checkTimerLock.mockResolvedValueOnce(false);
    await callback();
    expect(mocks.listOnlineWechatShareIds).not.toHaveBeenCalled();

    mocks.checkTimerLock.mockResolvedValueOnce(true);
    mocks.listOnlineWechatShareIds.mockResolvedValueOnce(['share-1', 'share-2']);
    await callback();

    expect(mocks.checkTimerLock).toHaveBeenLastCalledWith({
      timerId: TimerIdEnum.wechatPollingReconcile,
      lockMinuted: 8
    });
    expect(mocks.queueAdd).toHaveBeenCalledWith(
      'wechatPublishPoll',
      { shareId: 'share-1' },
      expect.objectContaining({
        jobId: 'wechat-poll:share-1',
        removeOnComplete: true,
        removeOnFail: true
      })
    );
    expect(mocks.queueAdd).toHaveBeenCalledWith(
      'wechatPublishPoll',
      { shareId: 'share-2' },
      expect.objectContaining({ jobId: 'wechat-poll:share-2' })
    );
  });

  it('rechecks a stopped channel and resumes only if it was rebound', async () => {
    mocks.findActiveWechatByShareId.mockResolvedValue(null);
    mocks.existsActiveWechatByShareId.mockResolvedValue(false);
    const processor = await getPollProcessor();
    await expect(processor?.(job)).resolves.toBe('stopped');
    expect(mocks.getUpdates).not.toHaveBeenCalled();

    const completed = workers[0].on.mock.calls.find(([event]) => event === 'completed')?.[1];
    const finishedJob = { ...job, name: 'wechatPublishPoll' };
    await completed(finishedJob, 'stopped');
    expect(mocks.queueAdd).not.toHaveBeenCalled();

    mocks.existsActiveWechatByShareId.mockResolvedValue(true);
    await completed(finishedJob, 'stopped');
    expect(mocks.queueAdd).toHaveBeenCalledWith(
      'wechatPublishPoll',
      { shareId: outLink.shareId },
      expect.objectContaining({
        jobId: `wechat-poll:${outLink.shareId}`,
        removeOnComplete: true,
        removeOnFail: true
      })
    );
  });

  it('pauses polling for a legacy channel with a disallowed server address', async () => {
    const baseUrl = 'https://example.invalid';
    mocks.findActiveWechatByShareId.mockResolvedValue({
      ...outLink,
      app: { ...outLink.app, baseUrl }
    });
    const processor = await getPollProcessor();

    await expect(processor?.(job)).rejects.toThrow('outside the allowed endpoints');
    expect(mocks.getUpdates).not.toHaveBeenCalled();
    expect(mocks.markWechatPollingError).toHaveBeenCalledWith({
      shareId: outLink.shareId,
      binding: { ...currentBinding, baseUrl },
      lastError: 'invalid_url'
    });
    expect(mocks.logger.error).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'Wechat getUpdates blocked by policy, stop polling',
      expect.objectContaining({ shareId: outLink.shareId, reason: 'invalid_url' })
    );
  });

  it('pauses polling immediately for an address policy rejection', async () => {
    const rejection = new WechatRequestPolicyError('private_address');
    mocks.getUpdates.mockRejectedValue(rejection);
    const processor = await getPollProcessor();

    await expect(processor?.(job)).rejects.toBe(rejection);
    expect(mocks.increment).not.toHaveBeenCalled();
    expect(mocks.markWechatPollingError).toHaveBeenCalledWith({
      shareId: outLink.shareId,
      binding: currentBinding,
      lastError: 'private_address'
    });
    expect(mocks.logger.error).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'Wechat getUpdates blocked by policy, stop polling',
      expect.objectContaining({ shareId: outLink.shareId, reason: 'private_address' })
    );
  });

  it.each([
    { errcode: -14, errmsg: 'session timeout: upstream-secret-payload' },
    { ret: -14, errmsg: 'session timeout: upstream-secret-payload' }
  ])(
    'stops polling immediately as warn without errmsg when session is expired (%j)',
    async (resp) => {
      mocks.getUpdates.mockResolvedValue(resp);
      const processor = await getPollProcessor();

      await expect(processor?.(job)).resolves.toBe('stopped');
      expect(mocks.increment).not.toHaveBeenCalled();
      expect(mocks.markWechatPollingError).toHaveBeenCalledWith({
        shareId: outLink.shareId,
        binding: currentBinding,
        lastError: 'session_expired'
      });
      expect(mocks.clear).toHaveBeenCalledWith('share-1', bindingKey);
      expect(mocks.logger.error).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith('Wechat session expired, stop polling', {
        shareId: 'share-1',
        ret: resp.ret,
        errcode: resp.errcode
      });
      expect(JSON.stringify(mocks.logger.warn.mock.calls)).not.toContain('upstream-secret-payload');
    }
  );

  it('keeps committed session_expired status and stopped result even when failure cache clear fails', async () => {
    mocks.getUpdates.mockResolvedValue({ errcode: -14, errmsg: 'session timeout' });
    mocks.clear.mockRejectedValueOnce(new Error('redis unavailable'));
    const processor = await getPollProcessor();

    await expect(processor?.(job)).resolves.toBe('stopped');
    expect(mocks.markWechatPollingError).toHaveBeenCalledWith({
      shareId: outLink.shareId,
      binding: currentBinding,
      lastError: 'session_expired'
    });
    expect(mocks.logger.error).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'Failed to clear Wechat polling failure cache',
      expect.objectContaining({ shareId: 'share-1' })
    );
  });

  it.each([1, 5])(
    'counts transport failures and applies the threshold (count %d)',
    async (count) => {
      const rejection = new Error('network temporarily unavailable');
      mocks.getUpdates.mockRejectedValue(rejection);
      mocks.increment.mockResolvedValue(count);
      const processor = await getPollProcessor();

      await expect(processor?.(job)).rejects.toBe(rejection);
      expect(mocks.increment).toHaveBeenCalledWith(outLink.shareId, bindingKey);
      if (count < 5) {
        expect(mocks.markWechatPollingError).not.toHaveBeenCalled();
        expect(mocks.logger.error).not.toHaveBeenCalled();
        expect(mocks.logger.warn).toHaveBeenCalledWith(
          'Wechat getUpdates polling failed, will retry',
          expect.objectContaining({ shareId: outLink.shareId, failures: count })
        );
      } else {
        expect(mocks.markWechatPollingError).toHaveBeenCalledWith({
          shareId: outLink.shareId,
          binding: currentBinding,
          lastError: 'request_failed'
        });
        expect(mocks.logger.error).toHaveBeenCalledTimes(1);
        expect(mocks.logger.error).toHaveBeenCalledWith(
          'Too many failures, stop polling',
          expect.objectContaining({ shareId: outLink.shareId, failures: 5 })
        );
      }
    }
  );

  it('uses the atomic cache increment for API failures without error alert or errmsg before threshold', async () => {
    mocks.getUpdates.mockResolvedValue({ ret: 500, errmsg: 'upstream-secret-detail' });
    mocks.increment.mockResolvedValue(2);
    const processor = await getPollProcessor();

    await expect(processor?.(job)).rejects.toThrow('getUpdates API error: ret=500');
    expect(mocks.increment).toHaveBeenCalledWith('share-1', bindingKey);
    expect(mocks.clear).not.toHaveBeenCalled();
    expect(mocks.logger.error).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalledWith('Wechat getUpdates polling failed, will retry', {
      shareId: 'share-1',
      failures: 2,
      ret: 500,
      errcode: undefined
    });
    expect(JSON.stringify(mocks.logger.warn.mock.calls)).not.toContain('upstream-secret-detail');
  });

  it('still emits the stop-polling error alert when failure cache clear fails after CAS commit', async () => {
    mocks.getUpdates.mockResolvedValue({ ret: 500, errmsg: 'upstream-secret-detail' });
    mocks.increment.mockResolvedValue(5);
    mocks.clear.mockRejectedValueOnce(new Error('redis unavailable'));
    const processor = await getPollProcessor();

    await expect(processor?.(job)).rejects.toThrow('getUpdates API error: ret=500');
    expect(mocks.markWechatPollingError).toHaveBeenCalledWith({
      shareId: outLink.shareId,
      binding: currentBinding,
      lastError: 'request_failed'
    });
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'Failed to clear Wechat polling failure cache',
      expect.objectContaining({ shareId: outLink.shareId })
    );
    expect(mocks.logger.error).toHaveBeenCalledTimes(1);
    expect(mocks.logger.error).toHaveBeenCalledWith('Too many failures, stop polling', {
      shareId: outLink.shareId,
      failures: 5,
      ret: 500,
      errcode: undefined
    });
    expect(JSON.stringify(mocks.logger.error.mock.calls)).not.toContain('upstream-secret-detail');
  });

  it('clears the failure window after a successful poll', async () => {
    mocks.getUpdates.mockResolvedValue({ ret: 0, msgs: [], get_updates_buf: 'next-cursor' });
    const processor = await getPollProcessor();

    await expect(processor?.(job)).resolves.toBe('idle');
    expect(mocks.clear).toHaveBeenCalledWith('share-1', bindingKey);
    expect(mocks.advanceWechatSyncBuf).toHaveBeenCalledWith({
      shareId: outLink.shareId,
      binding: currentBinding,
      expectedSyncBuf: 'cursor',
      nextSyncBuf: 'next-cursor'
    });
  });

  it('aborts enqueue and cursor advancement when clearing failure cache fails on a healthy poll', async () => {
    const clearError = new Error('redis unavailable');
    mocks.clear.mockRejectedValueOnce(clearError);
    mocks.getUpdates.mockResolvedValue({
      ret: 0,
      get_updates_buf: 'next-cursor',
      msgs: [
        {
          message_type: 1,
          message_id: 'message-1',
          from_user_id: 'user-1',
          item_list: [{ type: 1, text_item: { text: 'hello' } }]
        }
      ]
    });
    const processor = await getPollProcessor();

    await expect(processor?.(job)).rejects.toBe(clearError);
    expect(mocks.increment).not.toHaveBeenCalled();
    expect(mocks.queueAdd).not.toHaveBeenCalled();
    expect(mocks.advanceWechatSyncBuf).not.toHaveBeenCalled();
  });

  it('continues after a local long-poll timeout without changing the failure count', async () => {
    mocks.getUpdates.mockResolvedValue(undefined);
    const processor = await getPollProcessor();

    await expect(processor?.(job)).resolves.toBe('idle');
    expect(mocks.increment).not.toHaveBeenCalled();
    expect(mocks.clear).not.toHaveBeenCalled();
    expect(mocks.advanceWechatSyncBuf).not.toHaveBeenCalled();
    expect(mocks.markWechatPollingError).not.toHaveBeenCalled();
  });

  it('ignores a poll response that arrives after the worker hard deadline', async () => {
    vi.useFakeTimers();
    try {
      const response = Promise.withResolvers<{ ret: number; get_updates_buf: string }>();
      const requestStarted = Promise.withResolvers<void>();
      mocks.getUpdates.mockImplementation(() => {
        requestStarted.resolve();
        return response.promise;
      });
      const processor = await getPollProcessor();
      const poll = processor?.(job);
      await requestStarted.promise;

      const timedOut = expect(poll).rejects.toThrow('Poll job hard timeout');
      await vi.advanceTimersByTimeAsync(120_000);
      await timedOut;
      response.resolve({ ret: 0, get_updates_buf: 'late-cursor' });
      await vi.advanceTimersByTimeAsync(0);

      expect(mocks.clear).not.toHaveBeenCalled();
      expect(mocks.advanceWechatSyncBuf).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates a failure that arrives after the channel has been rebound', async () => {
    const response = Promise.withResolvers<never>();
    const requestStarted = Promise.withResolvers<void>();
    const reboundLogin = { token: 'rebound-token', loginTime: '2026-11-22T08:00:00.000Z' };
    const reboundKey = getWechatBindingKey(reboundLogin);
    const failure = new Error('transport unavailable');
    mocks.getUpdates
      .mockImplementationOnce(() => {
        requestStarted.resolve();
        return response.promise;
      })
      .mockRejectedValueOnce(failure);
    const processor = await getPollProcessor();
    const oldPoll = processor?.(job);
    await requestStarted.promise;

    mocks.findActiveWechatByShareId.mockResolvedValue({
      ...outLink,
      app: { ...outLink.app, ...reboundLogin }
    });
    const lateFailure = expect(oldPoll).rejects.toBe(failure);
    response.reject(failure);
    await lateFailure;
    await expect(processor?.(job)).rejects.toBe(failure);

    expect(mocks.increment.mock.calls).toEqual([
      [outLink.shareId, bindingKey],
      [outLink.shareId, reboundKey]
    ]);
  });

  it.each([
    {
      name: 'bound channel',
      app: outLink.app,
      expectedJobId: `wechat-reply:share-1:${bindingKey}:18446744073709551615`
    },
    {
      name: 'legacy channel without bindingId',
      app: { ...outLink.app, bindingId: undefined },
      expectedJobId: 'wechat-reply:share-1:18446744073709551615'
    }
  ])('keeps rich message items and reply job ID for a $name', async ({ app, expectedJobId }) => {
    mocks.findActiveWechatByShareId.mockResolvedValue({ ...outLink, app });
    const items = [{ type: 1, text_item: { text: 'hello' } }];
    mocks.getUpdates.mockResolvedValue({
      ret: 0,
      msgs: [
        {
          message_type: 1,
          message_id: '18446744073709551615',
          from_user_id: 'user-1',
          context_token: 'context-token',
          item_list: items
        }
      ]
    });
    const processor = await getPollProcessor();

    await expect(processor?.(job)).resolves.toBe('messages');
    expect(mocks.queueAdd).toHaveBeenCalledWith(
      'wechatPublishReply',
      {
        shareId: 'share-1',
        bindingKey,
        userId: 'user-1',
        items,
        contextToken: 'context-token',
        lastMsgId: '18446744073709551615'
      },
      {
        jobId: expectedJobId,
        backoff: { type: 'fixed', delay: 2000 }
      }
    );
  });

  it('clears the counter and marks the channel after the threshold', async () => {
    mocks.getUpdates.mockResolvedValue({ ret: 500, errmsg: 'upstream failed' });
    mocks.increment.mockResolvedValue(5);
    const processor = await getPollProcessor();

    await expect(processor?.(job)).rejects.toThrow('getUpdates API error: ret=500');
    expect(mocks.markWechatPollingError).toHaveBeenCalledWith({
      shareId: outLink.shareId,
      binding: currentBinding,
      lastError: 'request_failed'
    });
    expect(mocks.clear).toHaveBeenCalledWith('share-1', bindingKey);
  });

  it.each(['enqueue', 'cursor save'] as const)(
    'retries the same reply key if %s fails',
    async (phase) => {
      const error = new Error(`${phase} unavailable`);
      if (phase === 'enqueue') {
        mocks.queueAdd.mockRejectedValueOnce(error);
      } else {
        mocks.advanceWechatSyncBuf.mockRejectedValueOnce(error);
      }
      mocks.getUpdates.mockResolvedValue({
        ret: 0,
        get_updates_buf: 'next-cursor',
        msgs: [
          {
            message_type: 1,
            message_id: 'message-1',
            from_user_id: 'user-1',
            item_list: [{ type: 1, text_item: { text: 'hello' } }]
          }
        ]
      });
      const processor = await getPollProcessor();

      await expect(processor?.(job)).rejects.toBe(error);
      expect(mocks.advanceWechatSyncBuf).toHaveBeenCalledTimes(phase === 'enqueue' ? 0 : 1);

      await expect(processor?.(job)).resolves.toBe('messages');
      const opts = {
        jobId: `wechat-reply:${outLink.shareId}:${bindingKey}:message-1`,
        backoff: { type: 'fixed', delay: 2000 }
      };
      expect(mocks.queueAdd.mock.calls).toEqual([
        ['wechatPublishReply', expect.any(Object), opts],
        ['wechatPublishReply', expect.any(Object), opts]
      ]);
      expect(mocks.advanceWechatSyncBuf).toHaveBeenLastCalledWith({
        shareId: outLink.shareId,
        binding: currentBinding,
        expectedSyncBuf: 'cursor',
        nextSyncBuf: 'next-cursor'
      });
    }
  );

  it('does not enqueue or write a cursor after the polling binding is replaced', async () => {
    mocks.existsWechatCursorBinding.mockResolvedValueOnce(false);
    mocks.getUpdates.mockResolvedValue({
      ret: 0,
      get_updates_buf: 'next-cursor',
      msgs: [
        {
          message_type: 1,
          message_id: 'message-1',
          from_user_id: 'user-1',
          item_list: [{ type: 1, text_item: { text: 'hello' } }]
        }
      ]
    });
    const processor = await getPollProcessor();

    await expect(processor?.(job)).resolves.toBe('stopped');

    expect(mocks.existsWechatCursorBinding).toHaveBeenCalledWith({
      shareId: outLink.shareId,
      binding: currentBinding,
      expectedSyncBuf: 'cursor'
    });
    expect(mocks.queueAdd).not.toHaveBeenCalled();
    expect(mocks.advanceWechatSyncBuf).not.toHaveBeenCalled();
  });

  it('preserves reply failure record while logging policy rejection as warn', async () => {
    const policyError = new WechatRequestPolicyError('invalid_url');
    mocks.wechatOutlinkProvider.mockRejectedValueOnce(policyError);
    await initWechatPollWorker();
    const replyProcessor = workers[1]?.processor;
    const replyJob = {
      id: 'reply-1',
      data: {
        shareId: 'share-1',
        userId: 'user-1',
        contextToken: 'context-1',
        lastMsgId: 'msg-1'
      }
    };

    await expect(replyProcessor?.(replyJob)).rejects.toBe(policyError);
    expect(mocks.logger.error).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'Wechat reply job rejected by policy',
      expect.objectContaining({ shareId: 'share-1', userId: 'user-1', lastMsgId: 'msg-1' })
    );

    const runtimeError = new Error('unexpected runtime failure');
    mocks.wechatOutlinkProvider.mockRejectedValueOnce(runtimeError);
    await expect(replyProcessor?.(replyJob)).rejects.toBe(runtimeError);
    expect(mocks.logger.error).toHaveBeenCalledWith(
      'Reply job failed',
      expect.objectContaining({ shareId: 'share-1', userId: 'user-1', lastMsgId: 'msg-1' })
    );
  });
});
