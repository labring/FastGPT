import { describe, expect, it } from 'vitest';
import { isSsoPasswordPolicyEnabled } from '@fastgpt/global/support/user/account/password/utils';

describe('isSsoPasswordPolicyEnabled', () => {
  it('uses client capabilities without requiring the server root address', () => {
    expect(isSsoPasswordPolicyEnabled({ enabled: true, disablePasswordForSsoUsers: true })).toBe(
      true
    );
    expect(isSsoPasswordPolicyEnabled({ enabled: false, disablePasswordForSsoUsers: true })).toBe(
      false
    );
    expect(isSsoPasswordPolicyEnabled({ enabled: true })).toBe(false);
  });
  it('requires both an SSO capability and an explicit switch', () => {
    expect(isSsoPasswordPolicyEnabled({ enabled: true, disablePasswordForSsoUsers: true })).toBe(
      true
    );
    expect(isSsoPasswordPolicyEnabled({ disablePasswordForSsoUsers: true })).toBe(false);
    expect(isSsoPasswordPolicyEnabled({ enabled: true })).toBe(false);
    expect(isSsoPasswordPolicyEnabled({})).toBe(false);
    expect(isSsoPasswordPolicyEnabled(undefined)).toBe(false);
  });
});
