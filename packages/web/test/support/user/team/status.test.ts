import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { getInactiveTeamMemberStatusBadge } from '../../../../support/user/team/status';

describe('getInactiveTeamMemberStatusBadge', () => {
  it('returns undefined for active or omitted status', () => {
    expect(getInactiveTeamMemberStatusBadge(undefined)).toBeUndefined();
    expect(getInactiveTeamMemberStatusBadge('')).toBeUndefined();
    expect(getInactiveTeamMemberStatusBadge(TeamMemberStatusEnum.active)).toBeUndefined();
  });

  it('returns known inactive badges for leave, pendingLeave, forbidden, and legacy waiting', () => {
    expect(getInactiveTeamMemberStatusBadge(TeamMemberStatusEnum.leave)).toEqual({
      labelKey: 'common:user_leaved',
      colorSchema: 'gray'
    });
    expect(getInactiveTeamMemberStatusBadge(TeamMemberStatusEnum.pendingLeave)).toEqual({
      labelKey: 'common:user_leaved',
      colorSchema: 'gray'
    });
    expect(getInactiveTeamMemberStatusBadge(TeamMemberStatusEnum.forbidden)).toEqual({
      labelKey: 'account_team:forbidden',
      colorSchema: 'gray'
    });
    expect(getInactiveTeamMemberStatusBadge('waiting')).toEqual({
      labelKey: 'common:Waiting',
      colorSchema: 'gray'
    });
  });

  it('maps unknown or unrecognized non-active statuses to a neutral unknown badge instead of active or leave', () => {
    for (const status of [UNKNOWN_ENUM_VALUE, 'future_suspended', 'toString']) {
      expect(getInactiveTeamMemberStatusBadge(status)).toEqual({
        labelKey: 'common:UnKnow',
        colorSchema: 'gray'
      });
    }
  });
});
