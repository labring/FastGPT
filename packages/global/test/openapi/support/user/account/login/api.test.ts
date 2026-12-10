import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '../../../../../../common/zod/enum';
import { openAPIDocument } from '../../../../../../openapi/provider/devapi';
import { openAPIPaths } from '../../../../../../openapi/path';
import {
  FastLoginBodySchema,
  LoginByCodeBodySchema,
  LoginByPasswordBodySchema,
  LoginVerificationRequiredResponseSchema,
  LoginVerificationResolveResponseSchema,
  OpenAPIUserSchema,
  LoginSuccessResponseSchema,
  OauthLoginBodySchema,
  PreLoginQuerySchema,
  SsoGetAuthorizationURLBodySchema,
  WecomGetRedirectURLBodySchema,
  WxLoginBodySchema,
  WxLoginResultResponseSchema
} from '../../../../../../openapi/support/user/account/login/api';
import { RefreshSessionResponseSchema } from '../../../../../../openapi/support/user/account/session/api';
import { GetImgCaptchaQuerySchema } from '../../../../../../openapi/support/user/account/captcha/api';
import { UpdatePasswordByCodeBodySchema } from '../../../../../../openapi/support/user/account/password/api';
import {
  AccountEmailUsernameSchema,
  ExternalAuthStringSchema,
  ShortAuthStringSchema
} from '../../../../../../support/user/account/verification/type';

const captchaPath = '/support/user/account/captcha/getImgCaptcha';
const ssoAuthorizationPath = '/proApi/support/user/account/session/login/getAuthURL';
const wecomRedirectPath = '/proApi/support/user/account/session/login/wecom/getRedirectUrl';
const updatePasswordByCodePath = '/proApi/support/user/account/password/updateByCode';
const loginByCodePath = '/proApi/support/user/account/session/login/code';
const objectId = '68ad85a7463006c963799a05';
const objectIdLike = { toString: () => objectId };

