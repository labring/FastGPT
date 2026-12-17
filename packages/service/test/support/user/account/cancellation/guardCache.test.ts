import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountCancellationRepository } from '@fastgpt/dal/db/repos/accountCancellation/repo.type';
import type { TeamRepository } from '@fastgpt/dal/db/repos/team/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { AccountCancellationRepoToken } from '@fastgpt/dal/db/repos/accountCancellation/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { AccountCancellationStatus } from '@fastgpt/global/support/user/account/cancellation/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const { accountCancellationRepoOverrides, teamRepoOverrides } = vi.hoisted(
  (): {
    accountCancellationRepoOverrides: Partial<
      Pick<AccountCancellationRepository, 'findActiveByUserId'>
    >;
    teamRepoOverrides: Partial<Pick<TeamRepository, 'findOwnerById'>>;
  } => ({ accountCancellationRepoOverrides: {}, teamRepoOverrides: {} })
);

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const withCancellation = createDalRepoContainerMock({
    actual,
    tokenName: 'AccountCancellationRepository',
    overrides: accountCancellationRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withCancellation,
    tokenName: 'TeamRepository',
    overrides: teamRepoOverrides
  });
});

vi.resetModules();

const [actualDalContainer, { AccountCancellationCache }, { assertCancellation }] =
  await Promise.all([
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container'),
    import('@fastgpt/dal/redis/caches'),
    import('@fastgpt/service/support/user/account/cancellation/guard')
  ]);

const realAccountCancellationRepo = actualDalContainer.injectRepo(AccountCancellationRepoToken);
const realTeamRepo = actualDalContainer.injectRepo(TeamRepoToken);

