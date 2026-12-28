import { describe, expect, it, vi } from 'vitest';
import chatErr, { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { CHAT_TEST_DRAFT_RESUME_REQUIRED_ERROR } from '@fastgpt/global/core/workflow/checkpoint/type';
import {
  createCapturedStopHandlers,
  createInterruptSessionState,
  executeInterruptSubmit,
  invalidateInterruptSession,
  isInterruptSessionStale,
  isStaleInterruptSubmitError,
  requestStopAndAbortClient,
  runExclusiveInterruptCancel
} from '@/components/core/chat/ChatContainer/ChatBox/utils/stop';

describe('requestStopAndAbortClient', () => {
  it('aborts the client request after the stop signal is confirmed', async () => {
    const callOrder: string[] = [];
    const requestStop = vi.fn(async () => {
      callOrder.push('request-stop');
    });
    const abortClientRequest = vi.fn(() => {
      callOrder.push('abort-client');
    });

    await requestStopAndAbortClient({ requestStop, abortClientRequest });

    expect(callOrder).toEqual(['request-stop', 'abort-client']);
  });

  it('keeps the client request running when the stop signal fails', async () => {
    const error = new Error('stop signal failed');
    const abortClientRequest = vi.fn();

    await expect(
      requestStopAndAbortClient({
        requestStop: async () => Promise.reject(error),
        abortClientRequest
      })
    ).rejects.toBe(error);
    expect(abortClientRequest).not.toHaveBeenCalled();
  });

  it('waits for the active SSE stream to settle before running fallback client abort', async () => {
    const callOrder: string[] = [];
    const settleDeferred = Promise.withResolvers<void>();
    const requestStop = vi.fn(async () => {
      callOrder.push('request-stop');
    });
    const abortClientRequest = vi.fn(() => {
      callOrder.push('abort-client');
    });

    const stopPromise = requestStopAndAbortClient({
      requestStop,
      waitForStreamSettle: async () => {
        callOrder.push('wait-stream');
        await settleDeferred.promise;
        callOrder.push('stream-settled');
      },
      settleTimeoutMs: 1000,
      abortClientRequest
    });

    await vi.waitFor(() => expect(callOrder).toEqual(['request-stop', 'wait-stream']));
    expect(abortClientRequest).not.toHaveBeenCalled();

    settleDeferred.resolve();
    await stopPromise;

    expect(callOrder).toEqual(['request-stop', 'wait-stream', 'stream-settled', 'abort-client']);
  });

  it('falls back to client abort after settleTimeoutMs when the SSE stream stays open', async () => {
    const abortClientRequest = vi.fn();

    await requestStopAndAbortClient({
      requestStop: async () => undefined,
      waitForStreamSettle: () => new Promise<void>(() => {}),
      settleTimeoutMs: 25,
      abortClientRequest
    });

    expect(abortClientRequest).toHaveBeenCalledOnce();
  });

  it('only waits on and aborts controllers captured when stop was clicked', async () => {
    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const streamA = Promise.withResolvers<void>();
    const activeRef = {
      controller: controllerA,
      streamPromise: streamA.promise
    };
    const { waitForStreamSettle, abortClientRequest } = createCapturedStopHandlers({
      controllers: [activeRef.controller],
      streamPromises: [activeRef.streamPromise]
    });
    const stopConfirmation = Promise.withResolvers<void>();

    const stopPromise = requestStopAndAbortClient({
      requestStop: () => stopConfirmation.promise,
      waitForStreamSettle,
      settleTimeoutMs: 20,
      abortClientRequest
    });

    // 模拟在确认停止或等待窗口期间切换到仍在生成的会话 B。
    activeRef.controller = controllerB;
    activeRef.streamPromise = new Promise<void>(() => {});
    stopConfirmation.resolve();
    await stopPromise;

    expect(controllerA.signal.aborted).toBe(true);
    expect(controllerB.signal.aborted).toBe(false);
  });
});

describe('executeInterruptSubmit & invalidateInterruptSession', () => {
  it('discards late attach/draft fallback on terminate or unmount, checks stopEpoch staleness, and clears deferred refs', async () => {
    const session = createInterruptSessionState<{ text: string }>();
    type SubmitRes = { streamMode: 'existing' | 'attach'; acceptedInterruptIds: string[] };
    const makeSubmitArgs = (
      overrides: Partial<
        Parameters<typeof executeInterruptSubmit<{ text: string }, SubmitRes>>[0]
      > = {}
    ) => ({
      session,
      isSessionActive: () => true,
      answerId: 'int-1',
      submit: vi.fn(async () => ({ streamMode: 'existing' as const, acceptedInterruptIds: [] })),
      isStreamActive: () => false,
      isRoundPending: () => false,
      isChatTest: false,
      draftPromptInput: { text: 'draft' },
      onAccepted: vi.fn(),
      onRefreshRecords: vi.fn(async () => undefined),
      onAttachStream: vi.fn(() => false),
      onSendPrompt: vi.fn(),
      onError: vi.fn(),
      onSyncSubmitting: vi.fn(),
      ...overrides
    });

    // 1. 正在取消态入口直接拦截；卸载 resetCancelling 同步递增 epoch 并清空取消锁
    session.isCancelling = true;
    const blocked = makeSubmitArgs();
    await executeInterruptSubmit(blocked);
    expect(blocked.submit).not.toHaveBeenCalled();
    expect(blocked.onSyncSubmitting).not.toHaveBeenCalled();
    const afterUnmountEpoch = invalidateInterruptSession(session, { resetCancelling: true });
    expect(session.isCancelling).toBe(false);
    expect(isInterruptSessionStale({ session, epoch: afterUnmountEpoch })).toBe(false);

    // 2. 飞行中普通提交返回 streamMode=attach 前被终止/卸载：绝不挂接流、不写 pendingAttach、不记入 accepted
    const attachDeferred = Promise.withResolvers<{
      streamMode: 'attach';
      acceptedInterruptIds: string[];
    }>();
    const attachArgs = makeSubmitArgs({
      answerId: 'int-attach',
      submit: () => attachDeferred.promise
    });
    const inFlightAttach = executeInterruptSubmit(attachArgs);
    expect(session.submittingIds.has('int-attach')).toBe(true);
    const stopEpoch = invalidateInterruptSession(session);
    expect(session.submittingIds.size).toBe(0);
    expect(isInterruptSessionStale({ session, epoch: afterUnmountEpoch })).toBe(true);
    expect(isInterruptSessionStale({ session, epoch: stopEpoch })).toBe(false);
    attachDeferred.resolve({ streamMode: 'attach', acceptedInterruptIds: ['int-attach'] });
    await inFlightAttach;
    expect(attachArgs.onAccepted).not.toHaveBeenCalled();
    expect(attachArgs.onAttachStream).not.toHaveBeenCalled();
    expect(session.pendingAttach).toBe(false);
    expect(attachArgs.onSyncSubmitting).toHaveBeenCalledTimes(1);

    // 3. 飞行中 chatTest 热提交触发草稿回退前被终止：绝不重发 sendPrompt、不写入 pendingDraftSubmit
    const draftDeferred = Promise.withResolvers<{
      streamMode: 'existing';
      acceptedInterruptIds: string[];
    }>();
    const draftArgs = makeSubmitArgs({
      answerId: 'int-draft',
      isStreamActive: () => true,
      isChatTest: true,
      submit: () => draftDeferred.promise
    });
    const inFlightDraft = executeInterruptSubmit(draftArgs);
    invalidateInterruptSession(session);
    expect(isInterruptSessionStale({ session, epoch: stopEpoch })).toBe(true);
    draftDeferred.reject(new Error(CHAT_TEST_DRAFT_RESUME_REQUIRED_ERROR));
    await inFlightDraft;
    expect(draftArgs.onSendPrompt).not.toHaveBeenCalled();
    expect(draftArgs.onError).not.toHaveBeenCalled();
    expect(session.pendingDraftSubmit).toBeUndefined();

    // 4. 停流/终止统一清空已排队的延迟挂接与草稿重发缓存
    session.pendingAttach = true;
    session.pendingDraftSubmit = { text: 'queued-draft' };
    const prevEpoch = session.epoch;
    expect(invalidateInterruptSession(session)).toBe(prevEpoch + 1);
    expect(session.pendingAttach).toBe(false);
    expect(session.pendingDraftSubmit).toBeUndefined();

    // 5. 并发 stop + cancel 共享 isCancelling 互斥锁不死锁，且等待窗口内提交被原子拦截
    const stopDeferred = Promise.withResolvers<void>();
    const cancellingChanges: boolean[] = [];
    const firstStop = runExclusiveInterruptCancel({
      session,
      isSessionActive: () => true,
      onCancellingChange: (val) => cancellingChanges.push(val),
      run: async () => {
        await stopDeferred.promise;
      }
    });
    const epochDuringStop = session.epoch;
    const secondCancelRun = vi.fn(async () => undefined);
    expect(
      await runExclusiveInterruptCancel({
        session,
        isSessionActive: () => true,
        onCancellingChange: (val) => cancellingChanges.push(val),
        run: secondCancelRun
      })
    ).toBe(false);
    expect(secondCancelRun).not.toHaveBeenCalled();
    expect(session.epoch).toBe(epochDuringStop);

    // 停流等待窗口内点击 Dock 提交被原子拦截，绝不触发 submit 或写入延迟 ref
    const windowSubmit = makeSubmitArgs({
      answerId: 'int-window',
      submit: vi.fn(async () => ({
        streamMode: 'attach' as const,
        acceptedInterruptIds: ['int-window']
      }))
    });
    await executeInterruptSubmit(windowSubmit);
    expect(windowSubmit.submit).not.toHaveBeenCalled();
    expect(session.pendingAttach).toBe(false);
    expect(session.pendingDraftSubmit).toBeUndefined();

    stopDeferred.resolve();
    expect(await firstStop).toBe(true);
    expect(session.isCancelling).toBe(false);
    expect(cancellingChanges).toEqual([true, false]);

    // 6. 单一提交锁（#5054579520）：同帧并发重复提交（含 submit 与直接 sendPrompt）、失败重试与切会话清理
    const dupDeferred = Promise.withResolvers<SubmitRes>();
    const dupSubmit = vi.fn(() => dupDeferred.promise);
    const firstDup = executeInterruptSubmit(
      makeSubmitArgs({ answerId: 'int-dup', submit: dupSubmit })
    );
    const secondDup = executeInterruptSubmit(
      makeSubmitArgs({ answerId: 'int-dup', submit: dupSubmit })
    );
    expect(dupSubmit).toHaveBeenCalledTimes(1);
    expect(session.submittingIds.has('int-dup')).toBe(true);
    dupDeferred.resolve({ streamMode: 'attach', acceptedInterruptIds: ['int-dup'] });
    await Promise.all([firstDup, secondDup]);
    // 受理后保持锁定等待流收尾回读解锁；切会话 invalidateInterruptSession 统一清理
    expect(session.submittingIds.has('int-dup')).toBe(true);
    invalidateInterruptSession(session);
    expect(session.submittingIds.size).toBe(0);

    // 直接 sendPrompt 分支同帧双点仅触发一次，失败释放允许重试
    const directDeferred = Promise.withResolvers<void>();
    const directSend = vi.fn(() => directDeferred.promise);
    const firstDirect = executeInterruptSubmit(
      makeSubmitArgs({
        answerId: 'int-direct',
        useDirectSendPrompt: true,
        onSendPrompt: directSend
      })
    );
    const secondDirect = executeInterruptSubmit(
      makeSubmitArgs({
        answerId: 'int-direct',
        useDirectSendPrompt: true,
        onSendPrompt: directSend
      })
    );
    expect(directSend).toHaveBeenCalledTimes(1);
    expect(session.submittingIds.has('int-direct')).toBe(true);
    directDeferred.reject(new Error('network blip'));
    await expect(firstDirect).rejects.toThrow('network blip');
    await secondDirect;
    expect(session.submittingIds.has('int-direct')).toBe(false);

    // 7. 权威信号分类（#5054579512）：仅按结构化 statusText / code 判定，拒绝文案子串猜测；
    //    版本冲突仅提示并回读，回读失败绝不抛错或触发整场取消/本地过期
    expect(isStaleInterruptSubmitError({ statusText: ChatErrEnum.chatInterruptExpired })).toBe(
      true
    );
    expect(
      isStaleInterruptSubmitError({ statusText: ChatErrEnum.chatInterruptVersionChanged })
    ).toBe(true);
    expect(
      isStaleInterruptSubmitError({
        response: { data: { code: chatErr[ChatErrEnum.chatInterruptExpired].code } }
      })
    ).toBe(true);
    expect(
      isStaleInterruptSubmitError({
        response: { data: { code: chatErr[ChatErrEnum.chatInterruptVersionChanged].code } }
      })
    ).toBe(true);
    expect(isStaleInterruptSubmitError(new Error('Workflow version has changed'))).toBe(false);
    expect(isStaleInterruptSubmitError(new Error('Interactive prompt has expired'))).toBe(false);
    expect(isStaleInterruptSubmitError(new Error('chat:interactive.error.version_changed'))).toBe(
      false
    );

    const expiredArgs = makeSubmitArgs({
      answerId: 'int-expired',
      submit: vi.fn(async () => {
        throw { statusText: ChatErrEnum.chatInterruptExpired };
      })
    });
    await executeInterruptSubmit(expiredArgs);
    expect(expiredArgs.onError).toHaveBeenCalledTimes(1);
    expect(expiredArgs.onRefreshRecords).toHaveBeenCalledTimes(1);
    expect(session.submittingIds.has('int-expired')).toBe(false);

    const versionArgs = makeSubmitArgs({
      answerId: 'int-ver',
      submit: vi.fn(async () => {
        throw {
          response: { data: { code: chatErr[ChatErrEnum.chatInterruptVersionChanged].code } }
        };
      }),
      onRefreshRecords: vi.fn(async () => {
        throw new Error('refresh offline');
      })
    });
    await executeInterruptSubmit(versionArgs);
    expect(versionArgs.onError).toHaveBeenCalledTimes(1);
    expect(versionArgs.onRefreshRecords).toHaveBeenCalledTimes(1);
    expect(session.submittingIds.has('int-ver')).toBe(false);

    // 8. 提交在途 + 取消接口抛错：runExclusiveInterruptCancel 在 invalidateInterruptSession 后立即同步清空 React 提交态，防卡片锁死
    let syncedSubmitting = new Set<string>();
    const syncSubmitting = () => {
      syncedSubmitting = new Set(session.submittingIds);
    };
    const pendingSubmitDeferred = Promise.withResolvers<SubmitRes>();
    const inFlightBeforeCancel = executeInterruptSubmit(
      makeSubmitArgs({
        answerId: 'int-lock-guard',
        submit: () => pendingSubmitDeferred.promise,
        onSyncSubmitting: syncSubmitting
      })
    );
    expect(syncedSubmitting.has('int-lock-guard')).toBe(true);
    await expect(
      runExclusiveInterruptCancel({
        session,
        isSessionActive: () => true,
        onCancellingChange: vi.fn(),
        onSyncSubmitting: syncSubmitting,
        run: async () => {
          throw new Error('cancel network failed');
        }
      })
    ).rejects.toThrow('cancel network failed');
    expect(session.submittingIds.size).toBe(0);
    expect(syncedSubmitting.size).toBe(0);
    pendingSubmitDeferred.resolve({
      streamMode: 'attach',
      acceptedInterruptIds: ['int-lock-guard']
    });
    await inFlightBeforeCancel;
    expect(syncedSubmitting.size).toBe(0);
  });
});
