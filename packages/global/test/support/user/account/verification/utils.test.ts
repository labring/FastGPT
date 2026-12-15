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
    ['', true, 'invalid'],
    ['   ', true, 'invalid'],
    ['user@example.com', true, 'email'],
    ['user-name@example-domain.com', true, 'email'],
    ['13800138000', true, 'phone'],
    ['wechat-openid', false, 'wechat'],
    ['git-octocat', false, 'github'],
    ['google-sub', false, 'google'],
    ['microsoft-id', false, 'microsoft'],
    ['wecom-id', false, 'wecom'],
    ['customer-user', true, 'sso'],
    ['customer-user-extra', true, 'sso'],
    ['customer-user', false, 'local'],
    ['Git-user', true, 'sso'],
    ['local', true, 'local'],
    ['-leading', true, 'local'],
    ['trailing-', true, 'local'],
    ['git-', true, 'local'],
    ['  customer-user  ', true, 'sso']
  ])('classifies %j with ssoConfigured=%s as %s', (username, ssoConfigured, accountKind) => {
    expect(resolveAccountKindByUsername({ username, ssoConfigured })).toBe(accountKind);
  });
});

describe('resolveAccountVerificationByUsername', () => {
  it.each([
    ['user@example.com', 'email', 'code'],
    ['13800138000', 'phone', 'code'],
    ['wechat-openid', 'wechat', 'wechat'],
    ['git-octocat', 'github', 'oauth/github'],
    ['google-user', 'google', 'oauth/google'],
    ['microsoft-user', 'microsoft', 'oauth/microsoft'],
    ['tenant-user', 'sso', 'oauth/sso']
  ] as const)('resolves %s to %s verification', (username, accountKind, method) => {
    expect(resolve({ username })).toEqual({
      status: 'supported',
      accountKind,
      method
    });
  });

  it('prefers SSO over the standalone WeCom provider', () => {
    expect(resolve({ username: 'wecom-user' })).toMatchObject({ method: 'oauth/sso' });
  });

  it('falls back to the standalone WeCom provider when SSO is unavailable', () => {
    expect(
      resolve({
        username: 'wecom-user',
        capabilities: { ...capabilities, oauth: { ...capabilities.oauth, sso: false } }
      })
    ).toMatchObject({ accountKind: 'wecom', method: 'oauth/wecom' });
  });

  it.each([
    ['local', capabilities],
    ['user@example.com', { ...capabilities, emailCode: false }],
    ['git-octocat', { ...capabilities, oauth: { ...capabilities.oauth, github: false } }]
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
  it('disambiguates wecom OAuth from wecom-prefixed SSO strictly by binding type', () => {
    expect(
      resolveAccountVerificationByBindings({
        externalAccountTypes: ['wecom'],
        username: 'wecom-user',
        capabilities,
        allowPasswordFallback: false
      })
    ).toEqual({
      status: 'supported',
      accountKind: 'wecom',
      method: 'oauth/wecom'
    });

    expect(
      resolveAccountVerificationByBindings({
        externalAccountTypes: ['sso'],
        username: 'wecom-user',
        capabilities,
        allowPasswordFallback: false
      })
    ).toEqual({
      status: 'supported',
      accountKind: 'sso',
      method: 'oauth/sso'
    });
  });

  it('does not fall back to username prefix when bound provider is disabled', () => {
    expect(
      resolveAccountVerificationByBindings({
        externalAccountTypes: ['wecom'],
        username: 'wecom-user',
        capabilities: { ...capabilities, oauth: { ...capabilities.oauth, wecom: false } },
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

  it('falls back to resolveAccountVerificationByUsername when externalAccountTypes is empty', () => {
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
  });

  it('ignores unknown and Object.prototype property names in externalAccountTypes', () => {
    expect(
      resolveAccountVerificationByBindings({
        externalAccountTypes: ['constructor', 'toString', 'valueOf', '__proto__', 'custom-idp'],
        username: 'custom-user',
        capabilities,
        allowPasswordFallback: false
      })
    ).toEqual({
      status: 'unsupported',
      accountKind: 'sso',
      unsupportedReason: 'no_available_verification_method'
    });

    expect(
      resolveAccountVerificationByBindings({
        externalAccountTypes: ['toString', 'constructor', 'github'],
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
