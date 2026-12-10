import { serviceEnv } from '@fastgpt/service/env';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { TeamMemberRepository } from '@fastgpt/dal/db/repos/teamMember/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { RedisLeaseUnavailableError } from '@fastgpt/dal/redis/caches';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';

const {
  mockUserFindOne,
  mockUserFind,
  mockUserCreate,
  mockUserUpdateOne,
  teamMemberRepoOverrides,
  mockCreateDefaultTeam,
  mockWithLease
} = vi.hoisted(() => ({
  mockUserFindOne: vi.fn(),
  mockUserFind: vi.fn(),
  mockUserCreate: vi.fn(),
  mockUserUpdateOne: vi.fn(),
  teamMemberRepoOverrides: {} as Partial<TeamMemberRepository>,
  mockCreateDefaultTeam: vi.fn(),
  mockWithLease: vi.fn()
}));

vi.mock('@fastgpt/service/support/user/schema', () => ({
  MongoUser: {
    findOne: mockUserFindOne,
    find: mockUserFind,
    create: mockUserCreate,
    updateOne: mockUserUpdateOne
  }
}));

vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'TeamMemberRepository',
    overrides: teamMemberRepoOverrides
  });
});

vi.mock('@fastgpt/service/support/user/team/controller', () => ({
  createDefaultTeam: mockCreateDefaultTeam
}));

vi.mock('@fastgpt/dal/redis/caches', async () => {
  const actual = await vi.importActual<typeof import('@fastgpt/dal/redis/caches')>(
    '@fastgpt/dal/redis/caches'
  );
  return {
    ...actual,
    LeaseCache: vi.fn().mockImplementation(function () {
      return { withLease: mockWithLease };
    })
  };
});

vi.mock('@fastgpt/service/common/mongo/sessionRun', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/mongo/sessionRun')>();
  return {
    ...actual,
    mongoSessionRun: (fn: (session: any) => Promise<any>) => fn({} as any)
  };
});

import {
  checkIsAgentUser,
  getAgentUserTmbIds,
  initSystemUser
} from '@fastgpt/service/support/user/systemUser';

const mutableServiceEnv = serviceEnv as {
  AGENT_USERS?: string;
  DEFAULT_AGENT_PSW?: string;
};
const originalAgentUsers = serviceEnv.AGENT_USERS;
const originalAgentPsw = serviceEnv.DEFAULT_AGENT_PSW;

