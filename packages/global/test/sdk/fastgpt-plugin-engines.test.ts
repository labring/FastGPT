import { describe, expect, it } from 'vitest';
import {
  isPluginServerVersionCompatible,
  isValidPluginServerVersionRange,
  normalizePluginServerVersion,
  PluginEnginesSchema
} from '@fastgpt/global/sdk/fastgpt-plugin-engines';

describe('fastgpt-plugin-engines', () => {
  it('validates PluginEnginesSchema', () => {
    expect(PluginEnginesSchema.parse({})).toEqual({});
    expect(PluginEnginesSchema.parse({ pluginServer: '  >=1.4.0  ' })).toEqual({
      pluginServer: '>=1.4.0'
    });
    expect(() => PluginEnginesSchema.parse({ pluginServer: '   ' })).toThrow();
  });

  it('normalizes valid semver strings and rejects invalid ones', () => {
    expect(normalizePluginServerVersion('1.4.0')).toBe('1.4.0');
    expect(normalizePluginServerVersion('v1.4.0')).toBe('1.4.0');
    expect(normalizePluginServerVersion(' V1.4.0-beta1 ')).toBe('1.4.0-beta1');
    expect(normalizePluginServerVersion('1.4.0-beta.2+build.9')).toBe('1.4.0-beta.2');
    expect(normalizePluginServerVersion(undefined)).toBeUndefined();
    expect(normalizePluginServerVersion('')).toBeUndefined();
    expect(normalizePluginServerVersion('*')).toBeUndefined();
    expect(normalizePluginServerVersion('1.4')).toBeUndefined();
    expect(normalizePluginServerVersion('vv1.4.0')).toBeUndefined();
  });

  it('validates ranges including comparators, caret, tilde, hyphen, OR', () => {
    expect(isValidPluginServerVersionRange('>=1.4.0')).toBe(true);
    expect(isValidPluginServerVersionRange('>=1.4.0 <2.0.0')).toBe(true);
    expect(isValidPluginServerVersionRange('^1.4.0')).toBe(true);
    expect(isValidPluginServerVersionRange('~1.4.0')).toBe(true);
    expect(isValidPluginServerVersionRange('1.4.0 - 1.6.0')).toBe(true);
    expect(isValidPluginServerVersionRange('>=1.4.0 || >=2.0.0')).toBe(true);
    expect(isValidPluginServerVersionRange('>=1.4.0-beta.2')).toBe(true);
    expect(isValidPluginServerVersionRange('')).toBe(false);
    expect(isValidPluginServerVersionRange('not-a-range')).toBe(false);
  });

  it('matches versions with prerelease relaxation and explicit prerelease strictness', () => {
    expect(
      isPluginServerVersionCompatible({ serverVersion: undefined, range: undefined })
    ).toBe(true);
    expect(
      isPluginServerVersionCompatible({ serverVersion: undefined, range: '>=1.4.0' })
    ).toBe(false);
    expect(isPluginServerVersionCompatible({ serverVersion: '1.3.2', range: '>=1.4.0' })).toBe(
      false
    );
    expect(isPluginServerVersionCompatible({ serverVersion: 'v1.4.0', range: '>=1.4.0' })).toBe(
      true
    );
    expect(
      isPluginServerVersionCompatible({ serverVersion: '1.4.0-beta1', range: '>=1.4.0' })
    ).toBe(true);
    expect(
      isPluginServerVersionCompatible({ serverVersion: '1.4.0-beta1', range: '>=1.4.0 <2.0.0' })
    ).toBe(true);
    expect(
      isPluginServerVersionCompatible({ serverVersion: '1.3.9-beta1', range: '>=1.4.0' })
    ).toBe(false);
    expect(
      isPluginServerVersionCompatible({ serverVersion: '2.0.0-beta1', range: '>=1.4.0 <2.0.0' })
    ).toBe(false);
    expect(
      isPluginServerVersionCompatible({ serverVersion: '1.4.0-beta.1', range: '>=1.4.0-beta.2' })
    ).toBe(false);
    expect(
      isPluginServerVersionCompatible({ serverVersion: '1.4.0-beta.2', range: '>=1.4.0-beta.2' })
    ).toBe(true);
    expect(
      isPluginServerVersionCompatible({ serverVersion: '1.4.0', range: '>=1.4.0-beta.2' })
    ).toBe(true);
    expect(
      isPluginServerVersionCompatible({ serverVersion: '1.5.0-alpha.1', range: '>=1.4.0-beta.2' })
    ).toBe(true);
    expect(isPluginServerVersionCompatible({ serverVersion: '1.9.9', range: '^1.4.0' })).toBe(
      true
    );
    expect(isPluginServerVersionCompatible({ serverVersion: '2.0.0', range: '^1.4.0' })).toBe(
      false
    );
    expect(isPluginServerVersionCompatible({ serverVersion: '1.4.5', range: '~1.4.0' })).toBe(
      true
    );
    expect(isPluginServerVersionCompatible({ serverVersion: '1.5.0', range: '~1.4.0' })).toBe(
      false
    );
  });
});
