import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { SandboxErrEnum } from '@fastgpt/global/common/error/code/sandbox';

const RpcRequestIdSchema = z.object({ id: z.number() });
const parseRpcRequestId = (raw: string) => RpcRequestIdSchema.parse(JSON.parse(raw) as unknown);
import {
  SANDBOX_WS_INITIAL_RETRY_DELAY_MS,
  SANDBOX_WS_MAX_RETRY_TOTAL_DURATION_MS,
  createSandboxReconnectController,
  subscribeNetworkChangeOnce
} from '@/pageComponents/chat/SandboxEditor/reconnect';

const apiMocks = vi.hoisted(() => ({
  getSandboxTicket: vi.fn(),
  checkSandboxExist: vi.fn(),
  downloadSandbox: vi.fn(),
  readSandboxFile: vi.fn(),
  uploadSandboxFile: vi.fn()
}));

vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/pageComponents/chat/SandboxEditor/modal', () => ({ default: () => null }));
vi.mock('@/pageComponents/chat/SandboxEditor/api', () => apiMocks);

const dom = new JSDOM('<!doctype html><html><body></body></html>');
vi.stubGlobal('window', dom.window);
vi.stubGlobal('document', dom.window.document);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

const { useSandboxFileStore } = await import('@/pageComponents/chat/SandboxEditor/hook');

afterAll(() => {
  dom.window.close();
  vi.unstubAllGlobals();
});

class FakeEventTarget<TEvent extends string> {
  private listeners = new Map<TEvent, Set<() => void>>();

  addEventListener(type: TEvent, listener: () => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: TEvent, listener: () => void) {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: TEvent) {
    Array.from(this.listeners.get(type) ?? []).forEach((listener) => listener());
  }

