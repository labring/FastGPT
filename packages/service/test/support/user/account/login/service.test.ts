import { describe, expect, it } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { UserAccountRepoToken } from '@fastgpt/dal/db/repos/userAccount/repo';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { assertPasswordLoginUser } from '@fastgpt/service/support/user/account/login/service';

describe('assertPasswordLoginUser', () => {
  it('rejects users bound to SaaS wecom-saas regardless of username prefix', async () => {
    const created = await injectRepo(UserRepoToken).create({
      data: {
        username: 'plain-wecom-user',
        status: UserStatusEnum.active
      }
    });
    const user = (await injectRepo(UserRepoToken).findLoginById({ id: created._id }))!;

    await injectRepo(UserAccountRepoToken).bind({
      data: {
        userId: String(user._id),
        type: 'wecom-saas',
        externalId: 'open-uid-1',
        rawUsername: 'wecom-open-uid-1'
      }
    });

    await expect(assertPasswordLoginUser({ user })).rejects.toThrow(
      'Wecom user can not login with password'
    );
  });

  it('allows self-hosted wecom SSO users regardless of username prefix', async () => {
    const created = await injectRepo(UserRepoToken).create({
      data: {
        username: 'wecom-sso-employee',
        status: UserStatusEnum.active
      }
    });
    const user = (await injectRepo(UserRepoToken).findLoginById({ id: created._id }))!;

    await injectRepo(UserAccountRepoToken).bind({
      data: {
        userId: String(user._id),
        type: 'wecom',
        externalId: 'wecom-sso-employee',
        rawUsername: 'wecom-sso-employee'
      }
    });

    await expect(assertPasswordLoginUser({ user })).resolves.toBeUndefined();
  });

  it('does not infer SaaS wecom from username prefix when user has no external bindings', async () => {
    const created = await injectRepo(UserRepoToken).create({
      data: {
        username: 'wecom-unbound-local',
        status: UserStatusEnum.active
      }
    });
    const user = (await injectRepo(UserRepoToken).findLoginById({ id: created._id }))!;

    await expect(assertPasswordLoginUser({ user })).resolves.toBeUndefined();
  });
});
