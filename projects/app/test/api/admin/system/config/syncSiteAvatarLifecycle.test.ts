import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runInTransaction } from '@fastgpt/dal/db/transaction';

const mocks = vi.hoisted(() => ({
  refreshAvatar: vi.fn(),
  scheduleAvatarDeletion: vi.fn()
}));

vi.mock('@fastgpt/service/common/s3/sources/avatar', () => ({
  getS3AvatarSource: () => ({
    refreshAvatar: mocks.refreshAvatar,
    scheduleAvatarDeletion: mocks.scheduleAvatarDeletion
  })
}));

import { syncSiteAvatarLifecycle } from '@/service/common/system/syncSiteAvatarLifecycle';

const oldAvatar = '/api/system/img/avatar/team/old.png';
const newAvatar = '/api/system/img/avatar/team/new.png';

describe('syncSiteAvatarLifecycle', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('retains the new image before scheduling the replaced image for delayed deletion', async () => {
    await syncSiteAvatarLifecycle({
      previous: { favicon: oldAvatar },
      next: { favicon: newAvatar }
    });

    expect(mocks.refreshAvatar).toHaveBeenCalledWith(newAvatar, undefined, undefined);
    expect(mocks.scheduleAvatarDeletion).toHaveBeenCalledWith({
      avatar: oldAvatar,
      tx: undefined
    });
  });

  it('forwards DbSession tx to scheduleAvatarDeletion and bridged session to refreshAvatar', async () => {
    await runInTransaction(
      async (tx) => {
        await syncSiteAvatarLifecycle({
          previous: { favicon: oldAvatar },
          next: { favicon: newAvatar },
          tx
        });

        expect(mocks.refreshAvatar).toHaveBeenCalledWith(newAvatar, undefined, expect.anything());
        expect(mocks.scheduleAvatarDeletion).toHaveBeenCalledWith({
          avatar: oldAvatar,
          tx
        });
      },
      { dialect: 'mongo' }
    );
  });

  it('does not schedule deletion for an old favicon still referenced by a navbar item in the same snapshot', async () => {
    await syncSiteAvatarLifecycle({
      previous: { favicon: oldAvatar, navbarItems: [{ avatar: oldAvatar }] },
      next: { favicon: newAvatar, navbarItems: [{ avatar: oldAvatar }] }
    });

    expect(mocks.refreshAvatar).toHaveBeenCalledWith(newAvatar, undefined, undefined);
    expect(mocks.scheduleAvatarDeletion).not.toHaveBeenCalled();
  });

  it('schedules each unreferenced image once when the fields are cleared', async () => {
    await syncSiteAvatarLifecycle({
      previous: {
        favicon: oldAvatar,
        navbarItems: [{ avatar: oldAvatar }, { avatar: newAvatar }]
      },
      next: { favicon: '', navbarItems: [] }
    });

    expect(mocks.scheduleAvatarDeletion.mock.calls).toEqual([
      [{ avatar: oldAvatar, tx: undefined }],
      [{ avatar: newAvatar, tx: undefined }]
    ]);
  });

  it('does nothing when images remain referenced or move between fields', async () => {
    await syncSiteAvatarLifecycle({
      previous: { favicon: oldAvatar, navbarItems: [{ avatar: newAvatar }] },
      next: { favicon: newAvatar, navbarItems: [{ avatar: oldAvatar }] }
    });

    expect(mocks.refreshAvatar).not.toHaveBeenCalled();
    expect(mocks.scheduleAvatarDeletion).not.toHaveBeenCalled();
  });

  it('schedules candidate deletion independently for overlapping cross-domain removals of a shared image', async () => {
    // 模拟 site 与 auth 分别在各自事务中移除同一共享头像：双方都会登记候选 TTL，
    // 由清理任务与删除队列在物理删除前以最新全量配置为准做最终引用保护，避免双向跳过泄漏孤儿。
    await Promise.all([
      syncSiteAvatarLifecycle({
        previous: { favicon: oldAvatar },
        next: { favicon: '' }
      }),
      syncSiteAvatarLifecycle({
        previous: { sso: { icon: oldAvatar } },
        next: { sso: { icon: '' } }
      })
    ]);

    expect(mocks.scheduleAvatarDeletion).toHaveBeenCalledTimes(2);
    expect(mocks.scheduleAvatarDeletion).toHaveBeenNthCalledWith(1, {
      avatar: oldAvatar,
      tx: undefined
    });
    expect(mocks.scheduleAvatarDeletion).toHaveBeenNthCalledWith(2, {
      avatar: oldAvatar,
      tx: undefined
    });
  });

  it('ignores external URLs, built-in icons and other image sources', async () => {
    await syncSiteAvatarLifecycle({
      previous: {
        favicon: 'https://example.com/old.png',
        navbarItems: [{ avatar: '/icon/logo.svg' }]
      },
      next: { navbarItems: [{ avatar: '/api/system/img/chat/file.png' }, {}] }
    });

    expect(mocks.refreshAvatar).not.toHaveBeenCalled();
    expect(mocks.scheduleAvatarDeletion).not.toHaveBeenCalled();
  });

  it('leaves old images untouched if retaining the new image fails', async () => {
    mocks.refreshAvatar.mockRejectedValueOnce(new Error('S3 unavailable'));

    await expect(
      syncSiteAvatarLifecycle({
        previous: { favicon: oldAvatar },
        next: { favicon: newAvatar }
      })
    ).rejects.toThrow('S3 unavailable');

    expect(mocks.refreshAvatar).toHaveBeenCalledWith(newAvatar, undefined, undefined);
    expect(mocks.scheduleAvatarDeletion).not.toHaveBeenCalled();
  });

  it('tracks auth.sso.icon alongside site avatars for retention and delayed deletion', async () => {
    await syncSiteAvatarLifecycle({
      previous: { sso: { icon: oldAvatar } },
      next: { sso: { icon: newAvatar } }
    });

    expect(mocks.refreshAvatar).toHaveBeenCalledWith(newAvatar, undefined, undefined);
    expect(mocks.scheduleAvatarDeletion).toHaveBeenCalledWith({
      avatar: oldAvatar,
      tx: undefined
    });
  });
});
