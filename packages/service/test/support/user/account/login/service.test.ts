import { afterEach, describe, expect, it } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { UserAccountRepoToken } from '@fastgpt/dal/db/repos/userAccount/repo';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { assertPasswordLoginUser } from '@fastgpt/service/support/user/account/login/service';

describe('assertPasswordLoginUser', () => {
  const createdUserIds: string[] = [];

  afterEach(async () => {
    const userAccountRepo = injectRepo(UserAccountRepoToken);
    for (const userId of createdUserIds.splice(0)) {
      await userAccountRepo.deleteByUserId({ userId });
      await connectionMongo.connection
        .collection('users')
        .deleteOne({ _id: new Types.ObjectId(userId) });
    }
  });

  it('rejects users bound to SaaS wecom regardless of username prefix', async () => {
    const created = await injectRepo(UserRepoToken).create({
      data: {
        username: 'plain-wecom-user',
        status: UserStatusEnum.active
      }
    });
    createdUserIds.push(String(created._id));
    const user = (await injectRepo(UserRepoToken).findLoginById({ id: created._id }))!;

    await injectRepo(UserAccountRepoToken).bind({
      data: {
        userId: String(user._id),
        type: 'wecom',
        externalId: 'open-uid-1',
        rawUsername: 'wecom-open-uid-1'
      }
    });

    await expect(assertPasswordLoginUser({ user })).rejects.toThrow(
      'Wecom user can not login with password'
    );
  });

  it('allows self-hosted SSO users whose legacy username starts with wecom-', async () => {
    const created = await injectRepo(UserRepoToken).create({
      data: {
        username: 'wecom-sso-employee',
        status: UserStatusEnum.active
      }
    });
    createdUserIds.push(String(created._id));
    const user = (await injectRepo(UserRepoToken).findLoginById({ id: created._id }))!;

    await injectRepo(UserAccountRepoToken).bind({
      data: {
        userId: String(user._id),
        type: 'sso',
        externalId: 'wecom-sso-employee',
        rawUsername: 'wecom-sso-employee'
      }
    });

    await expect(assertPasswordLoginUser({ user })).resolves.toBeUndefined();
  });

  it('falls back to legacy wecom- prefix check for unmigrated users without bindings', async () => {
    const created = await injectRepo(UserRepoToken).create({
      data: {
        username: 'wecom-legacy-unmigrated',
        status: UserStatusEnum.active
      }
    });
    createdUserIds.push(String(created._id));
    const user = (await injectRepo(UserRepoToken).findLoginById({ id: created._id }))!;

    await expect(assertPasswordLoginUser({ user })).rejects.toThrow(
      'Wecom user can not login with password'
    );
  });
});
