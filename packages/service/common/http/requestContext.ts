import { AsyncLocalStorage } from 'node:async_hooks';

type HttpRequestContext = {
  readonly requestOrigins?: readonly string[];
};

// Next.js/Turbopack 拆包可能加载多份模块副本，使用进程内共享 Symbol 保持上下文唯一。
const HTTP_REQUEST_CONTEXT_STORAGE_KEY = Symbol.for('@fastgpt/service/http-request-context');

const getHttpRequestContextStorage = (): AsyncLocalStorage<HttpRequestContext> => {
  const existing = Reflect.get(globalThis, HTTP_REQUEST_CONTEXT_STORAGE_KEY);
  if (existing instanceof AsyncLocalStorage) return existing;
  const created = new AsyncLocalStorage<HttpRequestContext>();
  Reflect.set(globalThis, HTTP_REQUEST_CONTEXT_STORAGE_KEY, created);
  return created;
};

/** 在当前异步调用链中绑定本次请求的通用来源上下文；嵌套调用直接以新上下文覆盖，防止跨请求泄漏。 */
export const runWithHttpRequestContext = <T>(context: HttpRequestContext, fn: () => T): T =>
  getHttpRequestContextStorage().run(context, fn);

/** 读取当前异步调用链上的候选请求来源列表（未进入 HTTP/Worker 请求上下文时返回 undefined）。 */
export const getCurrentRequestOrigins = (): readonly string[] | undefined =>
  getHttpRequestContextStorage().getStore()?.requestOrigins;
