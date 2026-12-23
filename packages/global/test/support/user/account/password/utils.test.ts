import { describe, expect, it } from 'vitest';
import {
  isSsoExternalAccountType,
  resolveSsoExternalAccountType
} from '@fastgpt/global/support/user/account/externalAccount';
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

describe('externalAccount type helpers', () => {
  it('defaults blank or missing SSO types to sso and rejects reserved non-SSO types', () => {
    expect(resolveSsoExternalAccountType(undefined)).toBe('sso');
    expect(resolveSsoExternalAccountType(null)).toBe('sso');
    expect(resolveSsoExternalAccountType('   ')).toBe('sso');
    expect(resolveSsoExternalAccountType('feishu')).toBe('feishu');
    expect(resolveSsoExternalAccountType(' dingtalk ')).toBe('dingtalk');
    expect(resolveSsoExternalAccountType('wecom')).toBe('wecom');
    expect(resolveSsoExternalAccountType('ldap')).toBe('ldap');
    expect(resolveSsoExternalAccountType('wecom-saas')).toBeUndefined();
    expect(resolveSsoExternalAccountType('github')).toBeUndefined();
    expect(resolveSsoExternalAccountType('google')).toBeUndefined();
    expect(resolveSsoExternalAccountType('microsoft')).toBeUndefined();
    expect(resolveSsoExternalAccountType('wechat')).toBeUndefined();
    expect(resolveSsoExternalAccountType('x'.repeat(65))).toBeUndefined();
  });

  it('classifies SSO types dynamically and separates wecom-saas from self-hosted wecom SSO', () => {
    expect(isSsoExternalAccountType('sso')).toBe(true);
    expect(isSsoExternalAccountType('wecom')).toBe(true);
    expect(isSsoExternalAccountType('feishu')).toBe(true);
    expect(isSsoExternalAccountType('dingtalk')).toBe(true);
    expect(isSsoExternalAccountType('ldap')).toBe(true);
    expect(isSsoExternalAccountType('custom-idp')).toBe(true);
    expect(isSsoExternalAccountType('wecom-saas')).toBe(false);
    expect(isSsoExternalAccountType('github')).toBe(false);
    expect(isSsoExternalAccountType('wechat')).toBe(false);
  });
});
