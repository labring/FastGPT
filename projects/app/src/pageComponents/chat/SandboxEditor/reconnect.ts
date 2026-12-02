/**
 * Sandbox WebSocket 有限次指数退避与网络变化恢复工具。
 *
 * 从 3 秒开始按 2 倍退避，累计退避总时长达到 5 分钟后停止自动重试；
 * 仅在“已结束重试”状态下监听网络变化，触发后立即解除监听并从 3 秒重新开始。
 */

export const SANDBOX_WS_INITIAL_RETRY_DELAY_MS = 3_000;
export const SANDBOX_WS_MAX_RETRY_TOTAL_DURATION_MS = 5 * 60 * 1_000;

export type SandboxReconnectController = {
  /** 记录一次失败并返回下一次重连延迟（ms）；达到总时长上限后返回 null 表示停止重试。 */
  nextDelay: () => number | null;
  /** 连接真正可用或重启重连时清零状态，下次中断重新从 3 秒开始。 */
  reset: () => void;
  /** 当前是否已耗尽退避总时长并停止自动重试。 */
  isExhausted: () => boolean;
  /** 当前退避周期内已安排的重试次数。 */
  getAttempts: () => number;
};

/** 创建有限次指数退避控制器（按首次失败起算总时长预算）。 */
export const createSandboxReconnectController = (
  options: {
    initialDelayMs?: number;
    maxTotalDurationMs?: number;
    now?: () => number;
  } = {}
): SandboxReconnectController => {
  const initialDelayMs = options.initialDelayMs ?? SANDBOX_WS_INITIAL_RETRY_DELAY_MS;
  const maxTotalDurationMs = options.maxTotalDurationMs ?? SANDBOX_WS_MAX_RETRY_TOTAL_DURATION_MS;
  const now = options.now ?? (() => Date.now());

  let attempts = 0;
  let startedAt: number | null = null;
  let exhausted = false;

  return {
    nextDelay() {
      if (exhausted) return null;

      const currentTime = now();
      if (startedAt === null) {
        startedAt = currentTime;
      }

      const elapsed = Math.max(0, currentTime - startedAt);
      const remaining = maxTotalDurationMs - elapsed;

      // 剩余预算不足一个最小退避间隔时停止重试，避免在 5 分钟边界附近触发极短间隔抖动重试。
      if (remaining < initialDelayMs) {
        exhausted = true;
        return null;
      }

      const delay = Math.min(initialDelayMs * 2 ** attempts, remaining);
      attempts += 1;
      return delay;
    },
    reset() {
      attempts = 0;
      startedAt = null;
      exhausted = false;
    },
    isExhausted: () => exhausted,
    getAttempts: () => attempts
  };
};

type NetworkConnectionEventTarget = {
  addEventListener?: (type: 'change', listener: () => void) => void;
  removeEventListener?: (type: 'change', listener: () => void) => void;
};

type WindowOnlineEventTarget = {
  addEventListener: (type: 'online', listener: () => void) => void;
  removeEventListener: (type: 'online', listener: () => void) => void;
};

const getBrowserNetworkConnection = (): NetworkConnectionEventTarget | undefined => {
  if (typeof navigator === 'undefined') return undefined;
  const nav = navigator as Navigator & { connection?: NetworkConnectionEventTarget };
  return nav.connection;
};

/**
 * 仅在重试已耗尽状态下挂载的一次性网络变化监听：
 * - 同时监听 `window` 的 `online` 与 `navigator.connection` 的 `change`（覆盖离线恢复、切网与 VPN 切换）；
 * - `connection.change` 在明确离线（`navigator.onLine === false`）时忽略，避免断网瞬间误重启；
 * - 任一有效变化触发后立即解除全部监听并执行回调，保证单次中断最多触发一次自动重启。
 */
export const subscribeNetworkChangeOnce = (options: {
  onNetworkChange: () => void;
  windowTarget?: WindowOnlineEventTarget;
  connection?: NetworkConnectionEventTarget;
  isOnline?: () => boolean;
}): (() => void) => {
  const windowTarget = options.windowTarget ?? (typeof window !== 'undefined' ? window : undefined);
  const connection = options.connection ?? getBrowserNetworkConnection();
  const isOnline =
    options.isOnline ?? (() => typeof navigator === 'undefined' || navigator.onLine !== false);

  let active = true;

  const unsubscribe = () => {
    if (!active) return;
    active = false;
    windowTarget?.removeEventListener('online', handleOnline);
    connection?.removeEventListener?.('change', handleConnectionChange);
  };

  const trigger = () => {
    if (!active) return;
    unsubscribe();
    options.onNetworkChange();
  };

  const handleOnline = () => {
    trigger();
  };

  const handleConnectionChange = () => {
    // 断网瞬间也可能触发 connection.change，明确处于 offline 时不重启，等待后续 online。
    if (!isOnline()) return;
    trigger();
  };

  windowTarget?.addEventListener('online', handleOnline);
  connection?.addEventListener?.('change', handleConnectionChange);

  return unsubscribe;
};
