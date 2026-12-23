import { describe, expect, it } from 'vitest';
import { resolveAdminEditPasswordAvailability } from '@/pageComponents/admin/users/components/useAdminPasswordAvailability';

const ssoPolicyOn = {
  enabled: true,
  disablePasswordForSsoUsers: true
};

describe('resolveAdminEditPasswordAvailability', () => {
  it('consumes authoritative backend passwordAvailability ahead of username heuristics', () => {
    // 自建企微 SSO（wecom- 前缀但绑定 type='sso'）：策略开启时禁用并显示 sso 原因
    expect(
      resolveAdminEditPasswordAvailability({
        existingUsername: 'wecom-sso-1',
        watchedUsername: 'wecom-sso-1',
        isSsoUser: true,
        passwordAvailability: 'sso',
        sso: ssoPolicyOn
      })
    ).toBe('sso');

    // 自建企微 SSO 在策略关闭时允许改密（不能因 wecom- 前缀误判为 SaaS 企微）
    expect(
      resolveAdminEditPasswordAvailability({
        existingUsername: 'wecom-sso-1',
        watchedUsername: 'wecom-sso-1',
        isSsoUser: true,
        passwordAvailability: 'available',
        sso: { enabled: true, disablePasswordForSsoUsers: false }
      })
    ).toBe('available');

    // 已绑定非 SSO 外部源且带连字符的账号：后端权威返回 available 时不应被误置灰
    expect(
      resolveAdminEditPasswordAvailability({
        existingUsername: 'tenant-hyphens',
        watchedUsername: 'tenant-hyphens',
        isSsoUser: false,
        passwordAvailability: 'available',
        sso: ssoPolicyOn
      })
    ).toBe('available');

    // SaaS 企微账号（无论是否开启 SSO 策略、无论用户名是否带 wecom- 前缀）：均返回 wecom
    expect(
      resolveAdminEditPasswordAvailability({
        existingUsername: 'custom-wecom-user',
        watchedUsername: 'custom-wecom-user',
        isSsoUser: false,
        passwordAvailability: 'wecom',
        sso: undefined
      })
    ).toBe('wecom');
  });

  it('re-checks target username when admin renames an otherwise available user into a restricted namespace', () => {
    expect(
      resolveAdminEditPasswordAvailability({
        existingUsername: 'localuser',
        watchedUsername: 'tenant-renamed',
        isSsoUser: false,
        passwordAvailability: 'available',
        sso: ssoPolicyOn
      })
    ).toBe('sso');

    expect(
      resolveAdminEditPasswordAvailability({
        existingUsername: 'localuser',
        watchedUsername: 'wecom-renamed',
        isSsoUser: false,
        passwordAvailability: 'available',
        sso: undefined
      })
    ).toBe('wecom');
  });

  it('falls back cleanly to isSsoUser and wecom- prefix during rolling upgrade when passwordAvailability is omitted', () => {
    expect(
      resolveAdminEditPasswordAvailability({
        existingUsername: 'wecom-sso-legacy',
        watchedUsername: 'wecom-sso-legacy',
        isSsoUser: true,
        sso: ssoPolicyOn
      })
    ).toBe('sso');

    expect(
      resolveAdminEditPasswordAvailability({
        existingUsername: 'wecom-saas-legacy',
        watchedUsername: 'wecom-saas-legacy',
        isSsoUser: false,
        sso: undefined
      })
    ).toBe('wecom');

    expect(
      resolveAdminEditPasswordAvailability({
        existingUsername: 'tenant-hyphens',
        watchedUsername: 'tenant-hyphens',
        isSsoUser: false,
        sso: ssoPolicyOn
      })
    ).toBe('available');
  });
});
