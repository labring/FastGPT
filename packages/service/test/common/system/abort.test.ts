import { getMaxListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WORKFLOW_SHUTDOWN_STOP_REASON,
  createPollingAbortSignal,
  createStopChildSchedulerTracker,
  getWorkflowShutdownSignal,
  isStopRequested,
  raceWithAbortSignal,
  raceWithLeafStopGrace,
  resetWorkflowShutdownStop,
  triggerWorkflowShutdownStop
} from '@fastgpt/service/common/system/abort';

describe('common/system/abort', () => {
  afterEach(() => {
    resetWorkflowShutdownStop();
  });
  it('only arms leaf grace timer when childSchedulerTracker is idle', async () => {
    vi.useFakeTimers();
    try {
      const stopController = new AbortController();
      const tracker = createStopChildSchedulerTracker();
      const exitChild = tracker.enter();
      const gate = Promise.withResolvers<string>();

      const racePromise = raceWithLeafStopGrace({
        task: () => gate.promise,
        stopSignal: stopController.signal,
        childTracker: tracker,
        graceMs: 100
      });

      stopController.abort();
      // 非叶子（存在活跃子调度器）期间，即使远超 graceMs 也不会提前脱钩。
      await vi.advanceTimersByTimeAsync(500);
      expect(tracker.activeCount).toBe(1);

      // 子调度器退出归零后，外层恢复叶子态并启动 100ms 兜底计时；若未结束则脱钩。
      exitChild();
      expect(tracker.activeCount).toBe(0);
      await vi.advanceTimersByTimeAsync(100);

      await expect(racePromise).resolves.toEqual({ status: 'detached' });
      gate.resolve('late');
    } finally {
      vi.useRealTimers();
    }
  });

  it('detaches immediately on stopSignal via raceWithAbortSignal and propagates pre-abort rejection', async () => {
    const stopController = new AbortController();
    const hung = new Promise<string>(() => {});
    const racePromise = raceWithAbortSignal(hung, stopController.signal);

    stopController.abort();
    await expect(racePromise).resolves.toEqual({ aborted: true });

    const activeController = new AbortController();
    await expect(
      raceWithAbortSignal(Promise.reject(new Error('boom')), activeController.signal)
    ).rejects.toThrow('boom');
  });

  it('bridges checkIsStopping into a polling AbortSignal and cleans up timers', async () => {
    vi.useFakeTimers();
    try {
      let stopping = false;
      const bridged = createPollingAbortSignal({
        checkIsStopping: () => stopping,
        pollIntervalMs: 50
      });

      expect(bridged.signal?.aborted).toBe(false);
      expect(isStopRequested({ stopSignal: bridged.signal })).toBe(false);

      stopping = true;
      await vi.advanceTimersByTimeAsync(50);

      expect(bridged.signal?.aborted).toBe(true);
      expect(isStopRequested({ stopSignal: bridged.signal })).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      bridged.cleanup();
    } finally {
      vi.useRealTimers();
    }
  });

  it('manages process-wide workflow shutdown signal idempotently and supports reset', () => {
    const signal = getWorkflowShutdownSignal();
    expect(getWorkflowShutdownSignal()).toBe(signal);
    expect(signal.aborted).toBe(false);
    expect(getMaxListeners(signal)).toBe(0);

    const onAbort = vi.fn();
    signal.addEventListener('abort', onAbort);

    triggerWorkflowShutdownStop();
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe(WORKFLOW_SHUTDOWN_STOP_REASON);
    expect(signal.reason).toBe('shutdown');
    expect(onAbort).toHaveBeenCalledTimes(1);

    // 幂等触发：已中止后再次调用不会覆盖首次 reason，也不会重复派发 abort 事件。
    triggerWorkflowShutdownStop('another-reason');
    expect(signal.reason).toBe('shutdown');
    expect(onAbort).toHaveBeenCalledTimes(1);

    // 重置后返回全新未中止信号，并支持自定义停止原因。
    resetWorkflowShutdownStop();
    const freshSignal = getWorkflowShutdownSignal();
    expect(freshSignal).not.toBe(signal);
    expect(freshSignal.aborted).toBe(false);
    expect(getMaxListeners(freshSignal)).toBe(0);

    triggerWorkflowShutdownStop('custom-shutdown');
    expect(freshSignal.aborted).toBe(true);
    expect(freshSignal.reason).toBe('custom-shutdown');
  });
});
