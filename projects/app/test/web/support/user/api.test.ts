import { browserSession } from '@fastgpt/web/common/auth/session';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/web/support/user/api';
import { GET, POST } from '@/web/common/api/request';
import { VerificationCodeTypeEnum } from '@fastgpt/global/support/user/account/verification/constants';
import { OAuthEnum } from '@fastgpt/global/support/user/constant';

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

  it('should get token login', async () => {
    await api.getTokenLogin();
  });

  it('should oauth login', async () => {
    await api.oauthLogin({
      type: OAuthEnum.github,
      callbackUrl: 'https://fastgpt.example.com/login/provider',
      props: { code: 'code123' }
    });
  });

  it('should fast login', async () => {
    const params = {
      token: 'token123',
      code: 'code123'
    };
    await api.postFastLogin(params);
  });

  it('should find password', async () => {
    const data = {
      username: 'test@test.com',
      code: '123456',
      password: 'newpassword'
    };
    await api.postFindPassword(data);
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
  });

  it('should update contact', async () => {
    const data = {
      contact: 'test@test.com',
      verifyCode: '123456'
    };
    await api.updateContact(data);
  });

  it('should login', async () => {
    const data = {
      username: 'test@test.com',
      password: 'password123',
      code: '123456',
      language: 'zh-CN' as const
    };
    await api.postLogin(data);
  });

  it('should login by verification code without requiring optional language', async () => {
    const data = {
      username: 'test@test.com',
      code: '123456'
    };
    await api.postLoginByCode(data);
    expect(POST).toHaveBeenCalledWith({
      url: '/proApi/support/user/account/session/login/code',
      data
    });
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

  it('should get WX login result', async () => {
    const params = {
      code: 'code123'
    };
    await api.getWXLoginResult(params);
    expect(POST).toHaveBeenCalledWith({
      url: '/proApi/support/user/account/session/login/wx/getResult',
      data: params,
      config: { maxQuantity: 1 }
    });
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

  it('should aggregate search members, orgs and groups and normalize member statuses', async () => {
    vi.mocked(GET).mockResolvedValueOnce({
      members: [
        { tmbId: 'm1', memberName: 'Legacy' },
        { tmbId: 'm2', memberName: 'Suspended', status: 'future_status' }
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
    expect(res.members.map((item) => item.status)).toEqual(['active', 'unknown']);

    vi.mocked(GET).mockResolvedValueOnce(null);
    await expect(api.getSearchMembersOrgsGroups('test')).rejects.toThrow(
      'common:core.chat.error.data_error'
    );
  });
});
