import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountCancellationRepository } from '@fastgpt/dal/db/repos/accountCancellation/repo.type';
import type { TeamMemberRepository } from '@fastgpt/dal/db/repos/teamMember/repo.type';
import { AccountCancellationRepoToken } from '@fastgpt/dal/db/repos/accountCancellation/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { AccountCancellationStatus } from '@fastgpt/global/support/user/account/cancellation/constants';
import {
  TeamMemberCollectionName,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const { accountCancellationRepoOverrides, teamMemberRepoOverrides } = vi.hoisted(
  (): {
    accountCancellationRepoOverrides: Partial<
      Pick<AccountCancellationRepository, 'findActiveByUserIds'>
    >;
    teamMemberRepoOverrides: Partial<Pick<TeamMemberRepository, 'listActiveTeamIdsByUser'>>;
  } => ({ accountCancellationRepoOverrides: {}, teamMemberRepoOverrides: {} })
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
    tokenName: 'TeamMemberRepository',
    overrides: teamMemberRepoOverrides
  });
});

vi.resetModules();

const [actualDalContainer, { getUserFallbackTeam }, { getActiveAccountCancellationsByTeams }] =
  await Promise.all([
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container'),
    import('@fastgpt/service/support/user/team/fallback'),
    import('@fastgpt/service/support/user/account/cancellation/read')
  ]);

const realAccountCancellationRepo = actualDalContainer.injectRepo(AccountCancellationRepoToken);
const realTeamRepo = actualDalContainer.injectRepo(TeamRepoToken);

describe('getUserFallbackTeam', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(async () => {
    resetDalRepoOverrides(accountCancellationRepoOverrides);
    resetDalRepoOverrides(teamMemberRepoOverrides);
    vi.restoreAllMocks();
    await Promise.all([
      connectionMongo.connection.collection('account_cancellation').deleteMany({}),
      connectionMongo.connection.collection(TeamMemberCollectionName).deleteMany({}),
      connectionMongo.connection.collection('teams').deleteMany({})
    ]);
  });

  it('returns the active owner team without scanning all memberships', async () => {
    const userId = new Types.ObjectId().toHexString();
    const [ownerTeam, joinedTeam] = await Promise.all([
      realTeamRepo.create({ data: { name: 'Owner team', ownerId: userId } }),
      realTeamRepo.create({
        data: { name: 'Joined team', ownerId: new Types.ObjectId().toHexString() }
      })
    ]);
    const [ownerMember] = await actualDalContainer.injectRepo(TeamMemberRepoToken).createMany({
      items: [
        {
          teamId: String(ownerTeam._id),
          userId: String(userId),
          name: 'Owner',
          nameSortKey: buildTeamMemberNameSortKey('Owner'),
          status: TeamMemberStatusEnum.active
        },
        {
          teamId: String(joinedTeam._id),
          userId: String(userId),
          name: 'Member',
          nameSortKey: buildTeamMemberNameSortKey('Member'),
          status: TeamMemberStatusEnum.active
        }
      ]
    });
    const listActiveSpy = vi.fn(
      actualDalContainer.injectRepo(TeamMemberRepoToken).listActiveTeamIdsByUser
    );
    teamMemberRepoOverrides.listActiveTeamIdsByUser = listActiveSpy;

    await expect(getUserFallbackTeam({ userId: String(userId) })).resolves.toEqual({
      teamId: String(ownerTeam._id),
      tmbId: ownerMember._id
    });

    expect(listActiveSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['deleted', { deleteTime: new Date() }],
    ['excluded', {}]
  ])(
    'falls back to another active team when the owner team is %s',
    async (reason, ownerTeamData) => {
      const userId = new Types.ObjectId().toHexString();
      const [ownerTeam, joinedTeam] = await Promise.all([
        realTeamRepo.create({ data: { name: 'Owner team', ownerId: userId, ...ownerTeamData } }),
        realTeamRepo.create({
          data: { name: 'Joined team', ownerId: new Types.ObjectId().toHexString() }
        })
      ]);
      const [, joinedMember] = await actualDalContainer.injectRepo(TeamMemberRepoToken).createMany({
        items: [
          {
            teamId: String(ownerTeam._id),
            userId: String(userId),
            name: 'Owner',
            nameSortKey: buildTeamMemberNameSortKey('Owner'),
            status: TeamMemberStatusEnum.active
          },
          {
            teamId: String(joinedTeam._id),
            userId: String(userId),
            name: 'Member',
            nameSortKey: buildTeamMemberNameSortKey('Member'),
            status: TeamMemberStatusEnum.active
          }
        ]
      });

      await expect(
        getUserFallbackTeam({
          userId: String(userId),
          excludedTeamId: reason === 'excluded' ? String(ownerTeam._id) : undefined
        })
      ).resolves.toEqual({
        teamId: String(joinedTeam._id),
        tmbId: joinedMember._id
      });
    }
  );

  it('falls back to another active team when the owner membership is inactive', async () => {
    const userId = new Types.ObjectId().toHexString();
    const [ownerTeam, joinedTeam] = await Promise.all([
      realTeamRepo.create({ data: { name: 'Owner team', ownerId: userId } }),
      realTeamRepo.create({
        data: { name: 'Joined team', ownerId: new Types.ObjectId().toHexString() }
      })
    ]);
    const [, joinedMember] = await actualDalContainer.injectRepo(TeamMemberRepoToken).createMany({
      items: [
        {
          teamId: String(ownerTeam._id),
          userId: String(userId),
          name: 'Owner',
          nameSortKey: buildTeamMemberNameSortKey('Owner'),
          status: TeamMemberStatusEnum.leave
        },
        {
          teamId: String(joinedTeam._id),
          userId: String(userId),
          name: 'Member',
          nameSortKey: buildTeamMemberNameSortKey('Member'),
          status: TeamMemberStatusEnum.active
        }
      ]
    });

    await expect(getUserFallbackTeam({ userId: String(userId) })).resolves.toEqual({
      teamId: String(joinedTeam._id),
      tmbId: joinedMember._id
    });
  });

  it('returns null when the user has no usable team', async () => {
    await expect(
      getUserFallbackTeam({ userId: new Types.ObjectId().toString() })
    ).resolves.toBeNull();
  });
});

