import { beforeEach, describe, expect, it, vi } from 'vitest';

const requestMocks = vi.hoisted(() => ({ GET: vi.fn() }));

vi.mock('@/web/common/api/request', () => ({
  GET: requestMocks.GET,
  POST: vi.fn(),
  PUT: vi.fn(),
  DELETE: vi.fn()
}));

import { getUserModelCatalog } from '@/web/core/ai/model/catalogApi';

describe('getUserModelCatalog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('serializes outlink auth as one JSON query field', () => {
    const outLinkAuthData = { shareId: 'share-id', outLinkUid: 'outlink-user' };

    getUserModelCatalog({ version: 'version-1', outLinkAuthData });

    expect(requestMocks.GET).toHaveBeenCalledWith({
      url: '/core/ai/model/catalog',
      params: {
        version: 'version-1',
        outLinkAuthData: JSON.stringify(outLinkAuthData)
      },
      config: { deduplicate: true }
    });
  });

  it('forwards explicit creator expansion for member display requests', () => {
    getUserModelCatalog({ includeSourceMember: true, orderBy: 'custom' });

    expect(requestMocks.GET).toHaveBeenCalledWith({
      url: '/core/ai/model/catalog',
      params: { includeSourceMember: true, orderBy: 'custom', outLinkAuthData: undefined },
      config: { deduplicate: true }
    });
  });
});
