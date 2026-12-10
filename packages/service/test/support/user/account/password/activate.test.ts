import { beforeEach, describe, expect, it } from 'vitest';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { injectRepo } from '@fastgpt/dal/db/container';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { activateAccount } from '@fastgpt/service/support/user/account/password/service';

const OLD_PASSWORD = 'old-password';
const NEW_PASSWORD = 'brand-new-password';

describe('activateAccount', () => {
  const userRepo = injectRepo(UserRepoToken);
  let unactivatedUser: any;
  let activatedUser: any;

  beforeEach(async () => {
    unactivatedUser = await userRepo.create({
      data: {
        username: 'activate-pending',
        password: hashStr(OLD_PASSWORD),
        status: UserStatusEnum.inactive
      }
    });
    activatedUser = await userRepo.create({
      data: {
        username: 'activate-normal',
        password: hashStr(OLD_PASSWORD),
        status: UserStatusEnum.active
      }
    });
  });

  it('updates the password and activates an unactivated account', async () => {
    await activateAccount({
      userId: String(unactivatedUser._id),
      newPassword: hashStr(NEW_PASSWORD)
    });

    await expect(
      userRepo.existsByIdAndPassword({
        id: unactivatedUser._id,
        password: hashStr(NEW_PASSWORD)
      })
    ).resolves.toBe(true);
    await expect(
      userRepo.existsByIdAndStatus({
        id: unactivatedUser._id,
        status: UserStatusEnum.active
      })
    ).resolves.toBe(true);
  });

  it('records passwordUpdateTime', async () => {
    await activateAccount({
      userId: String(unactivatedUser._id),
      newPassword: hashStr(NEW_PASSWORD)
    });

    const updated = await userRepo.findPasswordCheckById({ id: unactivatedUser._id });
    expect(updated?.passwordUpdateTime).toBeInstanceOf(Date);
  });

  it('rejects when the account is already activated', async () => {
    // 这条无旧密码路径只适用于待激活账号，激活后必须拒绝重放。
    await expect(
      activateAccount({
        userId: String(activatedUser._id),
        newPassword: hashStr(NEW_PASSWORD)
      })
    ).rejects.toThrow(UserErrEnum.passwordChangeAuthorizationInvalid);

    await expect(
      userRepo.existsByIdAndPassword({
        id: activatedUser._id,
        password: hashStr(OLD_PASSWORD)
      })
    ).resolves.toBe(true);
  });

  it('does not activate a forbidden account', async () => {
    const forbiddenUser = await userRepo.create({
      data: {
        username: 'activate-forbidden',
        password: hashStr(OLD_PASSWORD),
        status: UserStatusEnum.forbidden
      }
    });

    await expect(
      activateAccount({
        userId: String(forbiddenUser._id),
        newPassword: hashStr(NEW_PASSWORD)
      })
    ).rejects.toThrow(UserErrEnum.passwordChangeAuthorizationInvalid);

    await expect(
      userRepo.existsByIdAndPassword({
        id: forbiddenUser._id,
        password: hashStr(OLD_PASSWORD)
      })
    ).resolves.toBe(true);
    await expect(
      userRepo.existsByIdAndStatus({
        id: forbiddenUser._id,
        status: UserStatusEnum.forbidden
      })
    ).resolves.toBe(true);
  });

  it('allows reusing the current password and activates the account', async () => {
    await activateAccount({
      userId: String(unactivatedUser._id),
      newPassword: hashStr(OLD_PASSWORD)
    });

    const updatedIdentity = await userRepo.findIdentityStatusById({ id: unactivatedUser._id });
    const updatedPasswordCheck = await userRepo.findPasswordCheckById({ id: unactivatedUser._id });
    expect(updatedIdentity?.status).toBe(UserStatusEnum.active);
    expect(updatedPasswordCheck?.passwordUpdateTime).toBeInstanceOf(Date);
    await expect(
      userRepo.existsByIdAndPassword({
        id: unactivatedUser._id,
        password: hashStr(OLD_PASSWORD)
      })
    ).resolves.toBe(true);
    await expect(
      userRepo.existsByIdAndStatus({
        id: unactivatedUser._id,
        status: UserStatusEnum.active
      })
    ).resolves.toBe(true);
  });

  it('rejects a non-existent user', async () => {
    await expect(
      activateAccount({
        userId: '68a1b2c3d4e5f60718293a4b',
        newPassword: hashStr(NEW_PASSWORD)
      })
    ).rejects.toThrow(UserErrEnum.passwordChangeAuthorizationInvalid);
  });

  it('cannot be replayed after the account becomes active', async () => {
    await activateAccount({
      userId: String(unactivatedUser._id),
      newPassword: hashStr(NEW_PASSWORD)
    });

    // 首次成功会把状态从 inactive 更新为 active，二次调用必须落到 fail-closed 分支。
    await expect(
      activateAccount({
        userId: String(unactivatedUser._id),
        newPassword: hashStr('another-new-password')
      })
    ).rejects.toThrow(UserErrEnum.passwordChangeAuthorizationInvalid);

    await expect(
      userRepo.existsByIdAndPassword({
        id: unactivatedUser._id,
        password: hashStr(NEW_PASSWORD)
      })
    ).resolves.toBe(true);
  });
});
