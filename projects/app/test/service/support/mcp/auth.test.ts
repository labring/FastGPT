import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamMemberRepository } from '@fastgpt/dal/db/repos/teamMember/repo.type';
import type { UserRepository } from '@fastgpt/dal/db/repos/user/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { McpAuthProxyHeader } from '@fastgpt/global/support/mcp/type';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { getMcpAuthProxyFromHeaders, resolveMcpEffectiveTmbId } from '@/service/support/mcp/auth';

const teamMemberRepoOverrides = vi.hoisted<Partial<TeamMemberRepository>>(() => ({}));
const userRepoOverrides = vi.hoisted<Partial<UserRepository>>(() => ({}));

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

describe('MCP auth proxy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    teamMemberRepoOverrides.findActiveIdByIdAndTeam = vi.fn();
    teamMemberRepoOverrides.findActiveIdByTeamAndUser = vi.fn();
    userRepoOverrides.findIdByUsername = vi.fn();
  });

  afterEach(() => {
    resetDalRepoOverrides(teamMemberRepoOverrides);
    resetDalRepoOverrides(userRepoOverrides);
  });

  it('parses optional proxy identity from transport headers', () => {
    expect(getMcpAuthProxyFromHeaders({})).toBeUndefined();
    expect(
      getMcpAuthProxyFromHeaders({
        [McpAuthProxyHeader.username]: 'user@example.com',
        [McpAuthProxyHeader.tmbId]: '68ad85a7463006c963799a05'
      })
    ).toEqual({
      username: 'user@example.com',
      tmbId: '68ad85a7463006c963799a05'
    });
  });

  it('uses publisher identity when no proxy is requested', async () => {
    await expect(
      resolveMcpEffectiveTmbId({
        mcp: {
          teamId: 'team-id',
          tmbId: 'publisher-tmb-id',
          authProxy: false
        }
      })
    ).resolves.toBe('publisher-tmb-id');

    expect(teamMemberRepoOverrides.findActiveIdByIdAndTeam).not.toHaveBeenCalled();
    expect(teamMemberRepoOverrides.findActiveIdByTeamAndUser).not.toHaveBeenCalled();
  });

  it('classifies malformed proxy headers as request input errors', () => {
    expect(() => getMcpAuthProxyFromHeaders({ [McpAuthProxyHeader.tmbId]: 'invalid' })).toThrow(
      ApiRequestInputParseError
    );
  });

  it('rejects proxy identity when the publisher did not enable authProxy', async () => {
    await expect(
      resolveMcpEffectiveTmbId({
        mcp: {
          teamId: 'team-id',
          tmbId: 'publisher-tmb-id',
          authProxy: false
        },
        authProxy: { tmbId: '68ad85a7463006c963799a05' }
      })
    ).rejects.toBe(ERROR_ENUM.unAuthorization);
  });

  it('resolves an active member in the publishing team by tmbId', async () => {
    vi.mocked(teamMemberRepoOverrides.findActiveIdByIdAndTeam!).mockResolvedValue(
      '68ad85a7463006c963799a05'
    );

    await expect(
      resolveMcpEffectiveTmbId({
        mcp: {
          teamId: 'team-id',
          tmbId: 'publisher-tmb-id',
          authProxy: true
        },
        authProxy: { tmbId: '68ad85a7463006c963799a05' }
      })
    ).resolves.toBe('68ad85a7463006c963799a05');

    expect(teamMemberRepoOverrides.findActiveIdByIdAndTeam).toHaveBeenCalledWith({
      id: '68ad85a7463006c963799a05',
      teamId: 'team-id'
    });
  });

  it('rejects a tmbId that does not resolve to an active team member', async () => {
    vi.mocked(teamMemberRepoOverrides.findActiveIdByIdAndTeam!).mockResolvedValue(null);

    await expect(
      resolveMcpEffectiveTmbId({
        mcp: {
          teamId: 'team-id',
          tmbId: 'publisher-tmb-id',
          authProxy: true
        },
        authProxy: { tmbId: '68ad85a7463006c963799a05' }
      })
    ).rejects.toBe(ERROR_ENUM.unAuthorization);
  });

  it('resolves an active member in the publishing team by username', async () => {
    vi.mocked(userRepoOverrides.findIdByUsername!).mockResolvedValue('user-id');
    vi.mocked(teamMemberRepoOverrides.findActiveIdByTeamAndUser!).mockResolvedValue(
      '68ad85a7463006c963799a05'
    );

    await expect(
      resolveMcpEffectiveTmbId({
        mcp: {
          teamId: 'team-id',
          tmbId: 'publisher-tmb-id',
          authProxy: true
        },
        authProxy: { username: 'user@example.com' }
      })
    ).resolves.toBe('68ad85a7463006c963799a05');

    expect(userRepoOverrides.findIdByUsername).toHaveBeenCalledWith({
      username: 'user@example.com'
    });
    expect(teamMemberRepoOverrides.findActiveIdByTeamAndUser).toHaveBeenCalledWith({
      teamId: 'team-id',
      userId: 'user-id'
    });
  });

  it('rejects a username that does not resolve to an active team member', async () => {
    vi.mocked(userRepoOverrides.findIdByUsername!).mockResolvedValue(null);

    await expect(
      resolveMcpEffectiveTmbId({
        mcp: {
          teamId: 'team-id',
          tmbId: 'publisher-tmb-id',
          authProxy: true
        },
        authProxy: { username: 'missing@example.com' }
      })
    ).rejects.toBe(ERROR_ENUM.unAuthorization);
  });

  it('accepts username and tmbId when they resolve to the same member', async () => {
    vi.mocked(userRepoOverrides.findIdByUsername!).mockResolvedValue('user-id');
    vi.mocked(teamMemberRepoOverrides.findActiveIdByIdAndTeam!).mockResolvedValue(
      '68ad85a7463006c963799a05'
    );
    vi.mocked(teamMemberRepoOverrides.findActiveIdByTeamAndUser!).mockResolvedValue(
      '68ad85a7463006c963799a05'
    );

    await expect(
      resolveMcpEffectiveTmbId({
        mcp: {
          teamId: 'team-id',
          tmbId: 'publisher-tmb-id',
          authProxy: true
        },
        authProxy: {
          username: 'user@example.com',
          tmbId: '68ad85a7463006c963799a05'
        }
      })
    ).resolves.toBe('68ad85a7463006c963799a05');
  });

  it('rejects when username and tmbId resolve to different members', async () => {
    vi.mocked(userRepoOverrides.findIdByUsername!).mockResolvedValue('user-id');
    vi.mocked(teamMemberRepoOverrides.findActiveIdByIdAndTeam!).mockResolvedValue(
      '68ad85a7463006c963799a05'
    );
    vi.mocked(teamMemberRepoOverrides.findActiveIdByTeamAndUser!).mockResolvedValue(
      '68ad85a7463006c963799a06'
    );

    await expect(
      resolveMcpEffectiveTmbId({
        mcp: {
          teamId: 'team-id',
          tmbId: 'publisher-tmb-id',
          authProxy: true
        },
        authProxy: {
          username: 'user@example.com',
          tmbId: '68ad85a7463006c963799a05'
        }
      })
    ).rejects.toBe(ERROR_ENUM.unAuthorization);
  });
});