describe('getActiveAccountCancellationsByTeams', () => {
  beforeEach(async () => {
    resetDalRepoOverrides(accountCancellationRepoOverrides);
    resetDalRepoOverrides(teamMemberRepoOverrides);
    vi.restoreAllMocks();
    await Promise.all([
      connectionMongo.connection.collection('account_cancellation').deleteMany({}),
      connectionMongo.connection.collection(TeamMemberCollectionName).deleteMany({}),
      connectionMongo.connection.collection('teams').deleteMany({})
    ]);
  });

  it('maps active owner cancellations back to every matching team', async () => {
    const firstOwnerId = new Types.ObjectId().toHexString();
    const secondOwnerId = new Types.ObjectId().toHexString();
    const [firstTeam, secondTeam] = await Promise.all([
      realTeamRepo.create({ data: { name: 'First owner team', ownerId: firstOwnerId } }),
      realTeamRepo.create({ data: { name: 'Second owner team', ownerId: secondOwnerId } })
    ]);
    const [firstRecord, secondRecord] = await Promise.all([
      realAccountCancellationRepo.create({
        data: {
          userId: String(firstOwnerId),
          status: AccountCancellationStatus.finalizing,
          requestedAt: new Date()
        }
      }),
      realAccountCancellationRepo.create({
        data: {
          userId: String(secondOwnerId),
          status: AccountCancellationStatus.pending,
          requestedAt: new Date()
        }
      })
    ]);
    const findActiveByUserIdsSpy = vi.fn<AccountCancellationRepository['findActiveByUserIds']>(
      (params) => realAccountCancellationRepo.findActiveByUserIds(params)
    );
    accountCancellationRepoOverrides.findActiveByUserIds = findActiveByUserIdsSpy;

    const result = await getActiveAccountCancellationsByTeams([firstTeam, secondTeam]);

    expect(findActiveByUserIdsSpy).toHaveBeenCalledTimes(1);
    expect(findActiveByUserIdsSpy).toHaveBeenCalledWith({
      userIds: [String(firstOwnerId), String(secondOwnerId)]
    });
    expect(result).toHaveLength(2);
    expect(result.map(({ teamId }) => teamId)).toEqual([
      String(firstTeam._id),
      String(secondTeam._id)
    ]);
    expect(result.map(({ record }) => record._id)).toEqual([firstRecord._id, secondRecord._id]);
  });

  it('returns without querying when teams are empty or have no owners', async () => {
    const findActiveByUserIdsSpy = vi.fn<AccountCancellationRepository['findActiveByUserIds']>(
      (params) => realAccountCancellationRepo.findActiveByUserIds(params)
    );
    accountCancellationRepoOverrides.findActiveByUserIds = findActiveByUserIdsSpy;

    await expect(getActiveAccountCancellationsByTeams([])).resolves.toEqual([]);
    await expect(
      getActiveAccountCancellationsByTeams([{ _id: 'team-1' }, { _id: 'team-2', ownerId: null }])
    ).resolves.toEqual([]);

    expect(findActiveByUserIdsSpy).not.toHaveBeenCalled();
  });

  it('queries each owner once when multiple teams share an owner', async () => {
    const ownerId = new Types.ObjectId();
    const teams = [
      { _id: 'team-1', ownerId },
      { _id: 'team-2', ownerId: String(ownerId) }
    ];
    const findActiveByUserIdsSpy = vi.fn<AccountCancellationRepository['findActiveByUserIds']>(
      async () => [
        {
          _id: String(new Types.ObjectId()),
          userId: String(ownerId),
          status: AccountCancellationStatus.pending,
          requestedAt: new Date(),
          notificationStatus: 0
        }
      ]
    );
    accountCancellationRepoOverrides.findActiveByUserIds = findActiveByUserIdsSpy;

    await expect(getActiveAccountCancellationsByTeams(teams)).resolves.toHaveLength(2);

    expect(findActiveByUserIdsSpy).toHaveBeenCalledTimes(1);
    expect(findActiveByUserIdsSpy).toHaveBeenCalledWith({ userIds: [String(ownerId)] });
  });

  it.each([AccountCancellationStatus.pending, AccountCancellationStatus.finalizing])(
    'returns matching %s cancellation',
    async (status) => {
      const ownerId = new Types.ObjectId();
      const findActiveByUserIdsSpy = vi.fn<AccountCancellationRepository['findActiveByUserIds']>(
        async () => [
          {
            _id: String(new Types.ObjectId()),
            userId: String(ownerId),
            status,
            requestedAt: new Date(),
            notificationStatus: 0
          }
        ]
      );
      accountCancellationRepoOverrides.findActiveByUserIds = findActiveByUserIdsSpy;

      const result = await getActiveAccountCancellationsByTeams([{ _id: 'team-1', ownerId }]);

      expect(findActiveByUserIdsSpy).toHaveBeenCalledTimes(1);
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        teamId: 'team-1',
        record: { userId: String(ownerId), status }
      });
    }
  );

  it('returns an empty array when queried owners have no active cancellation', async () => {
    const findActiveByUserIdsSpy = vi.fn<AccountCancellationRepository['findActiveByUserIds']>(
      async () => []
    );
    accountCancellationRepoOverrides.findActiveByUserIds = findActiveByUserIdsSpy;

    await expect(
      getActiveAccountCancellationsByTeams([{ _id: 'team-1', ownerId: new Types.ObjectId() }])
    ).resolves.toEqual([]);
    expect(findActiveByUserIdsSpy).toHaveBeenCalledTimes(1);
  });
});