describe('user account OpenAPI contracts', () => {
  it('registers the image captcha route in the generated Dev API document', () => {
    expect(openAPIPaths[captchaPath]).toBeDefined();
    expect(openAPIDocument.paths?.[captchaPath]).toBeDefined();
    expect(openAPIPaths['/proApi/support/user/account/captcha/getImgCaptcha']).toBeUndefined();
    expect(
      openAPIDocument.paths?.['/proApi/support/user/account/captcha/getImgCaptcha']
    ).toBeUndefined();
    expect(openAPIPaths['/api/support/user/account/captcha/getImgCaptcha']).toBeUndefined();
  });

  it('registers and validates the SSO authorization URL route', () => {
    expect(openAPIPaths[ssoAuthorizationPath]).toBeDefined();
    expect(openAPIDocument.paths?.[ssoAuthorizationPath]).toBeDefined();
    expect(
      SsoGetAuthorizationURLBodySchema.parse({
        redirectUri: 'https://fastgpt.example.com/login',
        isWecomWorkTerminal: false
      })
    ).toEqual({
      redirectUri: 'https://fastgpt.example.com/login',
      isWecomWorkTerminal: false
    });
    expect(() =>
      SsoGetAuthorizationURLBodySchema.parse({
        redirectUri: 'https://fastgpt.example.com/login'
      })
    ).toThrow();
  });

  it('registers the WeCom redirect URL route', () => {
    expect(openAPIPaths[wecomRedirectPath]).toBeDefined();
    expect(openAPIDocument.paths?.[wecomRedirectPath]?.post?.tags).toEqual(['用户账号']);
  });

  it('registers the password update-by-code route under the Pro API path', () => {
    expect(openAPIPaths[updatePasswordByCodePath]).toBeDefined();
    expect(openAPIDocument.paths?.[updatePasswordByCodePath]?.post).toBeDefined();
    expect(openAPIPaths['/support/user/account/password/updateByCode']).toBeUndefined();
  });

  it('registers and validates the verification-code login route under the Pro API path', () => {
    expect(openAPIPaths[loginByCodePath]).toBeDefined();
    expect(openAPIDocument.paths?.[loginByCodePath]?.post).toBeDefined();
    expect(
      LoginByCodeBodySchema.parse({
        username: '  user@example.com  ',
        code: ' 123456 '
      })
    ).toEqual({
      username: 'user@example.com',
      code: '123456',
      language: 'zh-CN'
    });
    expect(() =>
      LoginByCodeBodySchema.parse({
        username: 'plain-username',
        code: '123456'
      })
    ).toThrow();
    expect(() =>
      LoginByCodeBodySchema.parse({
        username: '13800138000',
        code: 'a'.repeat(101)
      })
    ).toThrow();
  });

  it('declares null while the WeChat QR login is waiting for a scan', () => {
    expect(WxLoginResultResponseSchema.parse(null)).toBeNull();
  });

  it('uses independent boundaries for short, external, and email authentication values', () => {
    const longExternalValue = 'a'.repeat(300);
    const longEmail = `${'a'.repeat(120)}@example.com`;

    expect(ShortAuthStringSchema.parse('  auth-value  ')).toBe('auth-value');
    expect(ShortAuthStringSchema.parse('a'.repeat(100))).toHaveLength(100);
    expect(() => ShortAuthStringSchema.parse('a'.repeat(101))).toThrow();
    expect(() => ShortAuthStringSchema.parse('   ')).toThrow();

    expect(ExternalAuthStringSchema.parse(longExternalValue)).toBe(longExternalValue);
    expect(() => ExternalAuthStringSchema.parse('   ')).toThrow();

    expect(AccountEmailUsernameSchema.parse(`  ${longEmail}  `)).toBe(longEmail);
    expect(() => AccountEmailUsernameSchema.parse(`${'a'.repeat(245)}@example.com`)).toThrow();
  });

  it('limits known short authentication material without truncating external values', () => {
    const longExternalValue = 'a'.repeat(300);
    const longEmail = `${'a'.repeat(120)}@example.com`;
    const tooLongShortValue = 'a'.repeat(101);

    expect(PreLoginQuerySchema.parse({ username: '  admin  ' })).toEqual({ username: 'admin' });
    expect(PreLoginQuerySchema.parse({ username: longEmail })).toEqual({ username: longEmail });
    expect(() =>
      LoginByPasswordBodySchema.parse({
        username: 'admin',
        password: tooLongShortValue,
        code: 'code'
      })
    ).toThrow();
    expect(GetImgCaptchaQuerySchema.parse({ username: longEmail, purpose: 'register' })).toEqual({
      username: longEmail,
      purpose: 'register'
    });
    expect(() =>
      UpdatePasswordByCodeBodySchema.parse({
        username: 'user@example.com',
        code: tooLongShortValue,
        password: 'password'
      })
    ).toThrow();
    expect(
      OauthLoginBodySchema.parse({
        type: 'github',
        callbackUrl: longExternalValue,
        props: { access_token: longExternalValue }
      })
    ).toMatchObject({ callbackUrl: longExternalValue, props: { access_token: longExternalValue } });
    expect(
      FastLoginBodySchema.parse({ token: longExternalValue, code: longExternalValue })
    ).toMatchObject({
      token: longExternalValue,
      code: longExternalValue
    });
    expect(() => WxLoginBodySchema.parse({ code: tooLongShortValue })).toThrow();
    expect(
      WecomGetRedirectURLBodySchema.parse({
        redirectUri: longExternalValue,
        state: 'state',
        isWecomWorkTerminal: false
      })
    ).toMatchObject({ redirectUri: longExternalValue });
    expect(() =>
      WecomGetRedirectURLBodySchema.parse({
        redirectUri: 'https://fastgpt.example.com',
        state: tooLongShortValue,
        isWecomWorkTerminal: false
      })
    ).toThrow();
  });

  it('strips a client-supplied team member ID from password reset input', () => {
    expect(
      UpdatePasswordByCodeBodySchema.parse({
        username: 'user@example.com',
        code: '123456',
        password: 'password',
        tmbId: 'another-user-team-member-id'
      })
    ).toEqual({
      username: 'user@example.com',
      code: '123456',
      password: 'password'
    });
  });

  it('does not apply request limits to authentication response strings', () => {
    const longToken = 't'.repeat(101);

    expect(
      LoginSuccessResponseSchema.parse({
        user: {
          _id: objectIdLike,
          username: 'user@example.com',
          avatar: '/icon/avatar.svg',
          timezone: 'Asia/Shanghai',
          hasPassword: true,
          status: 'active',
          team: {
            userId: objectIdLike,
            teamId: objectIdLike,
            teamName: 'FastGPT 团队',
            memberName: '普通成员',
            avatar: '/icon/avatar.svg',
            tmbId: objectIdLike,
            status: 'active',
            permission: {}
          },
          permission: {}
        },
        token: longToken,
        session: {
          sessionId: `${objectId}:device`,
          serverTime: 1762752000000,
          createdAt: 1762752000000,
          accessExpiresAt: 1762752900000,
          refreshExpiresAt: 1763356800000,
          absoluteExpiresAt: 1765344000000,
          generation: 1,
          contextVersion: 1
        }
      }).token
    ).toBe(longToken);
  });

  it('accepts user details when user and team notification contacts are null', () => {
    expect(
      OpenAPIUserSchema.parse({
        _id: objectIdLike,
        username: 'user@example.com',
        avatar: '/icon/avatar.svg',
        timezone: 'Asia/Shanghai',
        contact: null,
        hasPassword: true,
        status: 'active',
        team: {
          userId: objectIdLike,
          teamId: objectIdLike,
          teamName: 'FastGPT 团队',
          memberName: '普通成员',
          avatar: '/icon/avatar.svg',
          tmbId: objectIdLike,
          status: 'active',
          notificationAccount: null,
          permission: {}
        },
        permission: {}
      })
    ).toMatchObject({
      _id: objectId,
      contact: null,
      team: {
        notificationAccount: null
      }
    });
  });

  it('accepts user details whose legacy team role is absent', () => {
    expect(
      OpenAPIUserSchema.parse({
        _id: objectIdLike,
        username: 'user@example.com',
        avatar: '/icon/avatar.svg',
        timezone: 'Asia/Shanghai',
        hasPassword: true,
        status: 'active',
        team: {
          userId: objectIdLike,
          teamId: objectIdLike,
          teamName: 'FastGPT 团队',
          memberName: '普通成员',
          avatar: '/icon/avatar.svg',
          tmbId: objectIdLike,
          status: 'active',
          permission: {}
        },
        permission: {}
      })
    ).toMatchObject({
      _id: objectId,
      team: {
        tmbId: objectId,
        status: 'active'
      }
    });
  });

  it.each([
    { memberName: undefined, expected: 'Member' },
    { memberName: null, expected: 'Member' },
    { memberName: '', expected: '' },
    { memberName: '张三', expected: '张三' },
    { memberName: 'a'.repeat(21), expected: 'a'.repeat(21) }
  ])(
    'normalizes member name $memberName in user details and login responses',
    ({ memberName, expected }) => {
      const userDetails = {
        _id: objectIdLike,
        username: 'user@example.com',
        avatar: '/icon/avatar.svg',
        timezone: 'Asia/Shanghai',
        contact: null,
        hasPassword: true,
        status: 'active',
        team: {
          userId: objectIdLike,
          teamId: objectIdLike,
          teamName: 'FastGPT 团队',
          memberName,
          avatar: '/icon/avatar.svg',
          tmbId: objectIdLike,
          status: 'active',
          notificationAccount: null,
          permission: {}
        },
        permission: {}
      };

      expect(OpenAPIUserSchema.parse(userDetails).team.memberName).toBe(expected);
      const { user } = LoginSuccessResponseSchema.parse({
        user: userDetails,
        token: 'login-token',
        session: {
          sessionId: `${objectId}:device`,
          serverTime: 1762752000000,
          createdAt: 1762752000000,
          accessExpiresAt: 1762752900000,
          refreshExpiresAt: 1763356800000,
          absoluteExpiresAt: 1765344000000,
          generation: 1,
          contextVersion: 1
        }
      });
      expect(user.team.memberName).toBe(expected);
      expect(user.team.isSetMemberName).toBe(false);
    }
  );

  it('documents the normalized OAuth member name as a string', () => {
    const response =
      openAPIDocument.paths?.['/proApi/support/user/account/session/login/oauth']?.post
        ?.responses?.['200'];
    const memberNamePath = [
      'content',
      'application/json',
      'schema',
      'properties',
      'user',
      'properties',
      'team',
      'properties',
      'memberName'
    ];

    expect(response).toHaveProperty([...memberNamePath, 'type'], 'string');
    expect(response).toHaveProperty([...memberNamePath, 'default'], 'Member');
  });

  it('falls back unrecognized language preferences to en without blocking session recovery', () => {
    const baseUser = {
      _id: objectIdLike,
      username: 'user@example.com',
      avatar: '/icon/avatar.svg',
      timezone: 'Asia/Shanghai',
      hasPassword: true,
      status: 'active',
      team: {
        userId: objectIdLike,
        teamId: objectIdLike,
        teamName: 'FastGPT 团队',
        memberName: '普通成员',
        avatar: '/icon/avatar.svg',
        tmbId: objectIdLike,
        status: 'active',
        permission: {}
      },
      permission: {}
    };

    expect(OpenAPIUserSchema.parse({ ...baseUser, language: 'tr-TR' }).language).toBe('tr-TR');
    expect(OpenAPIUserSchema.parse({ ...baseUser, language: 'ja-JP' }).language).toBe('en');
    expect(OpenAPIUserSchema.parse({ ...baseUser, language: null }).language).toBe('en');
    expect(OpenAPIUserSchema.parse({ ...baseUser, language: '' }).language).toBe('en');
    expect(OpenAPIUserSchema.parse(baseUser).language).toBeUndefined();
    expect(
      LoginByPasswordBodySchema.parse({
        username: 'admin',
        password: 'a'.repeat(64),
        code: '123456'
      }).language
    ).toBe('zh-CN');
    expect(
      LoginByPasswordBodySchema.parse({
        username: 'admin',
        password: 'a'.repeat(64),
        code: '123456',
        language: 'ja-JP'
      }).language
    ).toBe('en');
  });

  it('degrades unknown read enums on login/user/session responses while keeping write/supported channels strict', () => {
    const baseUser = {
      _id: objectIdLike,
      username: 'user@example.com',
      avatar: '/icon/avatar.svg',
      timezone: 'Asia/Shanghai',
      hasPassword: true,
      status: 'future_status',
      tags: ['wecom', 'future_tag'],
      accountCancellation: {
        status: 'future_cancel_phase'
      },
      team: {
        userId: objectIdLike,
        teamId: objectIdLike,
        teamName: 'FastGPT 团队',
        memberName: '普通成员',
        avatar: '/icon/avatar.svg',
        tmbId: objectIdLike,
        status: 'active',
        accountCancellation: {
          status: 'future_cancel_phase'
        },
        permission: {}
      },
      permission: {}
    };

    const parsedUser = OpenAPIUserSchema.parse(baseUser);
    expect(parsedUser.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(parsedUser.tags).toEqual(['wecom']);
    expect(parsedUser.accountCancellation?.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(parsedUser.team.accountCancellation?.status).toBe(UNKNOWN_ENUM_VALUE);

    expect(
      LoginVerificationRequiredResponseSchema.parse({
        status: 'verificationRequired',
        challenge: 'challenge-token',
        method: 'code',
        channel: 'push',
        maskedTarget: 'u***@example.com',
        expiredAt: '2026-01-02T00:05:00.000Z'
      }).channel
    ).toBe(UNKNOWN_ENUM_VALUE);

    // 内部登录二次验证协议保持严格校验：未知 unsupported 载荷必须抛错，不能静默回退密码登录。
    expect(
      LoginVerificationResolveResponseSchema.safeParse({
        status: 'unsupported',
        accountKind: 'passkey',
        unsupportedReason: 'future_reason'
      }).success
    ).toBe(false);
    expect(
      LoginVerificationResolveResponseSchema.safeParse({
        status: 'supported',
        accountKind: 'push',
        method: 'code',
        channel: 'push',
        target: 'user@example.com'
      }).success
    ).toBe(false);

    expect(
      OauthLoginBodySchema.safeParse({
        type: 'unknown_provider',
        callbackUrl: 'https://fastgpt.example.com/login/provider',
        props: { code: '123' }
      }).success
    ).toBe(false);

    // 会话刷新状态保持严格校验，避免 CLI 接受未知刷新状态并覆写凭据。
    expect(
      RefreshSessionResponseSchema.safeParse({
        status: 'future_refresh_status',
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
      }).success
    ).toBe(false);
  });
});
