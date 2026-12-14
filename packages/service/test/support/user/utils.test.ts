import type { TeamRepository } from '@fastgpt/dal/db/repos/team/repo.type';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const { clearWebSyncLimitByIdMock, teamRepoOverrides } = vi.hoisted(() => ({
  clearWebSyncLimitByIdMock: vi.fn<TeamRepository['clearWebSyncLimitById']>(),
  teamRepoOverrides: {} as Partial<TeamRepository>
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  teamRepoOverrides.clearWebSyncLimitById = clearWebSyncLimitByIdMock;
  return createDalRepoContainerMock({
    actual,
    tokenName: 'TeamRepository',
    overrides: teamRepoOverrides
  });
});

import {
  addSourceMember,
  clearWebSyncLimit,
  formatSourceMember
} from '../../../support/user/utils';
import { getTeamMemberMap } from '../../../support/user/team/utils';

vi.mock('../../../support/user/team/utils', () => ({
  getTeamMemberMap: vi.fn()
}));

describe('support user utils', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(teamRepoOverrides);
    teamRepoOverrides.clearWebSyncLimitById = clearWebSyncLimitByIdMock;
  });

  it('clears website sync limit timestamp', async () => {
    const teamId = 'team-id';
    clearWebSyncLimitByIdMock.mockResolvedValue(true);

    await clearWebSyncLimit(teamId);

    expect(clearWebSyncLimitByIdMock).toHaveBeenCalledWith({ id: teamId });
  });

  it.each([null, undefined, '', '   '])(
    'falls back to unknow when source member name is %j',
    async (name) => {
      vi.mocked(getTeamMemberMap).mockResolvedValue(
        new Map([
          [
            'member-id',
            {
              _id: 'member-id',
              userId: 'user-id',
              name,
              avatar: '',
              status: 'active'
            } as any
          ]
        ])
      );

      const [result] = await addSourceMember({
        list: [{ tmbId: 'member-id' }]
      });

      expect(result.sourceMember.name).toBe('unknown');
    }
  );

  it('preserves a non-empty source member name', async () => {
    vi.mocked(getTeamMemberMap).mockResolvedValue(
      new Map([
        [
          'member-id',
          {
            _id: 'member-id',
            userId: 'user-id',
            name: 'Member name',
            avatar: '',
            status: 'active'
          } as any
        ]
      ])
    );

    const [result] = await addSourceMember({
      list: [{ tmbId: 'member-id' }]
    });

    expect(result.sourceMember.name).toBe('Member name');
  });

  it('falls back to default leave member when member is not found', async () => {
    vi.mocked(getTeamMemberMap).mockResolvedValue(new Map());

    const result = await addSourceMember({
      list: [{ tmbId: 'missing-member-id' }]
    });

    expect(result).toHaveLength(1);
    expect(result[0].sourceMember).toEqual({
      name: 'undefined',
      avatar: '',
      status: 'leave'
    });
  });

  it('preserves waiting and unknown statuses in formatSourceMember without promoting to active', () => {
    expect(formatSourceMember({ name: 'Legacy', status: undefined }).status).toBe(
      TeamMemberStatusEnum.active
    );
    expect(formatSourceMember({ name: 'Waiting', status: 'waiting' }).status).toBe('waiting');
    expect(formatSourceMember({ name: 'Unknown', status: UNKNOWN_ENUM_VALUE }).status).toBe(
      UNKNOWN_ENUM_VALUE
    );
    expect(formatSourceMember({ name: 'NullStatus', status: null }).status).toBe(
      UNKNOWN_ENUM_VALUE
    );
  });
});
