import { browserSession } from '@fastgpt/web/common/auth/session';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/web/support/user/api';
import { GET, POST, PUT } from '@/web/common/api/request';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { VerificationCodeTypeEnum } from '@fastgpt/global/support/user/account/verification/constants';
import { OAuthEnum } from '@fastgpt/global/support/user/constant';

const createMockUser = (
  teamOverrides: Record<string, unknown> = {},
  userOverrides: Record<string, unknown> = {}
) => ({
  _id: '68ad85a7463006c963799a05',
  username: 'test@test.com',
  timezone: 'Asia/Shanghai',
  hasPassword: true,
  status: 'active',
  tags: ['wecom'],
  ...userOverrides,
  team: {
    teamId: '68ad85a7463006c963799a06',
    tmbId: '68ad85a7463006c963799a07',
    role: 'owner',
    status: TeamMemberStatusEnum.active,
    ...teamOverrides
  }
});

const createMockLoginSuccess = (
  teamOverrides: Record<string, unknown> = {},
  userOverrides: Record<string, unknown> = {}
) => ({
  user: createMockUser(teamOverrides, userOverrides),
  token: 'token-1',
  session: {
    sessionId: 's1',
    serverTime: 1000,
    createdAt: 1000,
    accessExpiresAt: 2000,
    refreshExpiresAt: 3000,
    absoluteExpiresAt: 4000,
    generation: 1,
    contextVersion: 1
  }
});

