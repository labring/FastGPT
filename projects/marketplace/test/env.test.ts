import { afterEach, describe, expect, it, vi } from 'vitest';

const originalAuthToken = process.env.AUTH_TOKEN;
const originalCommunityAuthToken = process.env.COMMUNITY_AUTH_TOKEN;
const originalSyncIndex = process.env.SYNC_INDEX;

const importEnv = async () => {
  vi.resetModules();
  return import('../src/env');
};

describe('marketplace env', () => {
  afterEach(() => {
    vi.stubEnv('AUTH_TOKEN', originalAuthToken);
    vi.stubEnv('COMMUNITY_AUTH_TOKEN', originalCommunityAuthToken);
    vi.stubEnv('SYNC_INDEX', originalSyncIndex);
  });

  it.each([undefined, 'false', 'invalid'])('ignores retired SYNC_INDEX=%s', async (value) => {
    vi.stubEnv('SYNC_INDEX', value);
    const { marketplaceEnv } = await importEnv();
    expect('SYNC_INDEX' in marketplaceEnv).toBe(false);
  });

  it.each([undefined, '', '   ', '\t\n'])(
    'leaves AUTH_TOKEN and COMMUNITY_AUTH_TOKEN undefined when unset or whitespace (%j)',
    async (value) => {
      vi.stubEnv('AUTH_TOKEN', value);
      vi.stubEnv('COMMUNITY_AUTH_TOKEN', value);

      const { marketplaceEnv } = await importEnv();

      expect(marketplaceEnv.AUTH_TOKEN).toBeUndefined();
      expect(marketplaceEnv.COMMUNITY_AUTH_TOKEN).toBeUndefined();
    }
  );

  it('parses configured AUTH_TOKEN and COMMUNITY_AUTH_TOKEN', async () => {
    vi.stubEnv('AUTH_TOKEN', 'official-secret-token');
    vi.stubEnv('COMMUNITY_AUTH_TOKEN', 'community-token');

    const { marketplaceEnv } = await importEnv();

    expect(marketplaceEnv.AUTH_TOKEN).toBe('official-secret-token');
    expect(marketplaceEnv.COMMUNITY_AUTH_TOKEN).toBe('community-token');
  });
});
