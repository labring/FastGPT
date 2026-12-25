import { describe, expect, it } from 'vitest';
import { resolveAdminEditPasswordAvailability } from '@/pageComponents/admin/users/components/useAdminPasswordAvailability';

const ssoPolicyOn = {
  enabled: true,
  disablePasswordForSsoUsers: true
};

describe('resolveAdminEditPasswordAvailability', () => {
  it('consumes authoritative backend passwordAvailability', () => {
    // 自建企微 SSO：策略开启时禁用并显示 sso 原因
    expect(
      resolveAdminEditPasswordAvailability({
        isSsoUser: true,
        passwordAvailability: 'sso',
        sso: ssoPolicyOn
      })
    ).toBe('sso');

    // 自建企微 SSO 在策略关闭时允许改密
    expect(
      resolveAdminEditPasswordAvailability({
        isSsoUser: true,
        passwordAvailability: 'available',
        sso: { enabled: true, disablePasswordForSsoUsers: false }
      })
    ).toBe('available');

    // 已绑定非 SSO 外部源：后端权威返回 available 时不应被误置灰
    expect(
      resolveAdminEditPasswordAvailability({
        isSsoUser: false,
        passwordAvailability: 'available',
        sso: ssoPolicyOn
      })
    ).toBe('available');

    // SaaS 企微账号（无论是否开启 SSO 策略）：均返回 wecom
    expect(
      resolveAdminEditPasswordAvailability({
        isSsoUser: false,
        passwordAvailability: 'wecom',
        sso: undefined
      })
    ).toBe('wecom');
  });

  it('falls back only to isSsoUser during rolling upgrade when passwordAvailability is omitted', () => {
    expect(
      resolveAdminEditPasswordAvailability({
        isSsoUser: true,
        sso: ssoPolicyOn
      })
    ).toBe('sso');

    expect(
      resolveAdminEditPasswordAvailability({
        isSsoUser: true,
        sso: { enabled: true, disablePasswordForSsoUsers: false }
      })
    ).toBe('available');

    expect(
      resolveAdminEditPasswordAvailability({
        isSsoUser: false,
        sso: ssoPolicyOn
      })
    ).toBe('available');

    expect(
      resolveAdminEditPasswordAvailability({
        isSsoUser: false,
        sso: undefined
      })
    ).toBe('available');
  });
});
