import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { SystemPluginToolTagRepository } from '@fastgpt/dal/db/repos/systemPluginToolTag/repo.type';
import * as dbTransaction from '@fastgpt/dal/db/transaction';
import {
  ApiRequestInputParseError,
  getZodError,
  getZodParseErrorInputSource
} from '@fastgpt/service/common/zod/requestParseError';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { createNextHttpContext } from '@test/utils/httpFixture';

const mocks = vi.hoisted(() => ({
  authSystemAdmin: vi.fn(),
  updateOrders: vi.fn<SystemPluginToolTagRepository['updateOrders']>()
}));

const { tagRepoOverrides } = vi.hoisted(
  (): {
    tagRepoOverrides: Partial<Pick<SystemPluginToolTagRepository, 'updateOrders'>>;
  } => ({ tagRepoOverrides: {} })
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
    tokenName: 'SystemPluginToolTagRepository',
    overrides: tagRepoOverrides
  });
});

import handler from '@/pages/api/core/plugin/admin/tool/tag/updateOrder';

describe('admin plugin tool tag updateOrder handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSystemAdmin.mockResolvedValue(undefined);
    mocks.updateOrders.mockResolvedValue(undefined);
    tagRepoOverrides.updateOrders = mocks.updateOrders;
  });

  afterEach(() => {
    resetDalRepoOverrides(tagRepoOverrides);
    vi.restoreAllMocks();
  });

  it.each([
    {
      name: 'empty tagId',
      body: { tags: [{ tagId: '', tagName: 'Tag', tagOrder: 0, isSystem: false }] },
      expectedPath: ['tags', 0, 'tagId']
    },
    {
      name: 'NaN tagOrder',
      body: { tags: [{ tagId: 'tag-1', tagName: 'Tag', tagOrder: Number.NaN, isSystem: false }] },
      expectedPath: ['tags', 0, 'tagOrder']
    },
    {
      name: 'Infinity tagOrder',
      body: {
        tags: [
          { tagId: 'tag-1', tagName: 'Tag', tagOrder: Number.POSITIVE_INFINITY, isSystem: false }
        ]
      },
      expectedPath: ['tags', 0, 'tagOrder']
    }
  ])(
    'rejects $name with ApiRequestInputParseError before opening a transaction',
    async ({ body, expectedPath }) => {
      const txSpy = vi.spyOn(dbTransaction, 'runInTransaction');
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
      expect(txSpy).not.toHaveBeenCalled();
      expect(mocks.updateOrders).not.toHaveBeenCalled();
    }
  );

  it('persists validated tag orders inside transaction', async () => {
    const tags = [{ tagId: 'tag-1', tagName: 'Tag', tagOrder: 2, isSystem: false }];
    const { req, res } = createNextHttpContext({ body: { tags } });

    await handler(req, res);

    expect(mocks.updateOrders).toHaveBeenCalledWith({
      data: { tags },
      tx: expect.objectContaining({ dialect: 'mongo' })
    });
  });
});
