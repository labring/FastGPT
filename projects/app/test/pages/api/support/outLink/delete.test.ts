import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { OutLinkRepository } from '@fastgpt/dal/db/repos/outLink/repo.type';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ManagePermissionVal } from '@fastgpt/global/support/permission/constant';
import { removeWechatPollJob } from '@fastgpt/service/support/outLink/wechat/mq';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { createNextHttpContext } from '@test/utils/httpFixture';
import handler from '@/pages/api/support/outLink/delete';

const mocks = vi.hoisted(() => ({
  authOutLinkCrud: vi.fn(),
  deleteById: vi.fn<OutLinkRepository['deleteById']>(),
  outLinkRepoOverrides: {} as Partial<OutLinkRepository>
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'OutLinkRepository',
    overrides: mocks.outLinkRepoOverrides
  });
});

vi.mock('@fastgpt/service/support/permission/publish/authLink', () => ({
  authOutLinkCrud: mocks.authOutLinkCrud
}));

vi.mock('@fastgpt/service/support/outLink/wechat/mq', () => ({
  removeWechatPollJob: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  addAuditLog: vi.fn(),
  getI18nAppType: vi.fn(() => 'workflow')
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (fn: unknown) => fn
}));

const id = '68ad85a7463006c963799a05';
const request = (query: Record<string, string>) => {
  const { req, res } = createNextHttpContext({
    method: 'DELETE',
    url: '/api/support/outLink/delete',
    query
  });
  return handler(req, res);
};

describe('delete outlink', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(mocks.outLinkRepoOverrides);
    mocks.outLinkRepoOverrides.deleteById = mocks.deleteById;
    mocks.deleteById.mockResolvedValue(1);
    mocks.authOutLinkCrud.mockResolvedValue({
      tmbId: 'tmb-id',
      teamId: 'team-id',
      outLink: { _id: id, type: 'share', name: 'link' },
      app: { name: 'app', type: 'workflow' }
    });
  });

  it('authenticates with ManagePermissionVal and deletes outlink', async () => {
    await request({ id });

    expect(mocks.authOutLinkCrud).toHaveBeenCalledWith(
      expect.objectContaining({
        outLinkId: id,
        authToken: true,
        per: ManagePermissionVal
      })
    );
    expect(mocks.deleteById).toHaveBeenCalledWith({ id, teamId: 'team-id' });
  });

  it('removes the pending WeChat job after deleting the authorized channel', async () => {
    mocks.authOutLinkCrud.mockResolvedValue({
      tmbId: 'tmb-id',
      teamId: 'team-id',
      outLink: { _id: id, type: 'wechat', shareId: 'wechat-share-id', name: 'link' },
      app: { name: 'app', type: 'workflow' }
    });

    await request({ id });

    expect(mocks.deleteById).toHaveBeenCalledBefore(vi.mocked(removeWechatPollJob));
    expect(removeWechatPollJob).toHaveBeenCalledWith('wechat-share-id');
  });
});
