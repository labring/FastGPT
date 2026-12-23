import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  setIfAbsent: vi.fn(),
  teamMemberRepoOverrides: {
    listActiveTeamIdsByUser: vi.fn()
  },
  getTeamPlanStatus: vi.fn(),
  loggerWarn: vi.fn()
}));

vi.mock('@fastgpt/dal/redis/adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/redis/adapter')>();
  return {
    ...actual,
    redisCacheAdapter: {
      setIfAbsent: mocks.setIfAbsent
    }
  };
});

vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'TeamMemberRepository',
    overrides: mocks.teamMemberRepoOverrides
  });
});

vi.mock('@fastgpt/service/support/wallet/sub/utils', () => ({
  getTeamPlanStatus: mocks.getTeamPlanStatus
}));

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: () => ({
      info: vi.fn(),
      warn: mocks.loggerWarn,
      error: vi.fn(),
      debug: vi.fn()
    })
  };
});

import { activateUserRelatedTeams } from '@fastgpt/service/support/user/session';

describe('activateUserRelatedTeams', () => {
  const userId1 = '65f000000000000000000001';
  const userId2 = '65f000000000000000000002';
  const teamA = '65f0000000000000000000aa';
  const teamB = '65f0000000000000000000bb';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('activates unique related teams with both user-level and team-level 24h Redis dedupe', async () => {
    const seenKeys = new Set<string>();
    mocks.setIfAbsent.mockImplementation(async ({ key }: { key: string }) => {
      if (seenKeys.has(key)) return false;
      seenKeys.add(key);
      return true;
    });
    mocks.teamMemberRepoOverrides.listActiveTeamIdsByUser.mockImplementation(
      async ({ userId }: { userId: string }) => {
        if (userId === userId1) {
          return [{ teamId: teamA.toUpperCase() }, { teamId: teamA }, { teamId: teamB }];
        }
        return [{ teamId: teamB }];
      }
    );
    mocks.getTeamPlanStatus.mockResolvedValue({});

    // 用户 1 首次触发：激活 teamA 和 teamB（去重并归一化小写）
    await activateUserRelatedTeams(userId1.toUpperCase());
    expect(mocks.teamMemberRepoOverrides.listActiveTeamIdsByUser).toHaveBeenCalledTimes(1);
    expect(mocks.teamMemberRepoOverrides.listActiveTeamIdsByUser).toHaveBeenCalledWith({
      userId: userId1
    });
    expect(mocks.getTeamPlanStatus).toHaveBeenCalledTimes(2);
    expect(mocks.getTeamPlanStatus).toHaveBeenNthCalledWith(1, { teamId: teamA });
    expect(mocks.getTeamPlanStatus).toHaveBeenNthCalledWith(2, { teamId: teamB });

    // 用户 1 当天重复触发：被用户级 dedupe 拦截，不查 DB
    await activateUserRelatedTeams(userId1);
    expect(mocks.teamMemberRepoOverrides.listActiveTeamIdsByUser).toHaveBeenCalledTimes(1);
    expect(mocks.getTeamPlanStatus).toHaveBeenCalledTimes(2);

    // 用户 2 当天触发，也属于 teamB：被团队级 dedupe 拦截，不再调 getTeamPlanStatus(teamB)
    await activateUserRelatedTeams(userId2);
    expect(mocks.teamMemberRepoOverrides.listActiveTeamIdsByUser).toHaveBeenCalledTimes(2);
    expect(mocks.getTeamPlanStatus).toHaveBeenCalledTimes(2);
  });

  it('fails closed on Redis errors without querying DB or throwing', async () => {
    const redisError = new Error('redis down');
    mocks.setIfAbsent.mockRejectedValueOnce(redisError);

    await expect(activateUserRelatedTeams(userId1)).resolves.toBeUndefined();
    expect(mocks.teamMemberRepoOverrides.listActiveTeamIdsByUser).not.toHaveBeenCalled();
    expect(mocks.getTeamPlanStatus).not.toHaveBeenCalled();
    expect(mocks.loggerWarn).toHaveBeenCalledWith('Failed to activate user related teams', {
      userId: userId1,
      error: redisError
    });
  });

  it('isolates single-team failures so remaining teams are still activated', async () => {
    const teamError = new Error('plan status failed');
    mocks.setIfAbsent.mockResolvedValue(true);
    mocks.teamMemberRepoOverrides.listActiveTeamIdsByUser.mockResolvedValue([
      { teamId: teamA },
      { teamId: teamB }
    ]);
    mocks.getTeamPlanStatus.mockRejectedValueOnce(teamError).mockResolvedValueOnce({});

    await expect(activateUserRelatedTeams(userId1)).resolves.toBeUndefined();
    expect(mocks.getTeamPlanStatus).toHaveBeenCalledTimes(2);
    expect(mocks.loggerWarn).toHaveBeenCalledWith('Failed to activate related team plan status', {
      userId: userId1,
      teamId: teamA,
      error: teamError
    });
  });
});
