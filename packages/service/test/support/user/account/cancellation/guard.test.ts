import { beforeEach, describe, expect, it } from 'vitest';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { AccountCancellationStatus } from '@fastgpt/global/support/user/account/cancellation/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AccountCancellationRepoToken } from '@fastgpt/dal/db/repos/accountCancellation/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { assertCancellation } from '@fastgpt/service/support/user/account/cancellation/guard';

describe('assertCancellation', () => {
  beforeEach(async () => {
    await Promise.all([
      connectionMongo.connection.collection('account_cancellation').deleteMany({}),
      connectionMongo.connection.collection('teams').deleteMany({})
    ]);
  });

  it.each([AccountCancellationStatus.pending, AccountCancellationStatus.finalizing])(
    'blocks a team whose owner cancellation is %s',
    async (status) => {
      const ownerId = new Types.ObjectId();
      const team = await injectRepo(TeamRepoToken).create({
        data: { name: 'Cancelling team', ownerId: String(ownerId) }
      });
      await injectRepo(AccountCancellationRepoToken).create({
        data: { userId: String(ownerId), status, requestedAt: new Date() }
      });

      await expect(assertCancellation({ teamId: String(team._id) })).rejects.toThrow(
        TeamErrEnum.accountCancellationPending
      );
    }
  );

  it.each([AccountCancellationStatus.pending, AccountCancellationStatus.finalizing])(
    'blocks a member whose user cancellation is %s',
    async (status) => {
      const userId = new Types.ObjectId();
      const team = await injectRepo(TeamRepoToken).create({
        data: {
          name: 'Member cancellation team',
          ownerId: new Types.ObjectId().toHexString()
        }
      });
      await injectRepo(AccountCancellationRepoToken).create({
        data: { userId: String(userId), status, requestedAt: new Date() }
      });

      await expect(
        assertCancellation({ teamId: String(team._id), userId: String(userId) })
      ).rejects.toThrow(UserErrEnum.accountCancellationPending);
    }
  );

  it('allows a user without cancellation', async () => {
    const team = await injectRepo(TeamRepoToken).create({
      data: { name: 'Usable team', ownerId: new Types.ObjectId().toHexString() }
    });

    const userId = new Types.ObjectId();
    await expect(
      assertCancellation({ teamId: String(team._id), userId: String(userId) })
    ).resolves.toBeUndefined();
  });
});
