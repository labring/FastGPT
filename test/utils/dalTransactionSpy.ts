import * as dalTransaction from '@fastgpt/dal/db/transaction';
import type { DialectAwareRepoToken } from '@fastgpt/dal/db/types';
import { vi } from 'vitest';

export type RecordedTransactionCall = {
  repos: DialectAwareRepoToken[];
  callbackRan: boolean;
  options: dalTransaction.RunInTransactionOptions;
  error?: unknown;
};

/**
 * 拦截 `runInTransaction` 并记录每次调用的 `repos`、选项、回调执行状态及错误，同时转发至真实实现。
 */
export const spyOnRunInTransaction = (
  onEvent?: (phase: 'start' | 'body-start' | 'body-end', call: RecordedTransactionCall) => void
) => {
  const originalRunInTransaction = dalTransaction.runInTransaction;
  const calls: RecordedTransactionCall[] = [];
  const spy = vi.spyOn(dalTransaction, 'runInTransaction').mockImplementation((fn, options) => {
    const entry: RecordedTransactionCall = {
      repos: [...(options?.repos ?? [])],
      callbackRan: false,
      options: options ?? {}
    };
    calls.push(entry);
    onEvent?.('start', entry);
    return originalRunInTransaction(async (tx) => {
      entry.callbackRan = true;
      onEvent?.('body-start', entry);
      const result = await fn(tx);
      onEvent?.('body-end', entry);
      return result;
    }, options).catch((error) => {
      entry.error = error;
      throw error;
    });
  });

  return {
    calls,
    spy,
    original: originalRunInTransaction,
    restore: () => spy.mockRestore()
  };
};
