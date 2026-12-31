import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import axiosLibrary, { AxiosError, type AxiosAdapter } from 'axios';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getOpenTelemetrySink } from '@fastgpt-sdk/otel/logger';
import { createNextHttpContext } from '@test/utils/httpFixture';

vi.hoisted(() => vi.resetModules());
vi.unmock('@fastgpt/service/common/logger');
vi.unmock('@fastgpt/service/common/api/axios');
vi.unmock('@fastgpt/service/common/http/entry');
vi.unmock('@fastgpt/service/common/response');

import { axiosWithoutSSRF } from '@fastgpt/service/common/api/axios';
import { createApiEntry } from '@fastgpt/service/common/http/entry';
import { useApiDatasetRequest } from '@fastgpt/service/core/dataset/apiDataset/custom/api';
import { useFeishuDatasetRequest } from '@fastgpt/service/core/dataset/apiDataset/feishuDataset/api';
import { runApiDatasetHttpRequest } from '@fastgpt/service/core/dataset/apiDataset/httpError';
import { useYuqueDatasetRequest } from '@fastgpt/service/core/dataset/apiDataset/yuqueDataset/api';

type CapturedConsoleRecord = {
  level: 'log' | 'debug' | 'info' | 'warn' | 'error';
  text: string;
};

type CapturedOtelRecord = {
  severityText?: string;
  body?: unknown;
  attributes?: Record<string, unknown>;
};

const createProviderApi = (provider: 'feishu' | 'yuque' | 'custom', marker: string) => {
  if (provider === 'feishu') {
    return useFeishuDatasetRequest({
      feishuServer: {
        appId: 'synthetic-app',
        appSecret: marker,
        folderToken: 'synthetic-folder'
      }
    });
  }
  if (provider === 'yuque') {
    return useYuqueDatasetRequest({
      yuqueServer: { userId: 'synthetic-group', token: marker }
    });
  }
  return useApiDatasetRequest({
    apiServer: { baseUrl: 'https://93.184.216.34', authorization: marker }
  });
};

const providerErrorMessage = {
  feishu: 'Feishu dataset request failed',
  yuque: 'Yuque dataset request failed',
  custom: 'API dataset request failed'
} as const;

const excludedLogTokens = [
  'app_secret',
  'X-Auth-Token',
  'Authorization',
  'config',
  'cause',
  'headers',
  'request:',
  'response:',
  '"request":',
  '"response":',
  '?token='
];

