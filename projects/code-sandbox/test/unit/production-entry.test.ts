import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const close = vi.fn();
const serve = vi.fn(() => ({ close }));
const fork = vi.fn(() => child);
const child = Object.assign(new EventEmitter(), {
  connected: true,
  disconnect: vi.fn(),
  send: vi.fn()
});

vi.mock('@hono/node-server', () => ({ serve }));
// 多次导入生产入口时不重复配置进程级日志出口。
vi.mock('../../src/utils/logger', async (original) => ({
  ...(await original<typeof import('../../src/utils/logger')>()),
  configureLogger: vi.fn()
}));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  fork
}));

// 替代进程边界和监听调用，实际导入 index 并经过 Linux 启动分支、Hono 及调度 IPC。
function linuxProcess() {
  const signals = new EventEmitter();
  const runtime = {
    ...process,
    env: { ...process.env, NODE_ENV: 'production', SANDBOX_TOKEN: 'test' },
    platform: 'linux',
    once: signals.once.bind(signals),
    setgroups: vi.fn(),
    setgid: vi.fn(),
    setuid: vi.fn(),
    exit: vi.fn()
  };
  vi.stubGlobal('process', runtime);
  return { runtime, signals };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.resetAllMocks();
  child.removeAllListeners();
  child.connected = true;
});

describe('Linux production entry', () => {
  it('forks before dropping groups, gid and uid, then listens and waits for shutdown', async () => {
    const { runtime, signals } = linuxProcess();
    const { poolReady } = await import('../../src/index');
    child.emit('message', { ready: true });
    await poolReady;

    expect(fork).toHaveBeenCalledBefore(runtime.setgroups);
    expect(runtime.setgroups).toHaveBeenCalledWith([]);
    expect(runtime.setgroups).toHaveBeenCalledBefore(runtime.setgid);
    expect(runtime.setgid).toHaveBeenCalledWith(1000);
    expect(runtime.setgid).toHaveBeenCalledBefore(runtime.setuid);
    expect(runtime.setuid).toHaveBeenCalledWith(1000);
    expect(runtime.setuid).toHaveBeenCalledBefore(serve);
    expect(serve).toHaveBeenCalledOnce();

    vi.useFakeTimers();
    signals.emit('SIGTERM');
    expect(close).toHaveBeenCalledOnce();
    expect(child.disconnect).toHaveBeenCalledOnce();
    expect(runtime.exit).not.toHaveBeenCalled();
    child.emit('exit', 0);
    expect(runtime.exit).toHaveBeenCalledWith(0);
  });

  it('never listens if dropping privileges fails', async () => {
    const { runtime } = linuxProcess();
    runtime.setuid.mockImplementation(() => {
      throw new Error('setuid failed');
    });
    await expect(import('../../src/index')).rejects.toThrow('setuid failed');
    expect(serve).not.toHaveBeenCalled();
  });

  it('settles an in-flight HTTP request when scheduler IPC disconnects', async () => {
    const { runtime } = linuxProcess();
    const { app, poolReady } = await import('../../src/index');
    child.emit('message', { ready: true });
    await poolReady;
    const sent = Promise.withResolvers<void>();
    child.send.mockImplementation((_message, done) => {
      done(null);
      sent.resolve();
    });
    const response = app.request('/sandbox/js', {
      method: 'POST',
      headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'function main() { return 42; }' })
    });
    await sent.promise;
    vi.useFakeTimers();
    child.connected = false;
    child.emit('disconnect');
    expect(close).toHaveBeenCalledOnce();
    expect(await (await response).json()).toEqual({
      success: false,
      message: 'Sandbox scheduler stopped'
    });
    child.emit('exit', 0);
    expect(runtime.exit).toHaveBeenCalledWith(1);
  });
});
