import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { injectRepo, resolveRepoInstance } from '@fastgpt/dal/db/container';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { UserSchema, UserStatusWriteSchema } from '@fastgpt/global/support/user/type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import {
  getUserDetail,
  getUsernameMap,
  type UserDetailType
} from '@fastgpt/service/support/user/controller';
import { createDefaultTeam } from '@fastgpt/service/support/user/team/controller';

describe('getUserDetail status', () => {
  const setupUser = async ({ username, status }: { username: string; status?: UserStatusEnum }) => {
    const user = await injectRepo(UserRepoToken).create({
      data: {
        username,
        password: 'password',
        ...(status === undefined ? {} : { status })
      }
    });
    await runInTransaction((tx) => createDefaultTeam({ userId: user._id, tx }));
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

describe('getUserDetail error handling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rethrows database errors instead of converting them to unAuthorization or triggering fallback', async () => {
    const user = await injectRepo(UserRepoToken).create({
      data: { username: `detail-db-err-${Date.now()}`, password: 'password' }
    });
    const tmb = await runInTransaction((tx) => createDefaultTeam({ userId: user._id, tx }));
    const dbError = new Error('MongoServerSelectionError: Server selection timed out');
    const createTeamIfUnavailable = vi.fn();

    const findSessionSpy = vi
      .spyOn(resolveRepoInstance(TeamMemberRepoToken), 'findActiveOrPendingLeaveSessionById')
      .mockRejectedValue(dbError);

    await expect(getUserDetail({ tmbId: tmb._id })).rejects.toBe(dbError);
    await expect(
      getUserDetail({
        tmbId: tmb._id,
        userId: user._id,
        createTeamIfUnavailable
      })
    ).rejects.toBe(dbError);
    expect(findSessionSpy).toHaveBeenCalledTimes(2);
    expect(createTeamIfUnavailable).not.toHaveBeenCalled();
  });

  it('reports a missing user separately from a missing membership', async () => {
    const user = await injectRepo(UserRepoToken).create({
      data: { username: `detail-missing-${Date.now()}`, password: 'password' }
    });
    const tmb = await runInTransaction((tx) => createDefaultTeam({ userId: user._id, tx }));
    vi.spyOn(resolveRepoInstance(UserRepoToken), 'findDetailById').mockResolvedValueOnce(null);
    await expect(getUserDetail({ tmbId: tmb._id })).rejects.toBe(UserErrEnum.notUser);
  });

  it('reports unAuthTeam unless the login flow can select another team', async () => {
    const user = await injectRepo(UserRepoToken).create({
      data: { username: `detail-unauth-fallback-${Date.now()}`, password: 'password' }
    });
    const leftTmb = await runInTransaction((tx) => createDefaultTeam({ userId: user._id, tx }));
    const fallbackTeam = await injectRepo(TeamRepoToken).create({
      data: { name: 'Fallback Team', ownerId: user._id }
    });
    const activeTmb = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: fallbackTeam._id,
        userId: user._id,
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active
      }
    });
    await injectRepo(TeamMemberRepoToken).updateStatusByIdAndUser({
      id: leftTmb._id,
      userId: user._id,
      status: TeamMemberStatusEnum.leave,
      updateTime: new Date()
    });

    await expect(getUserDetail({ tmbId: leftTmb._id })).rejects.toBe(TeamErrEnum.unAuthTeam);
    await expect(getUserDetail({ tmbId: 'invalid-tmb-id' })).rejects.toBe(TeamErrEnum.unAuthTeam);

    const detail = await getUserDetail({ tmbId: leftTmb._id, userId: user._id });
    expect(detail.team.tmbId).toBe(activeTmb._id);
    expect(detail.team.teamId).toBe(fallbackTeam._id);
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
