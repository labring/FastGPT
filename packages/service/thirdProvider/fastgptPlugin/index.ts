import { serviceEnv } from '../../env';
import { FastGPTPluginClient } from '@fastgpt/global/sdk/fastgpt-plugin';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import { AsyncLocalStorage } from 'async_hooks';
import { WORKFLOW_IDEMPOTENCY_KEY_HEADER } from '../../core/workflow/memo/policy';
import {
  attachPluginErrorMeta,
  extractPluginErrorCode,
  localizePluginErrorPayload,
  type PluginClientErrorMeta
} from './error';

const MAX_PLUGIN_ERROR_BODY_BYTES = 64 * 1024;

const getPluginConfig = () => ({
  baseUrl: serviceEnv.PLUGIN_BASE_URL,
  token: serviceEnv.PLUGIN_TOKEN
});

export const PLUGIN_BASE_URL = serviceEnv.PLUGIN_BASE_URL;
export const PLUGIN_TOKEN = serviceEnv.PLUGIN_TOKEN;

type PluginClientErrorCaptureBox = {
  meta?: PluginClientErrorMeta;
};

const PluginClientLocaleContext = new AsyncLocalStorage<localeType | undefined>();
const PluginClientIdempotencyKeyContext = new AsyncLocalStorage<string | undefined>();
const PluginClientErrorContext = new AsyncLocalStorage<PluginClientErrorCaptureBox>();

export const withPluginClientLocale = <T>(lang: localeType | undefined, fn: () => Promise<T>) => {
  return PluginClientLocaleContext.run(lang, fn);
};

/** 为单次画布系统工具调用绑定确定性 `X-FastGPT-Idempotency-Key`（不覆盖显式同名头，不泄露给并发或 Agent 子调用）。 */
export const withPluginClientIdempotencyKey = <T>(
  idempotencyKey: string | undefined,
  fn: () => Promise<T>
) => {
  if (!idempotencyKey) return fn();
  return PluginClientIdempotencyKeyContext.run(idempotencyKey, fn);
};

/**
 * 在字节预算内读取非 2xx JSON 响应体的克隆分支；
 * 超限时立即取消克隆读取分支且不 await，避免 tee() 等待原始分支被 SDK 消费造成阻塞。
 */
const readBoundedJsonPayload = async (
  response: Response,
  maxBytes = MAX_PLUGIN_ERROR_BODY_BYTES
): Promise<unknown> => {
  const contentLengthHeader = response.headers.get('Content-Length');
  const contentLength = contentLengthHeader !== null ? Number(contentLengthHeader) : Number.NaN;
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return undefined;
  }

  let cloned: Response;
  try {
    cloned = response.clone();
  } catch {
    return undefined;
  }

  const body = cloned.body;
  if (!body) return undefined;

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        void reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    void reader.cancel().catch(() => {});
    return undefined;
  } finally {
    reader.releaseLock();
  }

  if (totalBytes === 0) return undefined;

  try {
    return JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf8'));
  } catch {
    return undefined;
  }
};

/**
 * 在 fetch 响应边界捕获非 2xx HTTP 状态码与结构化错误码（独立于 lang），
 * 并在字节预算内按请求语言本地化经过校验的顶层/嵌套 reason。
 */
const handlePluginErrorResponse = async (response: Response): Promise<Response> => {
  if (response.ok) return response;

  // 1. 先记录 HTTP 状态码，确保大响应跳过解析或非 JSON 响应时仍可准确分类。
  const captureBox = PluginClientErrorContext.getStore();
  if (captureBox) {
    captureBox.meta = { status: response.status };
  }

  const lang = PluginClientLocaleContext.getStore();
  const contentType = response.headers.get('Content-Type') ?? '';
  if ((!captureBox && !lang) || !contentType.includes('application/json')) {
    return response;
  }

  // 2. 在有界字节预算内读取 JSON 载荷，补充结构化错误码。
  const payload = await readBoundedJsonPayload(response);
  if (captureBox) {
    const code = extractPluginErrorCode(payload);
    if (code) {
      captureBox.meta = { status: response.status, code };
    }
  }

  if (!lang) return response;

  // 3. 校验并生成本地化错误载荷；非法或空译文时保持原始响应不变。
  const localizedPayload = localizePluginErrorPayload(payload, lang);
  if (!localizedPayload) return response;

  const headers = new Headers(response.headers);
  headers.delete('Content-Length');
  // 返回新的本地化 Response 前释放原响应体，避免未消费连接泄露。
  await response.body?.cancel().catch(() => {});

  return new Response(JSON.stringify(localizedPayload), {
    status: response.status,
    statusText: response.statusText,
    headers
  });
};

const localizedFetch: typeof globalThis.fetch = async (input, init) => {
  const idempotencyKey = PluginClientIdempotencyKeyContext.getStore();
  let finalInit = init;
  if (idempotencyKey) {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    );
    if (!headers.has(WORKFLOW_IDEMPOTENCY_KEY_HEADER)) {
      headers.set(WORKFLOW_IDEMPOTENCY_KEY_HEADER, idempotencyKey);
    }
    finalInit = { ...init, headers };
  }
  const response = await fetch(input, finalInit);
  return handlePluginErrorResponse(response);
};

/** 为每次插件客户端调用隔离错误元信息捕获上下文，避免并发请求互相覆盖。 */
const wrapPluginClient = (client: FastGPTPluginClient): FastGPTPluginClient =>
  new Proxy(client, {
    get(target, prop) {
      const val: unknown = Reflect.get(target, prop, target);
      if (typeof val !== 'function') return val;

      return (...args: unknown[]) => {
        const captureBox: PluginClientErrorCaptureBox = {};
        return PluginClientErrorContext.run(captureBox, () => {
          const result: unknown = Reflect.apply(val, target, args);
          if (
            typeof result === 'object' &&
            result !== null &&
            'then' in result &&
            typeof result.then === 'function'
          ) {
            return Promise.resolve(result).catch((error: unknown) => {
              throw attachPluginErrorMeta(error, captureBox.meta);
            });
          }
          return result;
        });
      };
    }
  });

let cachedClient: FastGPTPluginClient | undefined;
let cachedBaseUrl = '';
let cachedToken = '';

export const getPluginClient = (): FastGPTPluginClient => {
  const { baseUrl, token } = getPluginConfig();
  if (!cachedClient || cachedBaseUrl !== baseUrl || cachedToken !== token) {
    cachedBaseUrl = baseUrl;
    cachedToken = token;
    cachedClient = wrapPluginClient(
      new FastGPTPluginClient({
        baseUrl,
        token,
        fetch: localizedFetch
      })
    );
  }
  return cachedClient;
};

export const pluginClient = new Proxy({} as FastGPTPluginClient, {
  get(_target, prop) {
    const client = getPluginClient();
    const val: unknown = Reflect.get(client, prop, client);
    if (typeof val === 'function') {
      return val.bind(client);
    }
    return val;
  }
});
