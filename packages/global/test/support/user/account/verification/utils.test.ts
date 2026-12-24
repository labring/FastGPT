import { describe, expect, it } from 'vitest';
import type { AccountVerificationCapabilities } from '@fastgpt/global/support/user/account/verification/type';
import {
  resolveAccountKindByUsername,
  resolveAccountVerificationByBindings,
  resolveAccountVerificationByUsername
} from '@fastgpt/global/support/user/account/verification/utils';

const capabilities: AccountVerificationCapabilities = {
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

const resolve = ({
  username,
  capabilities: currentCapabilities = capabilities,
  oldPasswordAvailable = true
}: {
  username: string;
  capabilities?: AccountVerificationCapabilities;
  oldPasswordAvailable?: boolean;
}) =>
  resolveAccountVerificationByUsername({
    username,
    capabilities: currentCapabilities,
    allowPasswordFallback: true,
    oldPasswordAvailable
  });

describe('resolveAccountKindByUsername', () => {
  it.each([
    ['', 'invalid'],
    ['   ', 'invalid'],
    ['user@example.com', 'email'],
    ['user-name@example-domain.com', 'email'],
    ['13800138000', 'phone'],
    ['wechat-openid', 'local'],
    ['git-octocat', 'local'],
    ['google-sub', 'local'],
    ['microsoft-id', 'local'],
    ['wecom-id', 'local'],
    ['customer-user', 'local'],
    ['local', 'local']
  ])('classifies %j solely as email, phone, local, or invalid -> %s', (username, accountKind) => {
    expect(resolveAccountKindByUsername({ username })).toBe(accountKind);
  });
});

describe('resolveAccountVerificationByUsername', () => {
  it.each([
    ['user@example.com', 'email', 'code'],
    ['13800138000', 'phone', 'code']
  ] as const)('resolves %s to %s verification', (username, accountKind, method) => {
    expect(resolve({ username })).toEqual({
      status: 'supported',
      accountKind,
      method
    });
  });

  it.each([
    ['local', capabilities],
    ['tenant-user', capabilities],
    ['git-octocat', capabilities],
    ['user@example.com', { ...capabilities, emailCode: false }]
  ] as const)('falls back to password verification for %s', (username, currentCapabilities) => {
    expect(resolve({ username, capabilities: currentCapabilities })).toMatchObject({
      status: 'supported',
      method: 'oldPassword'
    });
  });

  it('does not expose old-password verification when no password is stored', () => {
    expect(resolve({ username: 'local', oldPasswordAvailable: false })).toEqual({
      status: 'unsupported',
      accountKind: 'local',
      unsupportedReason: 'no_available_verification_method'
    });
  });

  it('rejects an empty username', () => {
    expect(resolve({ username: '  ' })).toEqual({
      status: 'unsupported',
      accountKind: 'invalid',
      unsupportedReason: 'empty_username'
    });
  });
});

describe('resolveAccountVerificationByBindings', () => {
  it('routes wecom-saas strictly to oauth/wecom and wecom/dynamic SSO types to oauth/sso', () => {
    expect(
      resolveAccountVerificationByBindings({
        externalAccountTypes: ['wecom-saas'],
        username: 'wecom-user',
        capabilities,
        allowPasswordFallback: false
      })
    ).toEqual({
      status: 'supported',
      accountKind: 'wecom',
      method: 'oauth/wecom'
    });

    for (const ssoType of ['sso', 'wecom', 'feishu', 'dingtalk', 'ldap', 'custom-idp']) {
      expect(
        resolveAccountVerificationByBindings({
          externalAccountTypes: [ssoType],
          username: 'plain-user',
          capabilities,
          allowPasswordFallback: false
        })
      ).toEqual({
        status: 'supported',
        accountKind: 'sso',
        method: 'oauth/sso'
      });
    }
  });

  it('does not fall back to username prefix or oauth/sso when wecom-saas provider is disabled', () => {
    expect(
      resolveAccountVerificationByBindings({
        externalAccountTypes: ['wecom-saas'],
        username: 'wecom-user',
        capabilities: {
          ...capabilities,
          oauth: { ...capabilities.oauth, wecom: false }
        },
        allowPasswordFallback: false
      })
    ).toEqual({
      status: 'unsupported',
      accountKind: 'wecom',
      unsupportedReason: 'no_available_verification_method'
    });
  });

  it('falls back to oldPassword when allowed and stored password exists', () => {
    expect(
      resolveAccountVerificationByBindings({
        externalAccountTypes: ['github'],
        username: 'git-octocat',
        capabilities: { ...capabilities, oauth: { ...capabilities.oauth, github: false } },
        allowPasswordFallback: true,
        oldPasswordAvailable: true
      })
    ).toEqual({
      status: 'supported',
      accountKind: 'github',
      method: 'oldPassword'
    });
  });

  it('falls back to email/phone/local verification when externalAccountTypes is empty', () => {
    expect(
      resolveAccountVerificationByBindings({
        externalAccountTypes: [],
        username: 'user@example.com',
        capabilities,
        allowPasswordFallback: true,
        oldPasswordAvailable: true
      })
    ).toEqual({
      status: 'supported',
      accountKind: 'email',
      method: 'code'
    });

    expect(
      resolveAccountVerificationByBindings({
        externalAccountTypes: [],
        username: 'git-octocat',
        capabilities,
        allowPasswordFallback: false
      })
    ).toEqual({
      status: 'unsupported',
      accountKind: 'local',
      unsupportedReason: 'no_available_verification_method'
    });
  });

  it('maps unknown custom SSO types to oauth/sso while respecting non-SSO bindings', () => {
    expect(
      resolveAccountVerificationByBindings({
        externalAccountTypes: ['custom-idp'],
        username: 'custom-user',
        capabilities: { ...capabilities, oauth: { ...capabilities.oauth, sso: false } },
        allowPasswordFallback: false
      })
    ).toEqual({
      status: 'unsupported',
      accountKind: 'sso',
      unsupportedReason: 'no_available_verification_method'
    });

    expect(
      resolveAccountVerificationByBindings({
        externalAccountTypes: ['github'],
        username: 'custom-user',
        capabilities,
        allowPasswordFallback: false
      })
    ).toEqual({
      status: 'supported',
      accountKind: 'github',
      method: 'oauth/github'
    });
  });
});