  listenerCount(type: TEvent) {
    return this.listeners.get(type)?.size ?? 0;
  }
}

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = 0;
  sent: string[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.({} as Event);
  }

  message(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }

  serverClose(code = 1011, reason = '') {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

describe('createSandboxReconnectController', () => {
  it('backs off exponentially from 3s until the 5-minute total budget is exhausted', () => {
    let now = 1_000;
    const controller = createSandboxReconnectController({ now: () => now });
    const delays: number[] = [];

    while (true) {
      const delay = controller.nextDelay();
      if (delay === null) break;
      delays.push(delay);
      now += delay;
    }

    expect(delays).toEqual([3_000, 6_000, 12_000, 24_000, 48_000, 96_000, 111_000]);
    expect(delays.reduce((sum, item) => sum + item, 0)).toBe(
      SANDBOX_WS_MAX_RETRY_TOTAL_DURATION_MS
    );
    expect(controller.nextDelay()).toBeNull();
  });

  it('stops cleanly when remaining budget is below 3s, tracks deadline expiry, and resets for new cycles', () => {
    let now = 0;
    const controller = createSandboxReconnectController({ now: () => now });

    expect(controller.isExpired()).toBe(false);
    expect(controller.nextDelay()).toBe(SANDBOX_WS_INITIAL_RETRY_DELAY_MS);
    now = SANDBOX_WS_MAX_RETRY_TOTAL_DURATION_MS;
    // 恰好到达 5 分钟边界仍允许执行按计划排入的最后一次尝试；超过 5 分钟才判过期。
    expect(controller.isExpired()).toBe(false);
    now = SANDBOX_WS_MAX_RETRY_TOTAL_DURATION_MS + 1;
    expect(controller.isExpired()).toBe(true);
    expect(controller.nextDelay()).toBeNull();

    controller.reset();
    expect(controller.isExpired()).toBe(false);
    expect(controller.nextDelay()).toBe(SANDBOX_WS_INITIAL_RETRY_DELAY_MS);
    now =
      SANDBOX_WS_MAX_RETRY_TOTAL_DURATION_MS + 1 + SANDBOX_WS_MAX_RETRY_TOTAL_DURATION_MS - 2_000;
    expect(controller.nextDelay()).toBeNull();
  });
});

describe('subscribeNetworkChangeOnce', () => {
  it('triggers once on online and detaches both window and connection listeners', () => {
    const windowTarget = new FakeEventTarget<'online'>();
    const connection = new FakeEventTarget<'change'>();
    const onNetworkChange = vi.fn();

    subscribeNetworkChangeOnce({
      onNetworkChange,
      windowTarget,
      connection,
      isOnline: () => true
    });

    expect(windowTarget.listenerCount('online')).toBe(1);
    expect(connection.listenerCount('change')).toBe(1);

    windowTarget.dispatch('online');
    connection.dispatch('change');

    expect(onNetworkChange).toHaveBeenCalledTimes(1);
    expect(windowTarget.listenerCount('online')).toBe(0);
    expect(connection.listenerCount('change')).toBe(0);
  });

  it('ignores connection change while offline and triggers once back online', () => {
    const windowTarget = new FakeEventTarget<'online'>();
    const connection = new FakeEventTarget<'change'>();
    const onNetworkChange = vi.fn();
    let online = false;

    const unsubscribe = subscribeNetworkChangeOnce({
      onNetworkChange,
      windowTarget,
      connection,
      isOnline: () => online
    });

    connection.dispatch('change');
    expect(onNetworkChange).not.toHaveBeenCalled();
    expect(connection.listenerCount('change')).toBe(1);

    online = true;
    connection.dispatch('change');
    expect(onNetworkChange).toHaveBeenCalledTimes(1);
    expect(windowTarget.listenerCount('online')).toBe(0);
    expect(connection.listenerCount('change')).toBe(0);

    // 重复清理安全无副作用。
    unsubscribe();
  });
});

describe('useSandboxFileStore reconnect lifecycle', () => {
  const originalWebSocket = globalThis.WebSocket;
  let container: HTMLDivElement;
  let root: Root;
  let latestStore: ReturnType<typeof useSandboxFileStore>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  const sandboxTarget = { appId: 'app-1' };

  const Harness = ({
    isPreparing = false,
    onError
  }: {
    isPreparing?: boolean;
    onError?: (err: Error) => void;
  }) => {
    latestStore = useSandboxFileStore({
      sandboxTarget,
      chatId: 'chat-1',
      isPreparing,
      onError
    });
    return null;
  };

  const render = async (props: { isPreparing?: boolean; onError?: (err: Error) => void } = {}) => {
    await act(async () => {
      root.render(React.createElement(Harness, props));
    });
  };

  const flush = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
    apiMocks.getSandboxTicket.mockReset();
    apiMocks.getSandboxTicket.mockResolvedValue({
      wsUrl: 'wss://sandbox.test/fs?ticket=t1',
      maxFileBytes: 1024 * 1024,
      workspaceRoot: '/workspace',
      sessionWorkDirectory: '/workspace'
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    consoleErrorSpy.mockRestore();
    vi.clearAllTimers();
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
  });

  it('exhausts 5-minute exponential backoff, ignores network changes mid-backoff, and restarts on online or manual retry', async () => {
    const onError = vi.fn();
    await render({ onError });
    await flush();

    // 代理每次 101 升级后立即 1011 断开（无有效 JSON-RPC 消息）：不应重置退避，且按 3→6→12→24→48→96→111s 耗尽。
    const expectedDelays = [3_000, 6_000, 12_000, 24_000, 48_000, 96_000, 111_000];
    for (let i = 0; i < expectedDelays.length; i++) {
      const ws = FakeWebSocket.instances[i];
      expect(ws).toBeDefined();
      await act(async () => {
        ws.open();
        ws.serverClose(1011);
      });
      expect(latestStore.connectError).toBeNull();

      // 退避进行中触发网络变化，不应打断或额外发起连接。
      if (i === 1) {
        await act(async () => {
          dom.window.dispatchEvent(new dom.window.Event('online'));
        });
        expect(FakeWebSocket.instances).toHaveLength(i + 1);
      }

      await act(async () => {
        await vi.advanceTimersByTimeAsync(expectedDelays[i] - 1);
      });
      expect(FakeWebSocket.instances).toHaveLength(i + 1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(FakeWebSocket.instances).toHaveLength(i + 2);
    }

    // 第 8 次连接（满 5 分钟）失败后停止自动重试，并展示可手动重试的错误态（不触发 onError 卸载面板）。
    await act(async () => {
      FakeWebSocket.instances[7].open();
      FakeWebSocket.instances[7].serverClose(1011);
    });
    expect(latestStore.connectError).toBe('chat:sandbox_connect_failed_max_attempts');
    expect(onError).not.toHaveBeenCalled();

    // 耗尽后不再继续重试。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60 * 1_000);
    });
    expect(FakeWebSocket.instances).toHaveLength(8);

    // 已结束重试状态下发生网络变化：自动重启并从 3 秒退避重新开始。
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.Event('online'));
    });
    await flush();
    expect(latestStore.connectError).toBeNull();
    expect(FakeWebSocket.instances).toHaveLength(9);

    // 验证重启后首次失败回到 3 秒间隔；随后手动点击重试可立即恢复并完成文件树 RPC。
    await act(async () => {
      FakeWebSocket.instances[8].serverClose(1011);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(FakeWebSocket.instances).toHaveLength(10);

    await act(async () => {
      latestStore.retryConnect();
    });
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(11);

    const recoveredWs = FakeWebSocket.instances[10];
    await act(async () => {
      recoveredWs.open();
    });
    await flush();
    const request = parseRpcRequestId(recoveredWs.sent[0]);
    await act(async () => {
      recoveredWs.message({
        jsonrpc: '2.0',
        id: request.id,
        result: { files: [{ name: 'a.txt', path: 'a.txt', type: 'file', level: 0 }] }
      });
    });
    expect(latestStore.isWsConnected).toBe(true);
    expect(latestStore.fileTree).toHaveLength(1);
  });

  it('stops immediately without network auto-retry on disk quota exceeded error', async () => {
    const onError = vi.fn();
    apiMocks.getSandboxTicket.mockRejectedValue({
      statusText: SandboxErrEnum.agentSandboxDiskQuotaExceeded,
      message: 'disk full'
    });

    await render({ onError });
    await flush();

    expect(apiMocks.getSandboxTicket).toHaveBeenCalledTimes(1);
    expect(latestStore.connectError).toBe('disk full');
    expect(onError).toHaveBeenCalledTimes(1);

    // 确定性业务错误不会随网络变化自动重连。
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.Event('online'));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(apiMocks.getSandboxTicket).toHaveBeenCalledTimes(1);
  });

  it('stays disconnected and skips ticket requests while preparing', async () => {
    await render({ isPreparing: true });
    await flush();
    expect(apiMocks.getSandboxTicket).not.toHaveBeenCalled();
    expect(latestStore.isWsConnected).toBe(false);

    await render({ isPreparing: false });
    await flush();
    expect(apiMocks.getSandboxTicket).toHaveBeenCalledTimes(1);
    await act(async () => {
      FakeWebSocket.instances[0].open();
    });
    expect(latestStore.isWsConnected).toBe(true);

    // 重新进入 preparing 时立刻对外表现为未连接。
    await render({ isPreparing: true });
    expect(latestStore.isWsConnected).toBe(false);
  });

  it('enters exhausted state without requesting a ticket and settles pending openFile when a timer wakes up past 5 minutes', async () => {
    await render();
    await flush();
    expect(apiMocks.getSandboxTicket).toHaveBeenCalledTimes(1);

    // 首次建连成功并加载文件树后断线，排入 3s 定时器。
    const firstWs = FakeWebSocket.instances[0];
    await act(async () => {
      firstWs.open();
    });
    await flush();
    const initialDirReq = parseRpcRequestId(firstWs.sent[0]);
    await act(async () => {
      firstWs.message({
        jsonrpc: '2.0',
        id: initialDirReq.id,
        result: { files: [{ name: 'a.txt', path: 'a.txt', type: 'file', level: 0 }] }
      });
      firstWs.serverClose(1011);
    });

    // 退避等待期间点击文件，随后模拟标签页挂起 10 分钟再唤醒：应拒绝等待中的读取并回滚临时加载态。
    let openPromise!: Promise<void>;
    await act(async () => {
      openPromise = latestStore.openFile('a.txt');
    });
    vi.setSystemTime(Date.now() + 10 * 60 * 1_000);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
      await openPromise;
    });
    await flush();

    expect(apiMocks.getSandboxTicket).toHaveBeenCalledTimes(1);
    expect(latestStore.connectError).toBe('chat:sandbox_connect_failed_max_attempts');
    expect(latestStore.openedFiles).toHaveLength(0);
  });

  it('resets backoff only on valid JSON-RPC responses or notifications, not incomplete or malformed frames', async () => {
    await render();
    await flush();

    // 第 1 次断开 -> 等待 3s 后发起第 2 次连接。
    await act(async () => {
      FakeWebSocket.instances[0].serverClose(1011);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);

    // 第 2 次建连后收到缺 result/error、空 error: {}、或同时含 result 与 error 的非法帧后断开：
    // 均不得清零退避，也不得误判结束在途 RPC，下一次仍需等 6s。
    const secondWs = FakeWebSocket.instances[1];
    await act(async () => {
      secondWs.open();
    });
    await flush();
    const dirReq = parseRpcRequestId(secondWs.sent[0]);
    await act(async () => {
      secondWs.message({ jsonrpc: '2.0', id: dirReq.id });
      secondWs.message({ jsonrpc: '2.0', id: dirReq.id, error: {} });
      secondWs.message({
        jsonrpc: '2.0',
        id: dirReq.id,
        result: { files: [] },
        error: { code: -1, message: 'conflict' }
      });
      secondWs.serverClose(1011);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(3);

    // 第 3 次收到有效 JSON-RPC 错误响应（含数值 code 与字符串 message）后断开：已清零退避，下一次只需等 3s。
    await act(async () => {
      FakeWebSocket.instances[2].open();
      FakeWebSocket.instances[2].message({
        jsonrpc: '2.0',
        id: 99,
        error: { code: -32603, message: 'internal error' }
      });
      FakeWebSocket.instances[2].serverClose(1011);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(4);
  });
});
