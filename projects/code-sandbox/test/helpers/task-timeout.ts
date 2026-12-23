import { onTestFinished } from 'vitest';
import { env } from '../../src/env';

/**
 * 仅缩短当前串行用例的任务时限，保留主进程和子进程的真实计时。
 * 进程池在派发任务时读取已解析的 env，用例失败时也要恢复其他任务的冷启动余量。
 */
export function useShortTaskTimeout(timeoutMs = 1500) {
  const original = env.SANDBOX_MAX_TIMEOUT;
  onTestFinished(() => {
    Object.assign(env, { SANDBOX_MAX_TIMEOUT: original });
  });
  Object.assign(env, { SANDBOX_MAX_TIMEOUT: timeoutMs });
}
