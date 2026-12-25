import { describe, expect, it } from 'vitest';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { AccountCancellationStatus } from '@fastgpt/global/support/user/account/cancellation/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AccountCancellationRepoToken } from '@fastgpt/dal/db/repos/accountCancellation/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { assertCancellation } from '@fastgpt/service/support/user/account/cancellation/guard';

describe('assertCancellation', () => {
  it.each([AccountCancellationStatus.pending, AccountCancellationStatus.finalizing])(
    'blocks a team whose owner cancellation is %s',
    async (status) => {
      const ownerId = createEntityId();
      const team = await injectRepo(TeamRepoToken).create({
        data: { name: 'Cancelling team', ownerId }
      });
      await injectRepo(AccountCancellationRepoToken).create({
        data: { userId: ownerId, status, requestedAt: new Date() }
      });

      await expect(assertCancellation({ teamId: team._id })).rejects.toThrow(
        TeamErrEnum.accountCancellationPending
      );
    }
  );

  it.each([AccountCancellationStatus.pending, AccountCancellationStatus.finalizing])(
    'blocks a member whose user cancellation is %s',
    async (status) => {
      const userId = createEntityId();
      const team = await injectRepo(TeamRepoToken).create({
        data: {
          name: 'Member cancellation team',
          ownerId: createEntityId()
        }
      });
      await injectRepo(AccountCancellationRepoToken).create({
        data: { userId, status, requestedAt: new Date() }
      });

      await expect(assertCancellation({ teamId: team._id, userId })).rejects.toThrow(
        UserErrEnum.accountCancellationPending
      );
    }
  );

  it('allows a user without cancellation', async () => {
    const team = await injectRepo(TeamRepoToken).create({
      data: { name: 'Usable team', ownerId: createEntityId() }
    });

    const userId = createEntityId();
    await expect(assertCancellation({ teamId: team._id, userId })).resolves.toBeUndefined();
  });
});