/** 保留真实 Axios 拦截器与 console/OTel sink，只在网络适配层注入合成失败。 */
describe('API dataset request error logging', () => {
  const marker = 'synthetic-source-provider-private-token';
  const consoleRecords: CapturedConsoleRecord[] = [];
  const otelRecords: CapturedOtelRecord[] = [];
  const originalAdapter = axiosLibrary.defaults.adapter;
  const originalTokenAdapter = axiosWithoutSSRF.defaults.adapter;
  let dispose: () => Promise<void>;

  beforeAll(async () => {
    const sdkRequire = createRequire(resolve(process.cwd(), '../../sdk/otel/package.json'));
    const logtapePath = sdkRequire.resolve('@logtape/logtape').replace(/\.cjs$/, '.js');
    const prettyPath = sdkRequire.resolve('@logtape/pretty').replace(/\.cjs$/, '.js');
    const logtape = await import(pathToFileURL(logtapePath).href);
    const { getPrettyFormatter } = await import(pathToFileURL(prettyPath).href);
    const capture =
      (level: CapturedConsoleRecord['level']) =>
      (...parts: unknown[]) => {
        consoleRecords.push({ level, text: parts.map(String).join(' ') });
      };
    const captureConsole = {
      log: capture('log'),
      debug: capture('debug'),
      info: capture('info'),
      warn: capture('warn'),
      error: capture('error')
    };
    const otel = getOpenTelemetrySink({
      loggerProvider: {
        getLogger: () => ({
          emit: (record: CapturedOtelRecord) => otelRecords.push(record)
        })
      }
    });
    await logtape.configure({
      contextLocalStorage: new AsyncLocalStorage(),
      sinks: {
        console: logtape.getConsoleSink({
          console: captureConsole,
          formatter: getPrettyFormatter({ wordWrap: false, inspectOptions: { depth: 5 } })
        }),
        otel
      },
      loggers: [{ category: [], lowestLevel: 'trace', sinks: ['console', 'otel'] }]
    });
    dispose = logtape.dispose;
  });

  afterAll(async () => {
    await dispose?.();
  });

  afterEach(() => {
    axiosLibrary.defaults.adapter = originalAdapter;
    axiosWithoutSSRF.defaults.adapter = originalTokenAdapter;
  });

  it.each(['feishu', 'yuque', 'custom'] as const)(
    '%s logs 401/403 as warn and keeps the original rejection without logging credentials',
    async (provider) => {
      for (const status of [401, 403] as const) {
        consoleRecords.length = 0;
        otelRecords.length = 0;
        let failure: AxiosError | undefined;
        let secretWasInRequest = false;
        let adapterCalls = 0;
        const adapter: AxiosAdapter = async (config) => {
          adapterCalls++;
          const body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
          secretWasInRequest =
            provider === 'feishu'
              ? body?.app_secret === marker
              : provider === 'yuque'
                ? config.headers.get('X-Auth-Token') === marker
                : config.headers.get('Authorization') === `Bearer ${marker}`;
          failure = new AxiosError(
            marker,
            'ERR_BAD_REQUEST',
            config,
            { _header: marker },
            {
              config,
              status,
              statusText: marker,
              headers: { 'x-private-response': marker },
              data: { message: marker, msg: marker }
            }
          );
          Object.assign(failure, { cause: new Error(marker) });
          throw failure;
        };
        axiosLibrary.defaults.adapter = adapter;
        axiosWithoutSSRF.defaults.adapter = adapter;

        const api = createProviderApi(provider, marker);
        const rejected = await api.listFiles({}).catch((error) => error);

        expect(adapterCalls).toBe(1);
        expect(secretWasInRequest).toBe(true);
        expect(failure).toBeInstanceOf(AxiosError);
        expect(rejected).toBe(failure);
        expect(consoleRecords).toHaveLength(1);
        expect(consoleRecords[0].level).toBe('warn');
        expect(otelRecords).toHaveLength(1);
        expect(otelRecords[0].severityText).toBe('warning');
        expect({
          consoleContainsSecret: JSON.stringify(consoleRecords).includes(marker),
          otelContainsSecret: JSON.stringify(otelRecords).includes(marker)
        }).toEqual({ consoleContainsSecret: false, otelContainsSecret: false });

        for (const records of [consoleRecords, otelRecords]) {
          const log = JSON.stringify(records);
          for (const excluded of excludedLogTokens) {
            expect(log).not.toContain(excluded);
          }
          expect(log).toContain(providerErrorMessage[provider]);
          expect(log).toContain('HttpRequestError');
          expect(log).toContain('HTTP request failed');
          expect(log).toContain('ERR_BAD_REQUEST');
          expect(log).toContain(String(status));
        }
      }
    }
  );

  it.each(['feishu', 'yuque', 'custom'] as const)(
    '%s keeps error level for upstream 5xx and network failures without logging credentials',
    async (provider) => {
      const failureCases = [
        { code: 'ERR_BAD_RESPONSE', status: 503 },
        { code: 'ECONNRESET', status: undefined }
      ] as const;

      for (const { code, status } of failureCases) {
        consoleRecords.length = 0;
        otelRecords.length = 0;
        let failure: AxiosError | undefined;
        const adapter: AxiosAdapter = async (config) => {
          failure = new AxiosError(
            marker,
            code,
            config,
            { _header: marker },
            status
              ? {
                  config,
                  status,
                  statusText: marker,
                  headers: { 'x-private-response': marker },
                  data: { message: marker }
                }
              : undefined
          );
          throw failure;
        };
        axiosLibrary.defaults.adapter = adapter;
        axiosWithoutSSRF.defaults.adapter = adapter;

        const api = createProviderApi(provider, marker);
        const rejected = await api.listFiles({}).catch((error) => error);

        expect(rejected).toBe(failure);
        expect(consoleRecords).toHaveLength(1);
        expect(consoleRecords[0].level).toBe('error');
        expect(otelRecords).toHaveLength(1);
        expect(otelRecords[0].severityText).toBe('error');
        expect(JSON.stringify(consoleRecords)).not.toContain(marker);
        expect(JSON.stringify(otelRecords)).not.toContain(marker);
        expect(JSON.stringify(consoleRecords)).toContain(code);
        if (status) {
          expect(JSON.stringify(consoleRecords)).toContain(String(status));
        }
      }
    }
  );

  it('NextAPI + runApiDatasetHttpRequest maps Feishu 403 to HTTP 403 with zero error logs and keeps 503 as HTTP 500', async () => {
    const entry = createApiEntry({
      requestI18n: async (_ctx, fn) => fn()
    });
    const route = entry(async () => {
      const api = createProviderApi('feishu', marker);
      return runApiDatasetHttpRequest(() => api.listFiles({}));
    });

    // 1. 飞书返回 HTTP 403：出口返回 HTTP 403，且全程零 error 日志（仅适配器 1 条 warn，无 System unexpected error）。
    consoleRecords.length = 0;
    otelRecords.length = 0;
    const forbiddenAdapter: AxiosAdapter = async (config) => {
      if (config.url?.includes('/tenant_access_token/')) {
        return {
          config,
          status: 200,
          statusText: 'OK',
          headers: {},
          data: { code: 0, tenant_access_token: 'tenant-token' }
        };
      }
      throw new AxiosError(
        'Request failed with status code 403',
        'ERR_BAD_REQUEST',
        config,
        undefined,
        {
          config,
          status: 403,
          statusText: 'Forbidden',
          headers: {},
          data: { code: 99991672, msg: 'drive scope missing' }
        }
      );
    };
    axiosLibrary.defaults.adapter = forbiddenAdapter;
    axiosWithoutSSRF.defaults.adapter = forbiddenAdapter;

    const forbiddenCtx = createNextHttpContext({ url: '/api/core/dataset/apiDataset/list' });
    await route(forbiddenCtx.req, forbiddenCtx.res);

    expect(forbiddenCtx.res.statusCode).toBe(403);
    expect(vi.mocked(forbiddenCtx.res.json)).toHaveBeenCalledWith({
      code: 403,
      statusText: '',
      message: 'drive scope missing',
      data: null
    });
    expect(consoleRecords.filter((item) => item.level === 'error')).toHaveLength(0);
    const warnLogs = consoleRecords.filter((item) => item.level === 'warn');
    expect(warnLogs.map((item) => item.text)).toEqual([
      expect.stringContaining('Feishu dataset request failed')
    ]);
    expect(JSON.stringify(consoleRecords)).not.toContain('System unexpected error');
    expect(JSON.stringify(consoleRecords)).not.toContain(marker);

    // 2. 飞书返回 HTTP 503：出口仍返回 HTTP 500，并保留适配器与 System unexpected error 告警。
    consoleRecords.length = 0;
    otelRecords.length = 0;
    const unavailableAdapter: AxiosAdapter = async (config) => {
      if (config.url?.includes('/tenant_access_token/')) {
        return {
          config,
          status: 200,
          statusText: 'OK',
          headers: {},
          data: { code: 0, tenant_access_token: 'tenant-token' }
        };
      }
      throw new AxiosError(
        'Request failed with status code 503',
        'ERR_BAD_RESPONSE',
        config,
        undefined,
        {
          config,
          status: 503,
          statusText: 'Service Unavailable',
          headers: {},
          data: { msg: 'feishu upstream unavailable' }
        }
      );
    };
    axiosLibrary.defaults.adapter = unavailableAdapter;
    axiosWithoutSSRF.defaults.adapter = unavailableAdapter;

    const unavailableCtx = createNextHttpContext({ url: '/api/core/dataset/apiDataset/list' });
    await route(unavailableCtx.req, unavailableCtx.res);

    expect(unavailableCtx.res.statusCode).toBe(500);
    expect(vi.mocked(unavailableCtx.res.json)).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 500,
        statusText: 'error',
        message: 'feishu upstream unavailable',
        data: null
      })
    );
    const errorLogs = consoleRecords.filter((item) => item.level === 'error');
    expect(errorLogs.some((item) => item.text.includes('Feishu dataset request failed'))).toBe(
      true
    );
    expect(errorLogs.some((item) => item.text.includes('System unexpected error'))).toBe(true);
  });
});
