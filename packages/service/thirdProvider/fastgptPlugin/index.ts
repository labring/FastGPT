import { serviceEnv } from '../../env';
import { FastGPTPluginClient } from '@fastgpt/global/sdk/fastgpt-plugin';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import { AsyncLocalStorage } from 'async_hooks';
import { WORKFLOW_IDEMPOTENCY_KEY_HEADER } from '../../core/workflow/memo/policy';

const getPluginConfig = () => ({
  baseUrl: serviceEnv.PLUGIN_BASE_URL,
  token: serviceEnv.PLUGIN_TOKEN
});

export const PLUGIN_BASE_URL = serviceEnv.PLUGIN_BASE_URL;
export const PLUGIN_TOKEN = serviceEnv.PLUGIN_TOKEN;

const PluginClientLocaleContext = new AsyncLocalStorage<localeType | undefined>();
const PluginClientIdempotencyKeyContext = new AsyncLocalStorage<string | undefined>();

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

const localizePluginErrorResponse = async (response: Response): Promise<Response> => {
  const lang = PluginClientLocaleContext.getStore();
  if (response.ok || !lang) return response;

  const contentType = response.headers.get('Content-Type') ?? '';
  if (!contentType.includes('application/json')) return response;

  const payload = await response
    .clone()
    .json()
    .catch(() => undefined);
  const reason = payload?.error?.reason;
  if (!reason || typeof reason !== 'object' || typeof reason.en !== 'string') return response;
  const headers = new Headers(response.headers);
  headers.delete('Content-Length');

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
  return localizePluginErrorResponse(response);
};

let cachedClient: FastGPTPluginClient | undefined;
let cachedBaseUrl = '';
let cachedToken = '';

export const getPluginClient = (): FastGPTPluginClient => {
  const { baseUrl, token } = getPluginConfig();
  if (!cachedClient || cachedBaseUrl !== baseUrl || cachedToken !== token) {
    cachedBaseUrl = baseUrl;
    cachedToken = token;
    cachedClient = new FastGPTPluginClient({
      baseUrl,
      token,
      fetch: localizedFetch
    });
  }
  return cachedClient;
};

export const pluginClient = new Proxy({} as FastGPTPluginClient, {
  get(_target, prop) {
    const client = getPluginClient();
    const val = (client as any)[prop];
    if (typeof val === 'function') {
      return val.bind(client);
    }
    return val;
  }
});
