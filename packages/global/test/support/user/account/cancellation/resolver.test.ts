import { describe, expect, it } from 'vitest';
import type { AccountCancellationVerificationCapabilities } from '@fastgpt/global/support/user/account/cancellation/type';
import {
  resolveAccountCancellationByBindings,
  resolveAccountCancellationByUsername
} from '@fastgpt/global/support/user/account/cancellation/resolver';

const capabilities: AccountCancellationVerificationCapabilities = {
  emailCode: true,
  phoneCode: true,
  wechat: true,
  oauth: {
    github: true,
    google: true,
    microsoft: true,
    wecom: true,
    sso: true
  }
};

describe('resolveAccountCancellationByUsername', () => {
  it('allows the shared non-password resolver result', () => {
    expect(
      resolveAccountCancellationByUsername({
        username: 'user@example.com',
        capabilities
      })
    ).toEqual({ status: 'supported', accountKind: 'email', method: 'code' });
  });

  it('turns the shared old-password fallback into an unsupported result', () => {
    expect(
      resolveAccountCancellationByUsername({
        username: 'local',
        capabilities
      })
    ).toEqual({
      status: 'unsupported',
      accountKind: 'local',
      unsupportedReason: 'password_verification_not_allowed'
    });
  });

  it.each(['  ', null])('preserves the shared empty-username result for %s', (username) => {
    expect(
      resolveAccountCancellationByUsername({
        username,
        capabilities
      })
    ).toEqual({
      status: 'unsupported',
      accountKind: 'invalid',
      unsupportedReason: 'empty_username'
    });
  });

  it('treats unbound prefixed usernames as local instead of inferring providers', () => {
    expect(
      resolveAccountCancellationByUsername({
        username: 'git-octocat',
        capabilities: {
          ...capabilities,
          oauth: { ...capabilities.oauth, github: false }
        }
      })
    ).toMatchObject({
      status: 'unsupported',
      accountKind: 'local',
      unsupportedReason: 'password_verification_not_allowed'
    });
  });
});

describe('resolveAccountCancellationByBindings', () => {
  it('routes wecom-saas strictly to oauth/wecom and wecom SSO strictly to oauth/sso', () => {
    expect(
      resolveAccountCancellationByBindings({
        externalAccountTypes: ['wecom-saas'],
        username: 'wecom-u1',
        capabilities
      })
    ).toEqual({ status: 'supported', accountKind: 'wecom', method: 'oauth/wecom' });

    expect(
      resolveAccountCancellationByBindings({
        externalAccountTypes: ['wecom'],
        username: 'wecom-u1',
        capabilities
      })
    ).toEqual({ status: 'supported', accountKind: 'sso', method: 'oauth/sso' });
  });

  it('rejects password fallback when bound provider is disabled', () => {
    expect(
      resolveAccountCancellationByBindings({
        externalAccountTypes: ['wecom-saas'],
        username: 'wecom-u1',
        capabilities: {
          ...capabilities,
          oauth: { ...capabilities.oauth, wecom: false }
        }
      })
    ).toEqual({
      status: 'unsupported',
      accountKind: 'wecom',
      unsupportedReason: 'password_verification_not_allowed'
    });
  });
});
