import { serviceEnv } from '@fastgpt/service/env';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { TeamMemberRepository } from '@fastgpt/dal/db/repos/teamMember/repo.type';
import type { UserRepository } from '@fastgpt/dal/db/repos/user/repo.type';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { RedisLeaseUnavailableError } from '@fastgpt/dal/redis/caches';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';

const {
  userRepoOverrides,
  teamMemberRepoOverrides,
  mockCreateDefaultTeam,
  mockWithLease,
  mockRunInTransaction
} = vi.hoisted(() => ({
  userRepoOverrides: {} as Partial<UserRepository>,
  teamMemberRepoOverrides: {} as Partial<TeamMemberRepository>,
  mockCreateDefaultTeam: vi.fn(),
  mockWithLease: vi.fn(),
  mockRunInTransaction: vi.fn()
}));

vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  const withTeamMemberMock = createDalRepoContainerMock({
    actual,
    tokenName: 'TeamMemberRepository',
    overrides: teamMemberRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withTeamMemberMock,
    tokenName: 'UserRepository',
    overrides: userRepoOverrides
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

vi.mock('@fastgpt/dal/db/transaction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/transaction')>();
  return {
    ...actual,
    runInTransaction: mockRunInTransaction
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
  let managedTx: ReturnType<typeof createManagedDbSession> | undefined;
  let activeTx: DbSession;

  beforeEach(() => {
    vi.clearAllMocks();
    global.agentUserTmbIds = undefined;

    managedTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    activeTx = managedTx.session;
    mockRunInTransaction.mockImplementation(async (fn: (tx: DbSession) => Promise<unknown>) =>
      fn(activeTx)
    );
    mockWithLease.mockImplementation(async ({ fn }: any) => fn({} as any));

    userRepoOverrides.findIdByUsername = vi.fn(async () => null);
    userRepoOverrides.markInactiveIfStatusMissing = vi.fn(async () => true);
    userRepoOverrides.create = vi.fn(async () => ({
      _id: 'root-id',
      username: 'root',
      status: UserStatusEnum.active
    }));
    userRepoOverrides.listUsernamesByUsernames = vi.fn(async () => []);
    userRepoOverrides.createMany = vi.fn(async () => []);
    teamMemberRepoOverrides.createMany = vi.fn(async () => []);
    teamMemberRepoOverrides.listIdsByTeamAndUserIds = vi.fn(async () => []);
    mockCreateDefaultTeam.mockResolvedValue({ teamId: 'root-team-id' });
  });

  afterEach(() => {
    managedTx?.dispose('aborted');
    managedTx = undefined;
    resetDalRepoOverrides(userRepoOverrides);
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

    userRepoOverrides.listUsernamesByUsernames = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { _id: 'user-a', username: 'agent-a' },
        { _id: 'user-b', username: 'agent-b' }
      ]);

    userRepoOverrides.createMany = vi.fn(async () => [
      { _id: 'user-a', username: 'agent-a', status: UserStatusEnum.active },
      { _id: 'user-b', username: 'agent-b', status: UserStatusEnum.active }
    ]);

    teamMemberRepoOverrides.listIdsByTeamAndUserIds = vi.fn(async () => ['tmb-a', 'tmb-b']);

    await initSystemUser();

    expect(getAgentUserTmbIds()).toEqual(new Set(['tmb-a', 'tmb-b']));
    expect(checkIsAgentUser('tmb-a')).toBe(true);
    expect(checkIsAgentUser('tmb-b')).toBe(true);
    expect(checkIsAgentUser('tmb-c')).toBe(false);
    expect(checkIsAgentUser(undefined)).toBe(false);
    expect(mockCreateDefaultTeam).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'root-id', tx: activeTx })
    );
    expect(userRepoOverrides.create).toHaveBeenCalledWith(
      expect.objectContaining({ tx: activeTx })
    );
    expect(userRepoOverrides.listUsernamesByUsernames).toHaveBeenCalledWith({
      usernames: ['agent-a', 'agent-b'],
      tx: activeTx
    });
    expect(userRepoOverrides.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ tx: activeTx })
    );
    expect(teamMemberRepoOverrides.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ tx: activeTx })
    );
    expect(teamMemberRepoOverrides.listIdsByTeamAndUserIds).toHaveBeenCalledWith({
      teamId: 'root-team-id',
      userIds: ['user-a', 'user-b'],
      tx: activeTx
    });
  });

  it('waits for lease release and retries if another node holds the lease', async () => {
    mutableServiceEnv.AGENT_USERS = 'agent-a';
    mutableServiceEnv.DEFAULT_AGENT_PSW = 'test-psw-123';

    userRepoOverrides.listUsernamesByUsernames = vi
      .fn()
      .mockResolvedValue([{ _id: 'user-a', username: 'agent-a' }]);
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
    userRepoOverrides.findIdByUsername = vi.fn(async () => 'root-id');

    await initSystemUser();

    expect(userRepoOverrides.create).not.toHaveBeenCalled();
    expect(userRepoOverrides.markInactiveIfStatusMissing).toHaveBeenCalledWith({
      id: 'root-id',
      tx: activeTx
    });
    expect(mockCreateDefaultTeam).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'root-id', tx: activeTx })
    );
  });

  it('guards root status backfill through repository contract when root already exists', async () => {
    mutableServiceEnv.AGENT_USERS = undefined;
    userRepoOverrides.findIdByUsername = vi.fn(async () => 'root-id');

    await initSystemUser();

    expect(userRepoOverrides.markInactiveIfStatusMissing).toHaveBeenCalledWith({
      id: 'root-id',
      tx: activeTx
    });
  });

  it('creates root with the fixed default password and as unactivated', async () => {
    mutableServiceEnv.AGENT_USERS = undefined;
    userRepoOverrides.findIdByUsername = vi.fn(async () => null);
    userRepoOverrides.create = vi.fn(async () => ({
      _id: 'root-id',
      username: 'root',
      status: UserStatusEnum.inactive
    }));

    await initSystemUser();

    expect(userRepoOverrides.create).toHaveBeenCalledWith({
      data: {
        username: 'root',
        password: hashStr('123456'),
        status: UserStatusEnum.inactive
      },
      tx: activeTx
    });
    expect(mockCreateDefaultTeam).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'root-id', tx: activeTx })
    );
  });
});
