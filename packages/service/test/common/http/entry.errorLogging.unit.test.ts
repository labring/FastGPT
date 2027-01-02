import type { OpenTelemetrySink } from '@fastgpt-sdk/otel/logger';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { createNextHttpContext } from '@test/utils/httpFixture';

type ExportedLogRecord = Parameters<OpenTelemetrySink>[0];

const otelExportSpy = vi.hoisted(() => {
  vi.resetModules();
  return vi.fn<(record: ExportedLogRecord) => void>();
});

vi.unmock('@fastgpt/service/common/http/entry');
vi.unmock('@fastgpt/service/common/logger');
vi.unmock('@fastgpt/service/common/response');
vi.mock('@fastgpt/service/common/profiling', () => ({ markProfileError: vi.fn() }));
vi.mock('../../../../../sdk/otel/src/logger/otel', () => ({
  getOpenTelemetrySink: () => otelExportSpy
}));

import { configureLoggerFromEnv, disposeLogger } from '@fastgpt-sdk/otel/logger';
import { createApiEntry } from '@fastgpt/service/common/http/entry';
import { createApiI18n } from '@fastgpt/service/common/i18n/request';
import { LogCategories } from '@fastgpt/service/common/logger';
import { generatedLoaders } from '@fastgpt/web/i18n/resourceLoaders.generated';

/** 通过真实服务端 Logger 与 SDK OTel 过滤器验证关闭/流式响应下 UserConfigError 的导出边界。 */
describe('createApiEntry closed-response OTel log export boundary', () => {
  const requestI18n = createApiI18n(generatedLoaders);

  beforeAll(async () => {
    await disposeLogger();
    await configureLoggerFromEnv({
      env: {
        LOG_ENABLE_CONSOLE: false,
        LOG_ENABLE_OTEL: true,
        LOG_OTEL_LEVEL: 'info'
      },
      defaultCategory: ['system'],
      defaultServiceName: 'fastgpt-client',
      sensitiveProperties: ['fastgpt']
    });
  });

  beforeEach(() => {
    otelExportSpy.mockClear();
  });

  afterAll(async () => {
    await disposeLogger();
  });

  const getExportedHttpErrorRecords = () =>
    otelExportSpy.mock.calls
      .map(([record]) => record)
      .filter(
        (record) =>
          record.category.length === LogCategories.HTTP.ERROR.length &&
          record.category.every((segment, index) => segment === LogCategories.HTTP.ERROR[index])
      );

  it.each([
    {
      name: 'pre-header client disconnect',
      prepareResponse: (res: ReturnType<typeof createNextHttpContext>['res']) => {
        res.destroy();
      }
    },
    {
      name: 'partial response already written',
      prepareResponse: (res: ReturnType<typeof createNextHttpContext>['res']) => {
        res.write('partial');
      }
    }
  ])(
    'keeps UserConfigError and its cause out of OTel export on $name when LOG_OTEL_LEVEL=info',
    async ({ prepareResponse }) => {
      const { req, res } = createNextHttpContext({ method: 'POST', url: '/api/test/config' });
      const secretCause = 'synthetic-user-config-cause-secret';
      const configError = new UserConfigError('Invalid upstream API key', undefined, {
        cause: new Error(secretCause)
      });

      await createApiEntry({ requestI18n })(async () => {
        prepareResponse(res);
        throw configError;
      })(req, res);

      expect(res.destroyed).toBe(true);
      expect(res.json).not.toHaveBeenCalled();
      expect(getExportedHttpErrorRecords()).toHaveLength(0);
      expect(JSON.stringify(otelExportSpy.mock.calls)).not.toContain(secretCause);
      expect(JSON.stringify(otelExportSpy.mock.calls)).not.toContain('Invalid upstream API key');
    }
  );

  it.each([
    {
      name: 'pre-header client disconnect',
      prepareResponse: (res: ReturnType<typeof createNextHttpContext>['res']) => {
        res.destroy();
      },
      expectedMessage: 'API request failed after connection closed'
    },
    {
      name: 'partial response already written',
      prepareResponse: (res: ReturnType<typeof createNextHttpContext>['res']) => {
        res.write('partial');
      },
      expectedMessage: 'API response stream failed'
    }
  ])(
    'continues exporting ordinary unexpected errors to OTel on $name',
    async ({ prepareResponse, expectedMessage }) => {
      const { req, res } = createNextHttpContext({ method: 'POST', url: '/api/test/unexpected' });
      const unexpectedError = new Error('Unexpected upstream failure');

      await createApiEntry({ requestI18n })(async () => {
        prepareResponse(res);
        throw unexpectedError;
      })(req, res);

      expect(res.destroyed).toBe(true);
      expect(res.json).not.toHaveBeenCalled();
      const exportedErrors = getExportedHttpErrorRecords();
      expect(exportedErrors).toHaveLength(1);
      expect(exportedErrors[0]).toMatchObject({
        level: 'error',
        rawMessage: `${expectedMessage}: {*}`,
        properties: expect.objectContaining({
          url: '/api/test/unexpected',
          statusCode: 500,
          error: unexpectedError
        })
      });
    }
  );

  it('continues exporting unexpected errors that only wrap UserConfigError as cause', async () => {
    const { req, res } = createNextHttpContext({ method: 'POST', url: '/api/test/wrapped-cause' });
    const wrappedError = new Error('Internal failure', {
      cause: new UserConfigError('Invalid API key')
    });

    await createApiEntry({ requestI18n })(async () => {
      res.destroy();
      throw wrappedError;
    })(req, res);

    const exportedErrors = getExportedHttpErrorRecords();
    expect(exportedErrors).toHaveLength(1);
    expect(exportedErrors[0]?.level).toBe('error');
    expect(exportedErrors[0]?.properties.error).toBe(wrappedError);
  });
});
