import { describe, expect, it, vi } from 'vitest';
import { createStopChildSchedulerTracker } from '@fastgpt/service/common/system/abort';
import {
  createWorkflowLeafConcurrencyLimiter,
  createWorkflowLeafConcurrencyRunner,
  DEFAULT_WORKFLOW_MAX_CONCURRENCY,
  runWithWorkflowLeafConcurrency
} from '@fastgpt/service/core/workflow/dispatch/context/concurrency';

const createDeferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe('workflow leaf concurrency limiter', () => {
  it('严格限制并发数、按 FIFO 顺序放行并在正常与异常路径下归还全部名额', async () => {
    const limiter = createWorkflowLeafConcurrencyLimiter(2);
    const gates = [createDeferred(), createDeferred(), createDeferred(), createDeferred()];
    const order: string[] = [];
    let current = 0;
    let peak = 0;

    const runTask = (id: number, shouldThrow = false) =>
      runWithWorkflowLeafConcurrency({
        limiter,
        task: async () => {
          current += 1;
          peak = Math.max(peak, current);
          order.push(`start:${id}`);
          try {
            await gates[id].promise;
            if (shouldThrow) throw new Error(`boom:${id}`);
            return id;
          } finally {
            current -= 1;
            order.push(`end:${id}`);
          }
        }
      });

    const p0 = runTask(0);
    const p1 = runTask(1, true);
    const p2 = runTask(2);
    const p3 = runTask(3);

    await Promise.resolve();
    expect(limiter.activeCount).toBe(2);
    expect(limiter.pendingCount).toBe(2);
    expect(order).toEqual(['start:0', 'start:1']);

    gates[1].resolve();
    await expect(p1).rejects.toThrow('boom:1');
    await Promise.resolve();
    expect(order).toContain('start:2');
    expect(order).not.toContain('start:3');
    expect(limiter.activeCount).toBe(2);
    expect(limiter.pendingCount).toBe(1);

    gates[0].resolve();
    gates[2].resolve();
    gates[3].resolve();
    const results = await Promise.all([p0, p2, p3]);
    expect(results).toEqual([
      { status: 'completed', value: 0 },
      { status: 'completed', value: 2 },
      { status: 'completed', value: 3 }
    ]);
    expect(peak).toBe(2);
    expect(limiter.activeCount).toBe(0);
    expect(limiter.pendingCount).toBe(0);
  });

  it('容器进入 childTracker.onActive 时提前归还名额，避免父容器占满名额后与子叶子死锁', async () => {
    const limiter = createWorkflowLeafConcurrencyLimiter(2);
    const childGate = createDeferred();
    let childStarted = 0;
    const allChildrenStarted = createDeferred();

    const runParent = async (index: number) => {
      const parentTracker = createStopChildSchedulerTracker();
      return runWithWorkflowLeafConcurrency({
        limiter,
        childTracker: parentTracker,
        task: async () => {
          const exitChild = parentTracker.enter();
          try {
            const childRes = await runWithWorkflowLeafConcurrency({
              limiter,
              task: async () => {
                childStarted += 1;
                if (childStarted === 2) allChildrenStarted.resolve();
                await childGate.promise;
                return `child:${index}`;
              }
            });
            expect(childRes).toEqual({ status: 'completed', value: `child:${index}` });
            return index;
          } finally {
            exitChild();
          }
        }
      });
    };

    const parents = Promise.all([runParent(0), runParent(1)]);
    await allChildrenStarted.promise;
    // 两个父容器名额已全部归还，当前仅两个子叶子占用名额
    expect(limiter.activeCount).toBe(2);
    expect(limiter.pendingCount).toBe(0);

    childGate.resolve();
    const results = await parents;
    expect(results).toEqual([
      { status: 'completed', value: 0 },
      { status: 'completed', value: 1 }
    ]);
    expect(limiter.activeCount).toBe(0);
    expect(limiter.pendingCount).toBe(0);
  });

  it('排队等待期间触发 stopSignal 时立即取消且不执行任务、不泄漏名额', async () => {
    const limiter = createWorkflowLeafConcurrencyLimiter(1);
    const controller = new AbortController();
    const firstGate = createDeferred();
    const queuedTask = vi.fn(async () => 'should-not-run');

    const runner = createWorkflowLeafConcurrencyRunner({
      limiter,
      stopSignal: controller.signal
    });

    const first = runner({
      task: async () => {
        await firstGate.promise;
        return 'first';
      }
    });
    const queued = runner({ task: queuedTask });

    await Promise.resolve();
    expect(limiter.activeCount).toBe(1);
    expect(limiter.pendingCount).toBe(1);

    controller.abort();
    await expect(queued).resolves.toEqual({ status: 'aborted' });
    expect(queuedTask).not.toHaveBeenCalled();
    expect(limiter.pendingCount).toBe(0);

    // 已中止信号上的新申请立即返回 aborted
    await expect(runner({ task: queuedTask })).resolves.toEqual({ status: 'aborted' });

    firstGate.resolve();
    await expect(first).resolves.toEqual({ status: 'completed', value: 'first' });
    expect(limiter.activeCount).toBe(0);
    expect(limiter.pendingCount).toBe(0);
  });

  it('名额移交后 await 微任务恢复前触发 abort 时，不执行任务并立即归还名额', async () => {
    const limiter = createWorkflowLeafConcurrencyLimiter(1);
    const controller = new AbortController();
    const queuedTask = vi.fn(async () => 'should-not-run');

    const heldLease = await limiter.acquire();
    expect(heldLease).toBeDefined();

    const queued = runWithWorkflowLeafConcurrency({
      limiter,
      stopSignal: controller.signal,
      task: queuedTask
    });

    await Promise.resolve();
    expect(limiter.activeCount).toBe(1);
    expect(limiter.pendingCount).toBe(1);

    // 同步依次移交名额并立即触发 abort，模拟移交与微任务恢复重叠的停止竞态
    heldLease!.release();
    controller.abort();

    await expect(queued).resolves.toEqual({ status: 'aborted' });
    expect(queuedTask).not.toHaveBeenCalled();
    expect(limiter.activeCount).toBe(0);
    expect(limiter.pendingCount).toBe(0);
  });

  it('仅传 checkIsStopping 回调时，排队期间回调变为 true 会自动撤出且不执行任务', async () => {
    vi.useFakeTimers();
    try {
      const limiter = createWorkflowLeafConcurrencyLimiter(1);
      let stopping = false;
      const queuedTask = vi.fn(async () => 'should-not-run');

      const heldLease = await limiter.acquire();
      expect(heldLease).toBeDefined();

      const queued = runWithWorkflowLeafConcurrency({
        limiter,
        checkIsStopping: () => stopping,
        task: queuedTask
      });

      await Promise.resolve();
      expect(limiter.activeCount).toBe(1);
      expect(limiter.pendingCount).toBe(1);

      stopping = true;
      await vi.advanceTimersByTimeAsync(120);

      await expect(queued).resolves.toEqual({ status: 'aborted' });
      expect(limiter.pendingCount).toBe(0);

      heldLease!.release();
      await Promise.resolve();
      expect(queuedTask).not.toHaveBeenCalled();
      expect(limiter.activeCount).toBe(0);
      expect(limiter.pendingCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('非法并发上限配置回退到默认值 DEFAULT_WORKFLOW_MAX_CONCURRENCY', () => {
    expect(createWorkflowLeafConcurrencyLimiter(0).maxConcurrency).toBe(
      DEFAULT_WORKFLOW_MAX_CONCURRENCY
    );
    expect(createWorkflowLeafConcurrencyLimiter(-5).maxConcurrency).toBe(
      DEFAULT_WORKFLOW_MAX_CONCURRENCY
    );
    expect(createWorkflowLeafConcurrencyLimiter(Number.NaN).maxConcurrency).toBe(
      DEFAULT_WORKFLOW_MAX_CONCURRENCY
    );
    expect(createWorkflowLeafConcurrencyLimiter(3.9).maxConcurrency).toBe(3);
  });
});