describe('assertCancellation Redis cache path', () => {
  let cacheGet: ReturnType<typeof vi.spyOn>;
  let cacheSet: ReturnType<typeof vi.spyOn>;
  let cacheSetIfAbsent: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    await Promise.all([
      connectionMongo.connection.collection('account_cancellation').deleteMany({}),
      connectionMongo.connection.collection('teams').deleteMany({})
    ]);

    resetDalRepoOverrides(accountCancellationRepoOverrides);
    resetDalRepoOverrides(teamRepoOverrides);
    vi.restoreAllMocks();
    cacheGet = vi.spyOn(AccountCancellationCache.prototype, 'get').mockResolvedValue(undefined);
    cacheSet = vi.spyOn(AccountCancellationCache.prototype, 'set').mockResolvedValue(undefined);
    cacheSetIfAbsent = vi
      .spyOn(AccountCancellationCache.prototype, 'setIfAbsent')
      .mockResolvedValue(true);
  });

  it('falls back to Mongo on an active team cache hit and rejects', async () => {
    const ownerId = new Types.ObjectId();
    const team = await realTeamRepo.create({
      data: {
        name: 'Active team cache team',
        ownerId: String(ownerId)
      }
    });
    await realAccountCancellationRepo.create({
      data: {
        userId: String(ownerId),
        status: AccountCancellationStatus.pending,
        requestedAt: new Date()
      }
    });
    cacheGet.mockImplementation(async (scope: 'team' | 'user') => scope === 'team');
    const teamFindOwner = vi.fn((params: { id: string }) => realTeamRepo.findOwnerById(params));
    teamRepoOverrides.findOwnerById = teamFindOwner;

    await expect(assertCancellation({ teamId: String(team._id) })).rejects.toThrow(
      TeamErrEnum.accountCancellationPending
    );

    expect(teamFindOwner).toHaveBeenCalledWith({ id: String(team._id) });
    expect(cacheSet).not.toHaveBeenCalled();
  });

  it('falls back on miss and caches the verified inactive state', async () => {
    const userId = new Types.ObjectId();
    const team = await realTeamRepo.create({
      data: {
        name: 'Cache fallback team',
        ownerId: new Types.ObjectId().toHexString()
      }
    });
    await expect(
      assertCancellation({ teamId: String(team._id), userId: String(userId) })
    ).resolves.toBeUndefined();

    expect(cacheGet).toHaveBeenCalledWith('team', String(team._id));
    expect(cacheGet).toHaveBeenCalledWith('user', String(userId));
    expect(cacheSetIfAbsent).toHaveBeenNthCalledWith(1, 'team', String(team._id), false);
    expect(cacheSetIfAbsent).toHaveBeenNthCalledWith(2, 'user', String(userId), false);
  });

  it('uses the inactive user cache without querying cancellation records', async () => {
    const userId = new Types.ObjectId();
    const team = await realTeamRepo.create({
      data: {
        name: 'Inactive user cache team',
        ownerId: new Types.ObjectId().toHexString()
      }
    });
    cacheGet.mockResolvedValue(false);
    const findActiveSpy = vi.fn<AccountCancellationRepository['findActiveByUserId']>((params) =>
      realAccountCancellationRepo.findActiveByUserId(params)
    );
    accountCancellationRepoOverrides.findActiveByUserId = findActiveSpy;

    await expect(
      assertCancellation({ teamId: String(team._id), userId: String(userId) })
    ).resolves.toBeUndefined();

    expect(cacheGet).toHaveBeenCalledWith('user', String(userId));
    expect(findActiveSpy).not.toHaveBeenCalled();
  });

  it('falls back to Mongo on an active user cache hit and rejects', async () => {
    const userId = new Types.ObjectId();
    const team = await realTeamRepo.create({
      data: {
        name: 'Active user cache team',
        ownerId: new Types.ObjectId().toHexString()
      }
    });
    await realAccountCancellationRepo.create({
      data: {
        userId: String(userId),
        status: AccountCancellationStatus.pending,
        requestedAt: new Date()
      }
    });
    cacheGet.mockImplementation(async (scope: 'team' | 'user') => scope === 'user');
    const findActiveSpy = vi.fn<AccountCancellationRepository['findActiveByUserId']>((params) =>
      realAccountCancellationRepo.findActiveByUserId(params)
    );
    accountCancellationRepoOverrides.findActiveByUserId = findActiveSpy;

    await expect(
      assertCancellation({ teamId: String(team._id), userId: String(userId) })
    ).rejects.toThrow(UserErrEnum.accountCancellationPending);

    expect(cacheGet).toHaveBeenCalledWith('user', String(userId));
    expect(findActiveSpy).toHaveBeenCalledWith({
      userId: String(userId)
    });
    expect(cacheSet).not.toHaveBeenCalled();
  });

  it('caches an active member result before rejecting', async () => {
    const userId = new Types.ObjectId();
    const team = await realTeamRepo.create({
      data: {
        name: 'Active member cancellation team',
        ownerId: new Types.ObjectId().toHexString()
      }
    });
    await realAccountCancellationRepo.create({
      data: {
        userId: String(userId),
        status: AccountCancellationStatus.pending,
        requestedAt: new Date()
      }
    });

    await expect(
      assertCancellation({ teamId: String(team._id), userId: String(userId) })
    ).rejects.toThrow(UserErrEnum.accountCancellationPending);

    expect(cacheSetIfAbsent).toHaveBeenNthCalledWith(1, 'team', String(team._id), false);
    expect(cacheSetIfAbsent).toHaveBeenNthCalledWith(2, 'user', String(userId), true);
  });

  it('does not overwrite an active cache marker when Mongo no longer has a record', async () => {
    const userId = new Types.ObjectId();
    const team = await realTeamRepo.create({
      data: {
        name: 'Stale active cache team',
        ownerId: new Types.ObjectId().toHexString()
      }
    });
    cacheGet.mockImplementation(async (scope: 'team' | 'user') => scope === 'user');

    await expect(
      assertCancellation({ teamId: String(team._id), userId: String(userId) })
    ).resolves.toBeUndefined();

    expect(cacheSetIfAbsent).not.toHaveBeenCalled();
    expect(cacheSet).not.toHaveBeenCalled();
  });

  it('bypasses Redis inactive cache short-circuit and forwards tx when reading inside a transaction', async () => {
    const ownerId = new Types.ObjectId();
    const userId = new Types.ObjectId();
    const team = await realTeamRepo.create({
      data: {
        name: 'Tx pending owner cancellation team',
        ownerId: String(ownerId)
      }
    });
    await realAccountCancellationRepo.create({
      data: {
        userId: String(ownerId),
        status: AccountCancellationStatus.pending,
        requestedAt: new Date()
      }
    });

    cacheGet.mockResolvedValue(false);
    const findOwnerSpy = vi.fn<TeamRepository['findOwnerById']>((params) =>
      realTeamRepo.findOwnerById(params)
    );
    const findActiveSpy = vi.fn<AccountCancellationRepository['findActiveByUserId']>((params) =>
      realAccountCancellationRepo.findActiveByUserId(params)
    );
    teamRepoOverrides.findOwnerById = findOwnerSpy;
    accountCancellationRepoOverrides.findActiveByUserId = findActiveSpy;

    await runInTransaction(
      async (tx) => {
        await expect(
          assertCancellation({ teamId: String(team._id), userId: String(userId), tx })
        ).rejects.toThrow(TeamErrEnum.accountCancellationPending);

        expect(findOwnerSpy).toHaveBeenCalledWith({
          id: String(team._id),
          tx
        });
        expect(findActiveSpy).toHaveBeenCalledWith({
          userId: String(ownerId),
          tx
        });
      },
      { repos: [TeamRepoToken, AccountCancellationRepoToken] }
    );

    expect(cacheGet).not.toHaveBeenCalled();
    expect(cacheSetIfAbsent).not.toHaveBeenCalled();
    expect(cacheSet).not.toHaveBeenCalled();
  });

  it('skips cache lookup and cacheSetIfAbsent when tx is provided and no cancellation exists', async () => {
    const ownerId = new Types.ObjectId();
    const userId = new Types.ObjectId();
    const team = await realTeamRepo.create({
      data: {
        name: 'Tx clean team',
        ownerId: String(ownerId)
      }
    });

    cacheGet.mockResolvedValue(false);
    const findOwnerSpy = vi.fn<TeamRepository['findOwnerById']>((params) =>
      realTeamRepo.findOwnerById(params)
    );
    const findActiveSpy = vi.fn<AccountCancellationRepository['findActiveByUserId']>((params) =>
      realAccountCancellationRepo.findActiveByUserId(params)
    );
    teamRepoOverrides.findOwnerById = findOwnerSpy;
    accountCancellationRepoOverrides.findActiveByUserId = findActiveSpy;

    await runInTransaction(
      async (tx) => {
        await expect(
          assertCancellation({ teamId: String(team._id), userId: String(userId), tx })
        ).resolves.toBeUndefined();

        expect(findOwnerSpy).toHaveBeenCalledWith({
          id: String(team._id),
          tx
        });
        expect(findActiveSpy).toHaveBeenNthCalledWith(1, {
          userId: String(ownerId),
          tx
        });
        expect(findActiveSpy).toHaveBeenNthCalledWith(2, {
          userId: String(userId),
          tx
        });
      },
      { repos: [TeamRepoToken, AccountCancellationRepoToken] }
    );

    expect(cacheGet).not.toHaveBeenCalled();
    expect(cacheSetIfAbsent).not.toHaveBeenCalled();
    expect(cacheSet).not.toHaveBeenCalled();
  });
});