vi.mock('@/web/common/api/request', () => ({
  GET: vi.fn(),
  POST: vi.fn(),
  PUT: vi.fn()
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe('user api', () => {
  it.each([
    { type: VerificationCodeTypeEnum.login, purpose: 'login' },
    { type: VerificationCodeTypeEnum.findPassword, purpose: 'forgetPassword' },
    { type: VerificationCodeTypeEnum.bindNotification, purpose: 'bindNotification' }
  ] as const)('should send $type auth code through the shared endpoint', async (caseItem) => {
    const data = {
      username: 'test@test.com',
      ...caseItem,
      captcha: 'captcha123',
      lang: 'zh-CN' as const
    };
    await api.sendAuthCode(data);
    expect(POST).toHaveBeenCalledWith({
      url: '/proApi/support/user/inform/sendAuthCode',
      data
    });
  });

  it('waits for in-flight refresh before calling session logout', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = vi.spyOn(browserSession, 'waitForRefresh').mockReturnValue(pending);
    try {
      const logout = api.loginOut();
      expect(POST).not.toHaveBeenCalled();
      release();
      await logout;
      expect(POST).toHaveBeenCalledWith({
        url: '/support/user/account/session/logout',
        data: {}
      });
    } finally {
      waiting.mockRestore();
    }
  });

  it('should get token login and normalize unknown user and team enums', async () => {
    vi.mocked(GET).mockResolvedValueOnce(
      createMockUser(
        {
          role: 'future_role',
          status: 'future_status',
          accountCancellation: { status: 'future_team_phase' }
        },
        {
          status: 'future_status',
          tags: ['wecom', 'future_tag'],
          accountCancellation: { status: 'future_phase' }
        }
      )
    );
    const res = await api.getTokenLogin();
    expect(res.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(res.tags).toEqual(['wecom']);
    expect(res.accountCancellation?.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(res.team.role).toBeUndefined();
    expect(res.team.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(res.team.accountCancellation?.status).toBe(UNKNOWN_ENUM_VALUE);

    vi.mocked(GET).mockResolvedValueOnce(null);
    await expect(api.getTokenLogin()).rejects.toThrow('common:core.chat.error.data_error');
  });

  it('should oauth login and normalize team role/status', async () => {
    vi.mocked(POST).mockResolvedValueOnce(
      createMockLoginSuccess({ role: null, status: 'future_status' })
    );
    const res = await api.oauthLogin({
      type: OAuthEnum.github,
      callbackUrl: 'https://fastgpt.example.com/login/provider',
      props: { code: 'code123' }
    });
    expect(res.user.team.role).toBeNull();
    expect(res.user.team.status).toBe(UNKNOWN_ENUM_VALUE);
  });

  it('should fast login and normalize team role/status', async () => {
    vi.mocked(POST).mockResolvedValueOnce(
      createMockLoginSuccess({ role: 'future_role', status: 'future_status' })
    );
    const params = {
      token: 'token123',
      code: 'code123'
    };
    const res = await api.postFastLogin(params);
    expect(res.user.team.role).toBeUndefined();
    expect(res.user.team.status).toBe(UNKNOWN_ENUM_VALUE);
  });

  it('should find password and normalize team role/status', async () => {
    vi.mocked(POST).mockResolvedValueOnce(
      createMockLoginSuccess({ role: 'future_role', status: 'future_status' })
    );
    const data = {
      username: 'test@test.com',
      code: '123456',
      password: 'newpassword'
    };
    const res = await api.postFindPassword(data);
    expect(res.user.team.role).toBeUndefined();
    expect(res.user.team.status).toBe(UNKNOWN_ENUM_VALUE);
  });

  it('should check password expired', async () => {
    await api.getCheckPswExpired();
  });

  it('should update notification account', async () => {
    const data = {
      account: 'test@test.com',
      verifyCode: '123456'
    };
    await api.updateNotificationAccount(data);
    expect(PUT).toHaveBeenCalledWith({
      url: '/proApi/support/user/team/updateNotificationAccount',
      data: { ...data, returnChanges: true }
    });
  });

  it('should update contact', async () => {
    const data = {
      contact: 'test@test.com',
      verifyCode: '123456'
    };
    await api.updateContact(data);
    expect(PUT).toHaveBeenCalledWith({
      url: '/proApi/support/user/account/updateContact',
      data: { ...data, returnChanges: true }
    });
  });

  it('should login and normalize verificationRequired channel or login success payload', async () => {
    const data = {
      username: 'test@test.com',
      password: 'password123',
      code: '123456',
      language: 'zh-CN' as const
    };
    vi.mocked(POST).mockResolvedValueOnce(
      createMockLoginSuccess({ role: 'future_role', status: 'future_status' })
    );
    const successRes = await api.postLogin(data);
    expect('user' in successRes && successRes.user.team.role).toBeUndefined();
    expect('user' in successRes && successRes.user.team.status).toBe(UNKNOWN_ENUM_VALUE);

    vi.mocked(POST).mockResolvedValueOnce({
      status: 'verificationRequired',
      challenge: 'c1',
      method: 'code',
      channel: 'push',
      maskedTarget: 't***@test.com',
      expiredAt: '2026-01-02T00:05:00.000Z'
    });
    await expect(api.postLogin(data)).resolves.toMatchObject({
      status: 'verificationRequired',
      channel: UNKNOWN_ENUM_VALUE
    });
  });

  it('should login by verification code without requiring optional language', async () => {
    vi.mocked(POST).mockResolvedValueOnce(
      createMockLoginSuccess({ role: 'future_role', status: 'future_status' })
    );
    const data = {
      username: 'test@test.com',
      code: '123456'
    };
    const res = await api.postLoginByCode(data);
    expect(POST).toHaveBeenCalledWith({
      url: '/proApi/support/user/account/session/login/code',
      data
    });
    expect(res.user.team.status).toBe(UNKNOWN_ENUM_VALUE);

    vi.mocked(POST).mockResolvedValueOnce(
      createMockLoginSuccess({ role: 'future_role', status: 'future_status' })
    );
    const verifyRes = await api.verifyLoginVerificationCode({ challenge: 'c1', code: '123456' });
    expect(verifyRes.user.team.role).toBeUndefined();
    expect(verifyRes.user.team.status).toBe(UNKNOWN_ENUM_VALUE);
  });

  it('should logout', async () => {
    await api.loginOut();
  });

  it('should update user info', async () => {
    const data = {
      name: 'Test User',
      avatar: 'avatar.jpg'
    };
    await api.putUserInfo(data);
  });

  it('should get WX login QR', async () => {
    await api.getWXLoginQR();
  });

  it('should get WX login result and preserve pending/expired while normalizing login success', async () => {
    const params = {
      code: 'code123'
    };
    vi.mocked(POST).mockResolvedValueOnce(null);
    await expect(api.getWXLoginResult(params)).resolves.toBeNull();
    expect(POST).toHaveBeenCalledWith({
      url: '/proApi/support/user/account/session/login/wx/getResult',
      data: params,
      config: { maxQuantity: 1 }
    });

    vi.mocked(POST).mockResolvedValueOnce({ expired: true });
    await expect(api.getWXLoginResult(params)).resolves.toEqual({ expired: true });

    vi.mocked(POST).mockResolvedValueOnce(
      createMockLoginSuccess(
        { role: 'future_role', status: 'future_status' },
        { status: 'future_status' }
      )
    );
    const successRes = await api.getWXLoginResult(params);
    expect(successRes && 'user' in successRes && successRes.user.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(successRes && 'user' in successRes && successRes.user.team.status).toBe(
      UNKNOWN_ENUM_VALUE
    );
  });

  it('gets the rotation captcha from the shared endpoint', async () => {
    await api.getCaptchaPic('test@test.com', 'register');
    expect(GET).toHaveBeenCalledWith({
      url: '/support/user/account/captcha/getImgCaptcha',
      params: { username: 'test@test.com', purpose: 'register' },
      config: { timeout: 90_000 }
    });
  });

  it('should get pre login info', async () => {
    await api.getPreLogin('test@test.com');
  });

  it('should sync members', async () => {
    await api.postSyncMembers();
    expect(POST).toHaveBeenCalledWith({ url: '/proApi/support/user/team/sync' });
  });

  it('should aggregate search members, orgs and groups and normalize member statuses and roles', async () => {
    vi.mocked(GET).mockResolvedValueOnce({
      members: [
        { tmbId: 'm1', memberName: 'Legacy', role: 'owner' },
        { tmbId: 'm2', memberName: 'Suspended', role: 'future_role', status: 'future_status' },
        { tmbId: 'm3', memberName: 'NullRole', role: null, status: TeamMemberStatusEnum.active }
      ],
      orgs: [],
      groups: []
    });
    const res = await api.getSearchMembersOrgsGroups('test', {
      members: true,
      orgs: true,
      groups: true
    });
    expect(GET).toHaveBeenCalledWith({
      url: '/proApi/support/user/team/searchMembersOrgsGroups',
      params: { searchKey: 'test', members: true, orgs: true, groups: true },
      config: { maxQuantity: 1 }
    });
    expect(res.members.map((item) => item.status)).toEqual(['active', 'unknown', 'active']);
    expect(res.members.map((item) => item.role)).toEqual(['owner', undefined, null]);

    vi.mocked(GET).mockResolvedValueOnce(null);
    await expect(api.getSearchMembersOrgsGroups('test')).rejects.toThrow(
      'common:core.chat.error.data_error'
    );
  });
});
