import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { OpenApiRepository } from '@fastgpt/dal/db/repos/openApi/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

// 全局 setup 会预加载鉴权链并缓存模块级 logger；清理模块缓存后再加载 tools.ts 以便注入测试 logger 与仓储代理。
vi.hoisted(() => vi.resetModules());

const { openApiRepoOverrides, loggerMock } = vi.hoisted(
  (): {
    openApiRepoOverrides: Partial<
      Pick<OpenApiRepository, 'incrementUsagePointsByApiKey' | 'touchLastUsedTime'>
    >;
    loggerMock: {
      trace: ReturnType<typeof vi.fn>;
      debug: ReturnType<typeof vi.fn>;
      info: ReturnType<typeof vi.fn>;
      warn: ReturnType<typeof vi.fn>;
      error: ReturnType<typeof vi.fn>;
      fatal: ReturnType<typeof vi.fn>;
    };
  } => ({
    openApiRepoOverrides: {},
    loggerMock: {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn()
    }
  })
);

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'OpenApiRepository',
    overrides: openApiRepoOverrides
  });
});

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/logger')>()),
  getLogger: () => loggerMock
}));

const { updateApiKeyUsage, updateApiKeyUsedTime } =
  await import('@fastgpt/service/support/openapi/tools');

describe('support/openapi/tools', () => {
  beforeEach(() => {
    resetDalRepoOverrides(openApiRepoOverrides);
    loggerMock.error.mockClear();
  });

  afterEach(() => {
    resetDalRepoOverrides(openApiRepoOverrides);
  });

  it('redacts raw apikey when updateApiKeyUsage fails asynchronously or synchronously', async () => {
    const secretApiKey = 'fastgpt-secret-credential-xyz';
    const asyncErr = new Error('async usage write failed');

    openApiRepoOverrides.incrementUsagePointsByApiKey = vi.fn().mockRejectedValue(asyncErr);
    expect(() => updateApiKeyUsage({ apikey: secretApiKey, totalPoints: 12.5 })).not.toThrow();

    await vi.waitFor(() => {
      expect(loggerMock.error).toHaveBeenCalledTimes(1);
    });
    expect(loggerMock.error).toHaveBeenCalledWith('Failed to update API key usage points', {
      totalPoints: 12.5,
      error: asyncErr
    });
    expect(JSON.stringify(loggerMock.error.mock.calls)).not.toContain(secretApiKey);

    loggerMock.error.mockClear();
    const syncErr = new Error('sync usage write failed');
    openApiRepoOverrides.incrementUsagePointsByApiKey = vi.fn(() => {
      throw syncErr;
    });
    expect(() => updateApiKeyUsage({ apikey: secretApiKey, totalPoints: 3 })).not.toThrow();

    expect(loggerMock.error).toHaveBeenCalledTimes(1);
    expect(loggerMock.error).toHaveBeenCalledWith('Failed to update API key usage points', {
      totalPoints: 3,
      error: syncErr
    });
    expect(JSON.stringify(loggerMock.error.mock.calls)).not.toContain(secretApiKey);
  });

  it('logs apiKeyId without throwing when updateApiKeyUsedTime fails asynchronously or synchronously', async () => {
    const apiKeyId = '68ad85a7463006c963799a00';
    const asyncErr = new Error('async touch failed');

    openApiRepoOverrides.touchLastUsedTime = vi.fn().mockRejectedValue(asyncErr);
    expect(() => updateApiKeyUsedTime(apiKeyId)).not.toThrow();

    await vi.waitFor(() => {
      expect(loggerMock.error).toHaveBeenCalledTimes(1);
    });
    expect(loggerMock.error).toHaveBeenCalledWith('Failed to update API key last used time', {
      apiKeyId,
      error: asyncErr
    });

    loggerMock.error.mockClear();
    const syncErr = new Error('sync touch failed');
    openApiRepoOverrides.touchLastUsedTime = vi.fn(() => {
      throw syncErr;
    });
    expect(() => updateApiKeyUsedTime(apiKeyId)).not.toThrow();

    expect(loggerMock.error).toHaveBeenCalledTimes(1);
    expect(loggerMock.error).toHaveBeenCalledWith('Failed to update API key last used time', {
      apiKeyId,
      error: syncErr
    });
  });
});
