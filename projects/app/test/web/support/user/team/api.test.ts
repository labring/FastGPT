import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '@/web/common/api/request';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import {
  getInvitationInfo,
  getInvitationLinkList,
  getTeamList,
  getTeamMembers,
  getTeamPlanStatus,
  getTeamPlans,
  getTeamPlanEntitlements
} from '@/web/support/user/team/api';
import {
  getEnterpriseAuthCurrentTaskDetail,
  getEnterpriseAuthStatus,
  startEnterpriseAuth,
  verifyEnterpriseAuthAmount
} from '@/web/support/user/team/enterpriseAuth/api';

vi.mock('@/web/common/api/request', () => ({
  GET: vi.fn(),
  POST: vi.fn(),
  PUT: vi.fn(),
  DELETE: vi.fn()
}));

describe('team and enterpriseAuth client read boundaries', () => {
  beforeEach(() => vi.clearAllMocks());

  it('normalizes unknown plan levels without dropping the record or granting a free plan', async () => {
    const plan = { currentSubLevel: 'future-tier', nextSubLevel: 'basic', maxTeamMember: 12 };
    vi.mocked(GET).mockResolvedValueOnce({ standard: plan });
    expect((await getTeamPlanStatus())?.standard).toEqual({
      ...plan,
      currentSubLevel: UNKNOWN_ENUM_VALUE
    });
    expect(GET).toHaveBeenLastCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({ levelFormat: 'extended' })
      })
    );
    vi.mocked(GET).mockResolvedValueOnce([plan, { type: 'extraPoints' }]);
    expect(await getTeamPlans()).toEqual([
      { ...plan, currentSubLevel: UNKNOWN_ENUM_VALUE },
      { type: 'extraPoints' }
    ]);
    expect(GET).toHaveBeenLastCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({ levelFormat: 'extended' })
      })
    );
    vi.mocked(GET).mockResolvedValueOnce(null);
    expect(await getTeamPlanStatus()).toBeNull();
  });

  it('requests lightweight entitlements through the existing plan endpoint', () => {
    getTeamPlanEntitlements();
    expect(GET).toHaveBeenCalledWith({
      url: '/support/user/team/plan/getTeamPlanStatus',
      params: {
        scope: 'entitlements'
      }
    });
  });

  it('normalizes unknown team/member/invitation enums and rejects malformed envelopes', async () => {
    vi.mocked(GET).mockResolvedValueOnce([
      { teamId: 't1', role: null, status: 'future_status' },
      { teamId: 't2', role: 'future_role', status: TeamMemberStatusEnum.active }
    ]);
    const teams = await getTeamList(TeamMemberStatusEnum.active);
    expect(teams[0]).toMatchObject({ role: null, status: UNKNOWN_ENUM_VALUE });
    expect(teams[1]).toMatchObject({ role: undefined, status: TeamMemberStatusEnum.active });

    vi.mocked(POST).mockResolvedValueOnce({
      total: 3,
      list: [
        { tmbId: 'm1', role: 'owner', status: 'waiting', groupRole: 'owner' },
        { tmbId: 'm2', role: 'future_role', status: 'future_status', groupRole: 'future_role' },
        { tmbId: 'm3', role: null, status: TeamMemberStatusEnum.active }
      ]
    });
    const members = await getTeamMembers({ offset: 0, pageSize: 20 });
    expect(members.list[0]).toMatchObject({ role: 'owner', status: 'waiting', groupRole: 'owner' });
    expect(members.list[1]).toMatchObject({
      role: undefined,
      status: UNKNOWN_ENUM_VALUE,
      groupRole: UNKNOWN_ENUM_VALUE
    });
    expect(members.list[2]).toMatchObject({ role: null, status: TeamMemberStatusEnum.active });
    expect('groupRole' in (members.list[2] ?? {})).toBe(false);

    vi.mocked(GET).mockResolvedValueOnce([{ linkId: 'l1', usedTimesLimit: 99, members: [] }]);
    const links = await getInvitationLinkList();
    expect(links[0]?.usedTimesLimit).toBeUndefined();

    vi.mocked(GET).mockResolvedValueOnce({ linkId: 'l1', usedTimesLimit: 1, members: [] });
    const info = await getInvitationInfo('l1');
    expect(info.usedTimesLimit).toBe(1);

    vi.mocked(GET).mockResolvedValueOnce(null);
    await expect(getTeamList(TeamMemberStatusEnum.active)).rejects.toThrow(
      'common:core.chat.error.data_error'
    );
    vi.mocked(POST).mockResolvedValueOnce({ total: 1, list: 'bad' });
    await expect(getTeamMembers({ offset: 0, pageSize: 20 })).rejects.toThrow(
      'common:core.chat.error.data_error'
    );
  });

  it('normalizes enterpriseAuth status and taskStatus at client read boundaries', async () => {
    vi.mocked(GET).mockResolvedValueOnce({
      enabled: true,
      status: 'future_status',
      currentTask: { status: 'future_task_status', amountErrorTimes: 0 }
    });
    await expect(getEnterpriseAuthStatus()).resolves.toMatchObject({
      status: UNKNOWN_ENUM_VALUE,
      currentTask: { status: UNKNOWN_ENUM_VALUE }
    });

    vi.mocked(GET).mockResolvedValueOnce({ status: 'future_task_status', amountErrorTimes: 0 });
    await expect(getEnterpriseAuthCurrentTaskDetail()).resolves.toMatchObject({
      status: UNKNOWN_ENUM_VALUE
    });

    vi.mocked(POST).mockResolvedValueOnce({
      status: 'future_status',
      currentTask: { status: 'future_task_status', amountErrorTimes: 0 }
    });
    await expect(
      startEnterpriseAuth({
        enterpriseName: 'A',
        unifiedCreditCode: '91310000MA1K000006',
        legalPersonName: 'B',
        bankAccount: '1234',
        bankName: 'Bank',
        contactName: 'C',
        contactTitle: 'PM',
        contactPhone: '138',
        demand: 'D'
      })
    ).resolves.toMatchObject({
      status: UNKNOWN_ENUM_VALUE,
      currentTask: { status: UNKNOWN_ENUM_VALUE }
    });

    vi.mocked(POST).mockResolvedValueOnce({ status: 'future_status', amountMaxErrorTimes: 3 });
    await expect(verifyEnterpriseAuthAmount({ amountCent: 12 })).resolves.toMatchObject({
      status: UNKNOWN_ENUM_VALUE
    });

    vi.mocked(GET).mockResolvedValueOnce(null);
    await expect(getEnterpriseAuthStatus()).rejects.toThrow('common:core.chat.error.data_error');
  });
});
