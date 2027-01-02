import { serviceEnv } from '../../env';
import { FastGPTPluginClient } from '@fastgpt/global/sdk/fastgpt-plugin';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import { AsyncLocalStorage } from 'async_hooks';
import { WORKFLOW_IDEMPOTENCY_KEY_HEADER } from '../../core/workflow/memo/policy';
import {
  attachPluginErrorMeta,
  extractPluginErrorCode,
  extractPluginErrorReason,
  type PluginClientErrorMeta
} from './error';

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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * 在 fetch 响应边界捕获非 2xx HTTP 状态码与结构化错误码（独立于 lang），
 * 并在存在请求语言时按顶层/嵌套 reason 本地化错误文案。
 */
const handlePluginErrorResponse = async (response: Response): Promise<Response> => {
  if (response.ok) return response;

  const contentType = response.headers.get('Content-Type') ?? '';
  const payload: unknown = contentType.includes('application/json')
    ? await response
        .clone()
        .json()
        .catch(() => undefined)
    : undefined;

  const captureBox = PluginClientErrorContext.getStore();
  if (captureBox) {
    captureBox.meta = {
      status: response.status,
      code: extractPluginErrorCode(payload)
    };
  }

  const lang = PluginClientLocaleContext.getStore();
  if (!lang || !isRecord(payload) || !isRecord(payload.error)) return response;

  const reason = extractPluginErrorReason(payload);
  if (reason === undefined) return response;

  const headers = new Headers(response.headers);
  headers.delete('Content-Length');
  // 返回新的本地化 Response 前释放原响应体，避免未消费连接泄露。
  await response.body?.cancel().catch(() => {});

  return new Response(
    JSON.stringify({
      ...payload,
      error: {
        ...payload.error,
        message: parseI18nString(reason, lang)
      }
    }),
    {
      status: response.status,
      statusText: response.statusText,
      headers
    }
  );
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
