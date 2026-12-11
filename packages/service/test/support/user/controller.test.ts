import { afterAll, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { UserSchema, UserStatusWriteSchema } from '@fastgpt/global/support/user/type';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import {
  getUserDetail,
  getUsernameMap,
  type UserDetailType
} from '@fastgpt/service/support/user/controller';
import { createDefaultTeam } from '@fastgpt/service/support/user/team/controller';

// 本测试需要真实的 mongoSessionRun 来跑事务，其余测试文件对它的全局 mock 在这里要被撤销。
vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));

describe('getUserDetail status', () => {
  const setupUser = async ({ username, status }: { username: string; status?: UserStatusEnum }) => {
    const user = await injectRepo(UserRepoToken).create({
      data: {
        username,
        password: 'password',
        ...(status === undefined ? {} : { status })
      }
    });
    await mongoSessionRun((session) => createDefaultTeam({ userId: user._id, session }));
    return user;
  };

  it('returns inactive status when the account needs activation', async () => {
    const user = await setupUser({ username: 'detail-inactive', status: UserStatusEnum.inactive });

    const detail = await getUserDetail({ userId: user._id });

    expect(detail.status).toBe(UserStatusEnum.inactive);
  });

  it('treats accounts without a persisted status as active', async () => {
    const userWithoutStatus = await setupUser({ username: 'detail-status-absent' });
    await connectionMongo.connection
      .collection('users')
      .updateOne({ _id: new Types.ObjectId(userWithoutStatus._id) }, { $unset: { status: 1 } });

    expect((await getUserDetail({ userId: userWithoutStatus._id })).status).toBe(
      UserStatusEnum.active
    );
  });

  it('does not fold explicit null or invalid persisted status to active, preserving unknown on read while rejecting on write', async () => {
    for (const badStatus of [null, 'legacy_invalid_status']) {
      const userWithBadStatus = await setupUser({
        username: `detail-status-${badStatus === null ? 'null' : 'invalid'}`
      });
      await connectionMongo.connection
        .collection('users')
        .updateOne(
          { _id: new Types.ObjectId(userWithBadStatus._id) },
          { $set: { status: badStatus } }
        );

      const detail: UserDetailType = await getUserDetail({ userId: userWithBadStatus._id });
      expect(detail.status).toBe(UNKNOWN_ENUM_VALUE);
      expect(UserSchema.parse(detail).status).toBe(UNKNOWN_ENUM_VALUE);
      expect(UserStatusWriteSchema.safeParse(detail.status).success).toBe(false);
    }
  });
});

describe('getUsernameMap', () => {
  const createdUserIds: Types.ObjectId[] = [];

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await connectionMongo.connection
        .collection('users')
        .deleteMany({ _id: { $in: createdUserIds } });
    }
  });

  it('returns an empty map for empty or invalid ids', async () => {
    expect(await getUsernameMap([])).toEqual(new Map());
    expect(await getUsernameMap(['invalid-id', '123456789012'])).toEqual(new Map());
  });

  it('resolves usernames by normalized ids and ignores missing or invalid entries', async () => {
    const userRepo = injectRepo(UserRepoToken);
    const suffix = Date.now();
    const userA = await userRepo.create({ data: { username: `map-user-a-${suffix}` } });
    const userB = await userRepo.create({ data: { username: `map-user-b-${suffix}` } });
    createdUserIds.push(new Types.ObjectId(userA._id), new Types.ObjectId(userB._id));

    const idA = String(userA._id);
    const idB = String(userB._id);
    const missingId = new Types.ObjectId().toHexString();

    const result = await getUsernameMap([
      idA.toUpperCase(),
      idA,
      idB,
      missingId,
      'not-an-object-id'
    ]);

    expect(result).toEqual(
      new Map([
        [idA, userA.username],
        [idB, userB.username]
      ])
    );
  });
});
