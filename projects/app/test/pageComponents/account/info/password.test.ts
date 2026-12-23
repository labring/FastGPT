import { describe, expect, it } from 'vitest';
import {
  canManagePasswordFromAccountInfo,
  shouldCheckPasswordExpiration
} from '@/pageComponents/account/info/password';

describe('canManagePasswordFromAccountInfo', () => {
  it('exposes password management for root accounts', () => {
    expect(canManagePasswordFromAccountInfo({ username: 'root' })).toBe(true);
  });

  it('relies on backend passwordAvailable for wecom-prefixed usernames so self-hosted WeCom SSO users are not misclassified', () => {
    expect(
      canManagePasswordFromAccountInfo({
        username: 'wecom-user',
        passwordAvailable: false
      })
    ).toBe(false);
    expect(
      canManagePasswordFromAccountInfo({
        username: 'wecom-sso-user',
        passwordAvailable: true
      })
    ).toBe(true);
  });

  it('exposes password management for regular accounts', () => {
    expect(canManagePasswordFromAccountInfo({ username: 'member' })).toBe(true);
    expect(canManagePasswordFromAccountInfo({})).toBe(false);
  });

  it('hides password management only when password availability is explicitly false', () => {
    expect(
      canManagePasswordFromAccountInfo({
        username: 'sso-user',
        passwordAvailable: false
      })
    ).toBe(false);
    expect(
      canManagePasswordFromAccountInfo({
        username: 'legacy-user',
        passwordAvailable: undefined
      })
    ).toBe(true);
  });
});

describe('shouldCheckPasswordExpiration', () => {
  it('requires a loaded user and skips accounts whose password capability is disabled', () => {
    expect(shouldCheckPasswordExpiration({ userId: 'user-id' })).toBe(true);
    expect(shouldCheckPasswordExpiration({ userId: 'user-id', passwordAvailable: false })).toBe(
      false
    );
    expect(shouldCheckPasswordExpiration({ passwordAvailable: true })).toBe(false);
  });
});
