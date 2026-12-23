import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { SystemPluginToolRepository } from '@fastgpt/dal/db/repos/systemPluginTool/repo.type';
import {
  ApiRequestInputParseError,
  getZodError,
  getZodParseErrorInputSource
} from '@fastgpt/service/common/zod/requestParseError';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { createNextHttpContext } from '@test/utils/httpFixture';

const mocks = vi.hoisted(() => ({
  authSystemAdmin: vi.fn(),
  upsertPluginOrders: vi.fn<SystemPluginToolRepository['upsertPluginOrders']>()
}));

const { systemToolOverrides } = vi.hoisted(
  (): {
    systemToolOverrides: Partial<Pick<SystemPluginToolRepository, 'upsertPluginOrders'>>;
  } => ({ systemToolOverrides: {} })
);

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (fn: unknown) => fn
}));

vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authSystemAdmin: mocks.authSystemAdmin
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'SystemPluginToolRepository',
    overrides: systemToolOverrides
  });
});

import handler from '@/pages/api/core/plugin/admin/tool/updateOrder';

describe('admin plugin tool updateOrder handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSystemAdmin.mockResolvedValue(undefined);
    mocks.upsertPluginOrders.mockResolvedValue(undefined);
    systemToolOverrides.upsertPluginOrders = mocks.upsertPluginOrders;
  });

  afterEach(() => {
    resetDalRepoOverrides(systemToolOverrides);
  });

  it.each([
    {
      name: 'empty pluginId',
      body: { plugins: [{ pluginId: '', pluginOrder: 0 }] },
      expectedPath: ['plugins', 0, 'pluginId']
    },
    {
      name: 'NaN pluginOrder',
      body: { plugins: [{ pluginId: 'systemTool-a', pluginOrder: Number.NaN }] },
      expectedPath: ['plugins', 0, 'pluginOrder']
    },
    {
      name: 'Infinity pluginOrder',
      body: { plugins: [{ pluginId: 'systemTool-a', pluginOrder: Number.POSITIVE_INFINITY }] },
      expectedPath: ['plugins', 0, 'pluginOrder']
    }
  ])(
    'rejects $name with ApiRequestInputParseError before writing repository',
    async ({ body, expectedPath }) => {
      const { req, res } = createNextHttpContext({ body });

      let caughtError: unknown;
      try {
        await handler(req, res);
      } catch (error) {
        caughtError = error;
      }

      expect(caughtError).toBeInstanceOf(ApiRequestInputParseError);
      expect(getZodParseErrorInputSource(caughtError)?.inputSource).toBe('body');
      expect(getZodError(caughtError)?.issues[0]?.path).toEqual(expectedPath);
      expect(mocks.upsertPluginOrders).not.toHaveBeenCalled();
    }
  );

  it('forwards validated plugins and assigns sequential order indexes', async () => {
    const { req, res } = createNextHttpContext({
      body: {
        plugins: [
          { pluginId: 'systemTool-b', pluginOrder: 5 },
          { pluginId: 'systemTool-a', pluginOrder: 1 }
        ]
      }
    });

    await handler(req, res);

    expect(mocks.upsertPluginOrders).toHaveBeenCalledWith({
      data: {
        plugins: [
          { pluginId: 'systemTool-b', pluginOrder: 0 },
          { pluginId: 'systemTool-a', pluginOrder: 1 }
        ]
      }
    });
  });
});
