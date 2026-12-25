import { describe, expect, it } from 'vitest';
import {
  isSsoExternalAccountType,
  resolveSsoExternalAccountType
} from '@fastgpt/global/support/user/account/externalAccount';

describe('externalAccount type helpers', () => {
  it('requires explicit non-empty SSO types and rejects missing, blank, or reserved non-SSO types', () => {
    expect(resolveSsoExternalAccountType(undefined)).toBeUndefined();
    expect(resolveSsoExternalAccountType(null)).toBeUndefined();
    expect(resolveSsoExternalAccountType('')).toBeUndefined();
    expect(resolveSsoExternalAccountType('   ')).toBeUndefined();
    expect(resolveSsoExternalAccountType('sso')).toBe('sso');
    expect(resolveSsoExternalAccountType(' sso ')).toBe('sso');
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