describe('system user initialization and agent user check', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.agentUserTmbIds = undefined;

    mockWithLease.mockImplementation(async ({ fn }: any) => fn({} as any));

    mockUserFindOne.mockResolvedValue(null);
    mockUserCreate.mockResolvedValue([{ _id: 'root-id' }]);
    mockUserUpdateOne.mockResolvedValue({ matchedCount: 1 });
    teamMemberRepoOverrides.createMany = vi.fn(async () => []);
    teamMemberRepoOverrides.listIdsByTeamAndUserIds = vi.fn(async () => []);
    mockCreateDefaultTeam.mockResolvedValue({ teamId: 'root-team-id' });
  });

  afterEach(() => {
    resetDalRepoOverrides(teamMemberRepoOverrides);
    mutableServiceEnv.AGENT_USERS = originalAgentUsers;
    mutableServiceEnv.DEFAULT_AGENT_PSW = originalAgentPsw;
  });

  it('fails closed if permissions are checked before initialization', () => {
    expect(() => getAgentUserTmbIds()).toThrow('Agent user memberships have not been initialized');
    expect(() => checkIsAgentUser('tmb-a')).toThrow(
      'Agent user memberships have not been initialized'
    );
  });

  it('initializes root and sets empty agent cache when AGENT_USERS is empty', async () => {
    mutableServiceEnv.AGENT_USERS = undefined;

    await initSystemUser();

    expect(getAgentUserTmbIds()).toEqual(new Set());
    expect(checkIsAgentUser('any-tmb')).toBe(false);
    expect(checkIsAgentUser(undefined)).toBe(false);
    expect(mockWithLease).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'system-user-init',
        ttlMs: 60000,
        renewIntervalMs: 10000
      })
    );
  });

  it('initializes root and agent users, directly updating global cache', async () => {
    mutableServiceEnv.AGENT_USERS = 'agent-a, agent-b';
    mutableServiceEnv.DEFAULT_AGENT_PSW = 'test-psw-123';

    mockUserFind
      .mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([])
      })
      .mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([{ _id: 'user-a' }, { _id: 'user-b' }])
      });

    mockUserCreate.mockResolvedValueOnce([{ _id: 'root-id' }]).mockResolvedValueOnce([
      { _id: 'user-a', username: 'agent-a' },
      { _id: 'user-b', username: 'agent-b' }
    ]);

    teamMemberRepoOverrides.listIdsByTeamAndUserIds = vi.fn(async () => ['tmb-a', 'tmb-b']);

    await initSystemUser();

    expect(getAgentUserTmbIds()).toEqual(new Set(['tmb-a', 'tmb-b']));
    expect(checkIsAgentUser('tmb-a')).toBe(true);
    expect(checkIsAgentUser('tmb-b')).toBe(true);
    expect(checkIsAgentUser('tmb-c')).toBe(false);
    expect(checkIsAgentUser(undefined)).toBe(false);
  });

  it('waits for lease release and retries if another node holds the lease', async () => {
    mutableServiceEnv.AGENT_USERS = 'agent-a';
    mutableServiceEnv.DEFAULT_AGENT_PSW = 'test-psw-123';

    mockUserFind.mockReturnValue({
      lean: vi.fn().mockResolvedValue([{ username: 'agent-a' }])
    });
    teamMemberRepoOverrides.listIdsByTeamAndUserIds = vi.fn(async () => ['tmb-agent-a']);

    // 第一次调用 withLease 抛出 RedisLeaseUnavailableError，模拟锁被占用；第二次成功获得租约执行
    mockWithLease
      .mockRejectedValueOnce(
        new RedisLeaseUnavailableError({ key: 'system-user-init', label: 'test' })
      )
      .mockImplementationOnce(async ({ fn }: any) => fn({} as any));

    await initSystemUser();

    expect(getAgentUserTmbIds()).toEqual(new Set(['tmb-agent-a']));
    expect(checkIsAgentUser('tmb-agent-a')).toBe(true);
    expect(mockWithLease).toHaveBeenCalledTimes(2);
  });

  it('marks a root without persisted status as inactive without changing its password', async () => {
    mutableServiceEnv.AGENT_USERS = undefined;
    mockUserFindOne.mockResolvedValue({ _id: 'root-id' });

    await initSystemUser();

    expect(mockUserCreate).not.toHaveBeenCalled();
    expect(mockUserUpdateOne).toHaveBeenCalledWith(
      { _id: 'root-id', status: { $exists: false } },
      { $set: { status: UserStatusEnum.inactive } },
      { session: expect.anything() }
    );
  });

  it('guards root status backfill so an existing status is not overwritten', async () => {
    mutableServiceEnv.AGENT_USERS = undefined;
    mockUserFindOne.mockResolvedValue({ _id: 'root-id', status: UserStatusEnum.active });

    await initSystemUser();

    // Mongo matches the $exists:false filter against the persisted document, not Mongoose defaults.
    expect(mockUserUpdateOne).toHaveBeenCalledWith(
      { _id: 'root-id', status: { $exists: false } },
      { $set: { status: UserStatusEnum.inactive } },
      { session: expect.anything() }
    );
  });

  it('creates root with the fixed default password and as unactivated', async () => {
    mutableServiceEnv.AGENT_USERS = undefined;
    mockUserFindOne.mockResolvedValue(null);
    mockUserCreate.mockResolvedValue([{ _id: 'root-id' }]);

    await initSystemUser();

    expect(mockUserCreate).toHaveBeenCalledWith(
      [
        {
          username: 'root',
          password: hashStr('123456'),
          status: UserStatusEnum.inactive
        }
      ],
      { session: expect.anything(), ordered: true }
    );
  });
});
