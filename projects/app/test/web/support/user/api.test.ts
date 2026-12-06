import { browserSession } from '@fastgpt/web/common/auth/session';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/web/support/user/api';
import { GET, POST } from '@/web/common/api/request';
import { VerificationCodeTypeEnum } from '@fastgpt/global/support/user/account/verification/constants';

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
    [VerificationCodeTypeEnum.login, 'login'],
    [VerificationCodeTypeEnum.findPassword, 'forgetPassword'],
    [VerificationCodeTypeEnum.bindNotification, 'bindNotification']
  ] as const)('should send %s auth code through the shared endpoint', async (type, purpose) => {
    const data = {
      username: 'test@test.com',
      type,
      purpose,
      captcha: 'captcha123',
      lang: 'zh-CN'
    };
    await api.sendAuthCode(data);
    expect(POST).toHaveBeenCalledWith({
      url: '/proApi/support/user/inform/sendAuthCode',
      data
    });
  });

  it('keeps the original logout context while a newer login completes during refresh', async () => {
    const now = Date.now();
    const session = {
      sessionId: 'user:old-device',
      serverTime: now,
      createdAt: now,
      accessExpiresAt: now + 900_000,
      refreshExpiresAt: now + 604_800_000,
      absoluteExpiresAt: now + 2_592_000_000,
      generation: 1,
      contextVersion: 1
    };
    browserSession.observe(session, { login: true });
    browserSession.stop();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = vi.spyOn(browserSession, 'waitForRefresh').mockReturnValue(pending);
    try {
      const logout = api.loginOut();
      browserSession.observe({ ...session, sessionId: 'user:new-device' }, { login: true });
      release();
      await logout;
      expect(POST).toHaveBeenCalledWith({
        url: '/support/user/account/session/logout',
        data: {},
        config: {
          headers: { 'x-fastgpt-session-context': 'user:old-device.1' }
        }
      });
    } finally {
      waiting.mockRestore();
      browserSession.observe(null, { login: true });
    }
  });

  it('should get token login', async () => {
    await api.getTokenLogin();
  });

  it('should oauth login', async () => {
    await api.oauthLogin({
      type: 'github',
      callbackUrl: 'https://fastgpt.example.com/login/provider',
      props: { code: 'code123' }
    });
  });

  it('should fast login', async () => {
    const params = {
      token: 'token123'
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
      password: 'password123'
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
      url: '/proApi/support/user/account/login/code',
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
      url: '/proApi/support/user/account/login/wx/getResult',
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

  it('should aggregate search members, orgs and groups', async () => {
    await api.getSearchMembersOrgsGroups('test', {
      members: true,
      orgs: true,
      groups: true
    });
    expect(GET).toHaveBeenCalledWith({
      url: '/proApi/support/user/team/searchMembersOrgsGroups',
      params: { searchKey: 'test', members: true, orgs: true, groups: true },
      config: { maxQuantity: 1 }
    });
  });

  it('should export members', async () => {
    await api.ExportMembers();
  });
});
