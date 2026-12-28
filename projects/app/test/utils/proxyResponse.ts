import type { Server } from 'node:http';
import { expect } from 'vitest';

/** 真实 HTTP 测试不经过 Next 路由，给压缩清理和请求取消各预留一个 close 监听器。 */
export const trackProxyCloseListeners = (server: Server) => {
  let peak = 0;
  server.prependOnceListener('request', (_, res) => {
    res.on('newListener', (event) => {
      // newListener 在实际注册前触发。
      if (event === 'close') peak = Math.max(peak, res.listenerCount('close') + 1);
    });
  });

  return () => {
    expect(peak).toBeGreaterThan(0);
    expect(peak + 2).toBeLessThanOrEqual(10);
  };
};
