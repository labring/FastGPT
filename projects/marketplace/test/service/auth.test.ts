import { afterEach, describe, expect, it, vi } from 'vitest';

const originalAuthToken = process.env.AUTH_TOKEN;
const originalCommunityAuthToken = process.env.COMMUNITY_AUTH_TOKEN;

const importAuth = async () => {
  vi.resetModules();
  return import('../../src/service/auth');
};

describe('marketplace auth service', () => {
  afterEach(() => {
    vi.stubEnv('AUTH_TOKEN', originalAuthToken);
    vi.stubEnv('COMMUNITY_AUTH_TOKEN', originalCommunityAuthToken);
  });

  it.each([undefined, '', '   '])(
    'fails closed when AUTH_TOKEN and COMMUNITY_AUTH_TOKEN are unset or whitespace (%j)',
    async (value) => {
      vi.stubEnv('AUTH_TOKEN', value);
      vi.stubEnv('COMMUNITY_AUTH_TOKEN', value);

      const { AUTH_TOKEN, authenticateSubmitToken, isOfficialToken } = await importAuth();

      expect(AUTH_TOKEN).toBeUndefined();
      expect(isOfficialToken(undefined)).toBe(false);
      expect(isOfficialToken('')).toBe(false);
      expect(isOfficialToken('Bearer    ')).toBe(false);
      expect(isOfficialToken('Bearer marketplace-token')).toBe(false);
      expect(authenticateSubmitToken('Bearer marketplace-token')).toBeNull();
    }
  );

  it('validates official token with case-insensitive Bearer or bare header and rejects mismatched tokens', async () => {
    vi.stubEnv('AUTH_TOKEN', 'super-secret-official-token');
    vi.stubEnv('COMMUNITY_AUTH_TOKEN', 'community-secret');

    const { authenticateSubmitToken, isOfficialToken } = await importAuth();

    expect(isOfficialToken('Bearer super-secret-official-token')).toBe(true);
    expect(isOfficialToken('bearer super-secret-official-token')).toBe(true);
    expect(isOfficialToken('BEARER super-secret-official-token')).toBe(true);
    expect(isOfficialToken('super-secret-official-token')).toBe(true);
    expect(isOfficialToken(['Bearer super-secret-official-token', 'Bearer other'])).toBe(true);

    // Different lengths and wrong tokens must fail cleanly without throwing
    expect(isOfficialToken('Bearer short')).toBe(false);
    expect(isOfficialToken('Bearer super-secret-official-token-extra')).toBe(false);
    expect(isOfficialToken('Bearer community-secret')).toBe(false);
    expect(isOfficialToken(undefined)).toBe(false);

    expect(authenticateSubmitToken('Bearer super-secret-official-token')).toEqual({
      source: 'official'
    });
    expect(authenticateSubmitToken('Bearer community-secret')).toEqual({
      source: 'community'
    });
    expect(authenticateSubmitToken('Bearer wrong')).toBeNull();
  });
});
