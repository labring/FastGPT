import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createExponentialReconnectController,
  subscribeNetworkChangeOnce
} from '@/web/common/utils/reconnectBackoff';
import {
  CHAT_SSE_RECONNECT_INITIAL_DELAY_MS,
  CHAT_SSE_RECONNECT_MAX_TOTAL_DURATION_MS
} from '@/components/core/chat/ChatContainer/ChatBox/hooks/useChatResume';

describe('reconnectBackoff shared exponential reconnect controller', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('produces exact 5s → 10s → 20s → 40s → 80s → 145s (5min total) schedule for Chat SSE and resets cleanly', () => {
    let now = 1_000_000;
    const controller = createExponentialReconnectController({
      initialDelayMs: CHAT_SSE_RECONNECT_INITIAL_DELAY_MS,
      maxTotalDurationMs: CHAT_SSE_RECONNECT_MAX_TOTAL_DURATION_MS,
      now: () => now
    });

    const delays: number[] = [];
    while (true) {
      const next = controller.nextDelay();
      if (next === null) break;
      delays.push(next);
      now += next;
    }

    expect(delays).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 145_000]);
    expect(delays.reduce((a, b) => a + b, 0)).toBe(300_000);
    expect(controller.isExpired()).toBe(true);
    expect(controller.nextDelay()).toBeNull();

    // 恢复连接后 reset 必须重新从 5s 起步
    controller.reset();
    expect(controller.isExpired()).toBe(false);
    expect(controller.nextDelay()).toBe(5_000);
  });

  it('clamps remaining budget accurately when wall clock advances during sleep and stops when below initialDelayMs', () => {
    let now = 10_000;
    const controller = createExponentialReconnectController({
      initialDelayMs: 5_000,
      maxTotalDurationMs: 300_000,
      now: () => now
    });

    expect(controller.nextDelay()).toBe(5_000);
    // 模拟浏览器标签页休眠 290s：剩余 10s >= initialDelayMs(5s)，被钳位为 10s
    now += 290_000;
    expect(controller.isExpired()).toBe(false);
    expect(controller.nextDelay()).toBe(10_000);

    // 继续推进至仅剩 3s (< 5s)：拒绝抖动重试并标记耗尽
    now += 7_000;
    expect(controller.isExpired()).toBe(false);
    expect(controller.nextDelay()).toBeNull();
    expect(controller.isExpired()).toBe(true);
  });

  it('triggers subscribeNetworkChangeOnce at most once across online and navigator.connection.change', () => {
    const winTarget = new EventTarget();
    const connTarget = new EventTarget();
    const callback = vi.fn();

    const unsubscribe = subscribeNetworkChangeOnce({
      onNetworkChange: callback,
      windowTarget: winTarget,
      connection: connTarget,
      isOnline: () => true
    });

    winTarget.dispatchEvent(new Event('online'));
    connTarget.dispatchEvent(new Event('change'));
    winTarget.dispatchEvent(new Event('online'));
    expect(callback).toHaveBeenCalledTimes(1);

    // 二次取消幂等无异常
    unsubscribe();

    const callback2 = vi.fn();
    const unsub2 = subscribeNetworkChangeOnce({
      onNetworkChange: callback2,
      windowTarget: winTarget,
      connection: connTarget,
      isOnline: () => true
    });
    unsub2();
    connTarget.dispatchEvent(new Event('change'));
    expect(callback2).not.toHaveBeenCalled();

    // 离线态忽略 connection.change，恢复在线后触发一次并解绑
    let online = false;
    const callback3 = vi.fn();
    const unsub3 = subscribeNetworkChangeOnce({
      onNetworkChange: callback3,
      windowTarget: winTarget,
      connection: connTarget,
      isOnline: () => online
    });
    connTarget.dispatchEvent(new Event('change'));
    expect(callback3).not.toHaveBeenCalled();
    online = true;
    connTarget.dispatchEvent(new Event('change'));
    connTarget.dispatchEvent(new Event('change'));
    expect(callback3).toHaveBeenCalledTimes(1);
    unsub3();
  });
});
