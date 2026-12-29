import { fork } from 'node:child_process';
import type { PoolRequest, PoolResponse } from './runtime';

// send 返回 false 表示背压，消息仍已入队。等待写回调后再提交下一条，避免大结果重复发送或堆入管道。
export function createSender(send: (data: object, done: (error: Error | null) => void) => void) {
  let tail = Promise.resolve();
  return (data: object) => {
    tail = tail.then(
      () =>
        new Promise<void>((resolve, reject) => send(data, (err) => (err ? reject(err) : resolve())))
    );
    return tail;
  };
}

type Reply = { id: number; result: PoolResponse };
type Pending = { resolve: (value: PoolResponse) => void; reject: (err: Error) => void };

export function startScheduler(onStop: () => void) {
  const script = import.meta.url.endsWith('.ts') ? '../scheduler.ts' : './scheduler.js';
  const child = fork(new URL(script, import.meta.url), {
    env: { ...process.env, SANDBOX_TOKEN: '' }
  });
  const send = createSender((data, done) => child.send(data, done));
  const pending = new Map<number, Pending>();
  const ready = Promise.withResolvers<void>();
  let nextId = 0;
  let exitCode: number | undefined;

  function stop(code: number) {
    if (exitCode !== undefined) return;
    exitCode = code;
    onStop();
    const error = new Error('Sandbox scheduler stopped');
    if (code !== 0) ready.reject(error);
    for (const call of pending.values()) call.reject(error);
    pending.clear();
    // HTTP 降权后不能直接向 root 发信号，关闭 IPC 通知调度器回收所有 worker。
    if (child.connected) child.disconnect();
    setTimeout(() => process.exit(1), 5000).unref();
  }

  child.on('error', () => stop(1));
  child.once('disconnect', () => stop(1));
  // disconnect 是关停指令，exit 才表示调度器已完成回收。意外退出必须让容器重启。
  child.once('exit', (code) => {
    stop(1);
    process.exit(exitCode === 0 && code === 0 ? 0 : 1);
  });
  process.once('SIGTERM', () => stop(0));
  process.once('SIGINT', () => stop(0));

  child.on('message', (message: Reply | { ready: true }) => {
    if ('ready' in message) return ready.resolve();
    pending.get(message.id)?.resolve(message.result);
    pending.delete(message.id);
  });

  // 启动失败时绝不回退到 root 监听 HTTP。node 是镜像中的普通用户，与两个 worker 账户不同。
  process.setgroups!([]);
  process.setgid!(1000);
  process.setuid!(1000);

  return {
    ready: ready.promise,
    dispatch(request: PoolRequest) {
      return new Promise<PoolResponse>((resolve, reject) => {
        if (exitCode !== undefined) return reject(new Error('Sandbox scheduler stopped'));
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        void send({ id, request }).catch(() => stop(1));
      });
    }
  };
}
