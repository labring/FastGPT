import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  batchRun,
  batchRunSettled,
  delay,
  delayWithSignal,
  getAbortError,
  retryFn,
  throwIfAborted,
  withTimeout
} from '@fastgpt/global/common/system/utils';

describe('system utils', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('delay', () => {
    it('should resolve after specified milliseconds', async () => {
      const start = Date.now();
      await delay(100);
      const elapsed = Date.now() - start;

      // Allow some tolerance for timing
      expect(elapsed).toBeGreaterThanOrEqual(95);
      expect(elapsed).toBeLessThan(200);
    });

    it('should resolve with empty string', async () => {
      const result = await delay(0);
      expect(result).toBe('');
    });

    it('should work with zero delay', async () => {
      const start = Date.now();
      await delay(0);
      const elapsed = Date.now() - start;

      expect(elapsed).toBeLessThan(50);
    });
  });

  describe('retryFn', () => {
    it('should return result on first success', async () => {
      const fn = vi.fn().mockResolvedValue('success');

      const result = await retryFn(fn, 3);

      expect(result).toBe('success');
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('should retry on failure and eventually succeed', async () => {
      const fn = vi
        .fn()
        .mockRejectedValueOnce(new Error('fail 1'))
        .mockRejectedValueOnce(new Error('fail 2'))
        .mockResolvedValueOnce('success');

      const result = await retryFn(fn, 3);

      expect(result).toBe('success');
      expect(fn).toHaveBeenCalledTimes(3);
    });

    it('should reject after all attempts exhausted', async () => {
      const error = new Error('persistent failure');
      const fn = vi.fn().mockRejectedValue(error);

      await expect(retryFn(fn, 2)).rejects.toThrow('persistent failure');
      expect(fn).toHaveBeenCalledTimes(3); // initial + 2 retries
    });

    it('should use default attempts of 3', async () => {
      const fn = vi.fn().mockRejectedValue(new Error('fail'));

      await expect(retryFn(fn)).rejects.toThrow('fail');
      expect(fn).toHaveBeenCalledTimes(4); // initial + 3 retries
    });

    it('should work with custom attempts', async () => {
      const fn = vi.fn().mockRejectedValue(new Error('fail'));

      await expect(retryFn(fn, 1)).rejects.toThrow('fail');
      expect(fn).toHaveBeenCalledTimes(2); // initial + 1 retry
    });

    it('should handle zero attempts', async () => {
      const fn = vi.fn().mockRejectedValue(new Error('fail'));

      await expect(retryFn(fn, 0)).rejects.toThrow('fail');
      expect(fn).toHaveBeenCalledTimes(1); // only initial attempt
    });

    it('should preserve return value type', async () => {
      const objectResult = { data: 'test', count: 42 };
      const fn = vi.fn().mockResolvedValue(objectResult);

      const result = await retryFn(fn, 3);

      expect(result).toEqual(objectResult);
    });

    it('should stop immediately when shouldRetry returns false', async () => {
      vi.useFakeTimers();
      const nonRetryableError = new Error('deterministic error');
      const fn = vi.fn().mockRejectedValue(nonRetryableError);
      const shouldRetry = vi.fn().mockReturnValue(false);

      await expect(retryFn(fn, { attempts: 3, shouldRetry })).rejects.toBe(nonRetryableError);
      expect(fn).toHaveBeenCalledTimes(1);
      expect(shouldRetry).toHaveBeenCalledTimes(1);
      expect(shouldRetry).toHaveBeenCalledWith(nonRetryableError);
    });

    it('should retry while shouldRetry returns true and stop once a non-retryable error occurs', async () => {
      vi.useFakeTimers();
      const transientError = new Error('transient');
      const fatalError = new Error('fatal');
      const fn = vi
        .fn()
        .mockRejectedValueOnce(transientError)
        .mockRejectedValueOnce(fatalError)
        .mockResolvedValueOnce('unreachable');

      const promise = retryFn(fn, {
        attempts: 3,
        shouldRetry: (error) => error === transientError
      });
      const assertion = expect(promise).rejects.toBe(fatalError);

      await vi.advanceTimersByTimeAsync(500);
      await assertion;
      expect(fn).toHaveBeenCalledTimes(2);
    });
  });

  describe('withTimeout', () => {
    it('should resolve when promise settles before timeout', async () => {
      vi.useFakeTimers();

      const resultPromise = withTimeout({ promise: Promise.resolve('success'), timeoutMs: 1000 });

      await expect(resultPromise).resolves.toBe('success');
    });

    it('should reject when promise times out', async () => {
      vi.useFakeTimers();

      const resultPromise = withTimeout({
        promise: new Promise(() => {}),
        timeoutMs: 1000,
        timeoutMessage: 'custom timeout'
      });
      const assertion = expect(resultPromise).rejects.toThrow('custom timeout');

      await vi.advanceTimersByTimeAsync(1000);

      await assertion;
    });

    it('should reject with source error when promise rejects before timeout', async () => {
      vi.useFakeTimers();

      const resultPromise = withTimeout({
        promise: Promise.reject(new Error('source failure')),
        timeoutMs: 1000
      });

      await expect(resultPromise).rejects.toThrow('source failure');
    });
  });

  describe('batchRun', () => {
    it('should process all items', async () => {
      const arr = [1, 2, 3, 4, 5];
      const fn = vi.fn(async (x: number) => x * 2);

      const result = await batchRun({ arr, fn, batchSize: 2 });

      expect(result).toEqual([2, 4, 6, 8, 10]);
      expect(fn).toHaveBeenCalledTimes(5);
    });

    it('should use default batch size of 10', async () => {
      const arr = Array.from({ length: 15 }, (_, i) => i + 1);
      const fn = vi.fn(async (x: number) => x);

      const result = await batchRun({ arr, fn });

      expect(result).toHaveLength(15);
      expect(fn).toHaveBeenCalledTimes(15);
      expect(result).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    });

    it('should handle empty array', async () => {
      const arr: number[] = [];
      const fn = vi.fn();

      const result = await batchRun({ arr, fn, batchSize: 5 });

      expect(result).toEqual([]);
      expect(fn).not.toHaveBeenCalled();
    });

    it('should process items with custom batch size', async () => {
      const arr = [1, 2, 3, 4, 5, 6, 7, 8];
      const fn = vi.fn((x: number) => Promise.resolve(x * 3));

      const result = await batchRun({ arr, fn, batchSize: 3 });

      expect(result).toEqual([3, 6, 9, 12, 15, 18, 21, 24]);
      expect(fn).toHaveBeenCalledTimes(8);
    });

    it('should handle async functions', async () => {
      const arr = ['a', 'b', 'c'];
      const fn = async (x: string) => {
        await delay(10);
        return x.toUpperCase();
      };

      const result = await batchRun({ arr, fn, batchSize: 2 });

      expect(result).toEqual(['A', 'B', 'C']);
    });

    it('should work with batch size larger than array', async () => {
      const arr = [1, 2, 3];
      const fn = vi.fn(async (x: number) => x + 1);

      const result = await batchRun({ arr, fn, batchSize: 10 });

      expect(result).toEqual([2, 3, 4]);
      expect(fn).toHaveBeenCalledTimes(3);
    });

    it('should work with batch size of 1', async () => {
      const arr = [10, 20, 30];
      const fn = vi.fn(async (x: number) => x / 10);

      const result = await batchRun({ arr, fn, batchSize: 1 });

      expect(result).toEqual([1, 2, 3]);
      expect(fn).toHaveBeenCalledTimes(3);
    });

    it('should handle complex objects', async () => {
      const arr = [
        { id: 1, name: 'Alice' },
        { id: 2, name: 'Bob' },
        { id: 3, name: 'Charlie' }
      ];
      const fn = async (item: { id: number; name: string }) => ({
        ...item,
        processed: true
      });

      const result = await batchRun({ arr, fn, batchSize: 2 });

      expect(result).toEqual([
        { id: 1, name: 'Alice', processed: true },
        { id: 2, name: 'Bob', processed: true },
        { id: 3, name: 'Charlie', processed: true }
      ]);
    });

    it('should preserve result order even with varying processing times', async () => {
      const arr = [5, 4, 3, 2, 1];
      const fn = async (x: number) => {
        // Simulate varying processing times - smaller values finish faster
        await delay(x * 2);
        return x * 10;
      };

      const result = await batchRun({ arr, fn, batchSize: 3 });

      // Result order must match original array order, not completion order
      expect(result).toEqual([50, 40, 30, 20, 10]);
    });

    it('should pass correct index to callback for each item', async () => {
      const arr = ['a', 'b', 'c', 'd', 'e'];
      const receivedIndices: number[] = [];

      await batchRun({
        arr,
        fn: async (item, index) => {
          receivedIndices.push(index);
          return item;
        },
        batchSize: 3
      });

      // Every index from 0 to arr.length-1 should be received exactly once
      expect(receivedIndices.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4]);
    });

    it('should have index matching the original array position', async () => {
      const arr = ['x', 'y', 'z'];
      const indexItemPairs: Array<[number, string]> = [];

      await batchRun({
        arr,
        fn: async (item, index) => {
          indexItemPairs.push([index, item]);
          return item;
        },
        batchSize: 2
      });

      // Each index should correspond to the correct item in the original array
      for (const [index, item] of indexItemPairs) {
        expect(arr[index]).toBe(item);
      }
    });

    it('should preserve index-result mapping with concurrent async delays', async () => {
      // Items with reverse delay: first item takes longest, last item finishes first
      const arr = [100, 80, 60, 40, 20];
      const fn = async (item: number, index: number) => {
        await delay(item); // Longer items take more time
        return { index, value: item };
      };

      const result = await batchRun({ arr, fn, batchSize: 5 });

      // Despite different completion times, result[i] must correspond to arr[i]
      expect(result).toEqual([
        { index: 0, value: 100 },
        { index: 1, value: 80 },
        { index: 2, value: 60 },
        { index: 3, value: 40 },
        { index: 4, value: 20 }
      ]);
    });

    it('should pass sequential indices starting from 0', async () => {
      const arr = [10, 20, 30];
      const indices: number[] = [];

      await batchRun(
        {
          arr,
          fn: async (_item, index) => {
            indices.push(index);
          },
          batchSize: 1
        } // batchSize=1 ensures sequential execution
      );

      expect(indices).toEqual([0, 1, 2]);
    });

    it('should not mutate the original array', async () => {
      const arr = [1, 2, 3, 4, 5];
      const arrCopy = [...arr];

      await batchRun({ arr, fn: async (x) => x * 2, batchSize: 3 });

      expect(arr).toEqual(arrCopy);
    });

    it('should preserve fail-fast behavior by default', async () => {
      const fn = vi.fn(async (item: number) => {
        if (item === 1) throw new Error('first failed');
        return item;
      });

      await expect(batchRun({ arr: [1, 2, 3], fn, batchSize: 1 })).rejects.toThrow('first failed');

      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('should stop starting new tasks in other slots once one task has failed', async () => {
      // 并发为 2：第 1 项立即失败，第 2 项还在进行。修复前另一个槽会在调用方收到错误后
      // 继续领取第 3~6 项并执行，产生无人接收的副作用。
      const fn = vi.fn(async (item: number) => {
        if (item === 1) throw new Error('first failed');
        await delay(20);
        return item;
      });

      await expect(batchRun({ arr: [1, 2, 3, 4, 5, 6], fn, batchSize: 2 })).rejects.toThrow(
        'first failed'
      );
      await delay(150);

      expect(fn.mock.calls.map(([item]) => item)).toEqual([1, 2]);
    });

    it('should return every settled result in input order', async () => {
      const firstError = new Error('first failed');
      const thirdError = new Error('third failed');
      const fn = vi.fn(async (item: number) => {
        await delay((5 - item) * 2);
        if (item === 1) throw firstError;
        if (item === 3) throw thirdError;
        return item * 10;
      });

      const results = await batchRunSettled({ arr: [1, 2, 3, 4], fn, batchSize: 2 });

      expect(fn).toHaveBeenCalledTimes(4);
      expect(results).toEqual([
        { success: false, error: firstError },
        { success: true, data: 20 },
        { success: false, error: thirdError },
        { success: true, data: 40 }
      ]);
    });
  });

  describe('abort helpers', () => {
    it('normalizes non-Error abort reasons to Error named AbortError', async () => {
      const controller = new AbortController();
      controller.abort('timeout');

      const abortError = getAbortError(controller.signal);
      expect(abortError).toBeInstanceOf(Error);
      expect(abortError.message).toBe('Aborted');
      expect(abortError.name).toBe('AbortError');

      let thrown: unknown;
      try {
        throwIfAborted(controller.signal);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).name).toBe('AbortError');

      await expect(delayWithSignal(50, controller.signal)).rejects.toMatchObject({
        name: 'AbortError',
        message: 'Aborted'
      });
    });

    it('returns Error abort reasons unchanged', () => {
      const controller = new AbortController();
      const customError = new TypeError('custom reason');
      controller.abort(customError);

      expect(getAbortError(controller.signal)).toBe(customError);
    });
  });
});
