/**
 * Sandbox WebSocket 有限次指数退避配置。
 *
 * 复用通用指数退避工具，从 3 秒开始按 2 倍退避，累计退避总时长达到 5 分钟后停止自动重试。
 */
import {
  createExponentialReconnectController,
  type ExponentialReconnectController
} from '@/web/common/utils/reconnectBackoff';

export const SANDBOX_WS_INITIAL_RETRY_DELAY_MS = 3_000;
export const SANDBOX_WS_MAX_RETRY_TOTAL_DURATION_MS = 5 * 60 * 1_000;

/** 创建 Sandbox WS 有限次指数退避控制器（3s 起步、按首次失败起算 5 分钟总时长预算）。 */
export const createSandboxReconnectController = (
  options: {
    now?: () => number;
  } = {}
): ExponentialReconnectController =>
  createExponentialReconnectController({
    initialDelayMs: SANDBOX_WS_INITIAL_RETRY_DELAY_MS,
    maxTotalDurationMs: SANDBOX_WS_MAX_RETRY_TOTAL_DURATION_MS,
    now: options.now
  });
