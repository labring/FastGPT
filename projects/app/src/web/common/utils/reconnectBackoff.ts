/**
 * 有限总时长预算的指数退避重连与一次性网络变化监听工具（供 Sandbox WebSocket 与 Chat SSE 断流重连共用）。
 *
 * 从 `initialDelayMs` 起按 2 倍退避，末次延迟按剩余预算钳位，剩余预算低于 `initialDelayMs` 时耗尽停止。
 */

export type ExponentialReconnectController = {
  /** 记录一次失败并返回下一次重连延迟（ms）；达到总时长上限后返回 null 表示停止重试。 */
  nextDelay: () => number | null;
  /** 定时器唤醒后复核当前是否已越过总预算（保留按计划到达预算边界的最后一次尝试）。 */
  isExpired: () => boolean;
  /** 连接真正可用或主动重启时清零状态，下次中断重新从初始延迟开始。 */
  reset: () => void;
};

/** 创建有限总时长预算的指数退避控制器（按首次失败起算 `maxTotalDurationMs` 总预算）。 */
export const createExponentialReconnectController = ({
  initialDelayMs,
  maxTotalDurationMs,
  now = () => Date.now()
}: {
  initialDelayMs: number;
  maxTotalDurationMs: number;
  now?: () => number;
}): ExponentialReconnectController => {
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

      // 剩余预算不足一个最小退避间隔时停止重试，避免在总时长边界附近触发极短间隔抖动重试。
      if (remaining < initialDelayMs) {
        exhausted = true;
        return null;
      }

      const delay = Math.min(initialDelayMs * 2 ** attempts, remaining);
      attempts += 1;
      return delay;
    },
    isExpired() {
      if (exhausted) return true;
      if (startedAt === null) return false;
      const expired = now() - startedAt > maxTotalDurationMs;
      if (expired) {
        exhausted = true;
      }
      return expired;
    },
    reset() {
      attempts = 0;
      startedAt = null;
      exhausted = false;
    }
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
 * 一次性网络恢复监听：
 * - 同时监听 `window` 的 `online` 与 `navigator.connection` 的 `change`（覆盖离线恢复、切网与 VPN 切换）；
 * - `connection.change` 在明确离线（`navigator.onLine === false`）时忽略，避免断网瞬间误唤醒；
 * - 任一有效变化触发后立即解除全部监听并执行回调。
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
