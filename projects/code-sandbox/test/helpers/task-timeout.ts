import { onTestFinished } from 'vitest';
import { env } from '../../src/env';

// 仅在超时和关停测试中使用。仍由真实的进程计时器终止任务，其他用例保留冷启动余量。
export function useShortTaskTimeout(timeoutMs = 1500) {
  const original = env.SANDBOX_MAX_TIMEOUT;
  onTestFinished(() => {
    Object.assign(env, { SANDBOX_MAX_TIMEOUT: original });
  });
  Object.assign(env, { SANDBOX_MAX_TIMEOUT: timeoutMs });
}
