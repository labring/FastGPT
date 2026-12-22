import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';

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
    requestMocks.GET.mockResolvedValue({ version: 'version-1' });
  });

  it('serializes outlink auth as one JSON query field', async () => {
    const outLinkAuthData = { shareId: 'share-id', outLinkUid: 'outlink-user' };

    await getUserModelCatalog({ version: 'version-1', outLinkAuthData });

    expect(requestMocks.GET).toHaveBeenCalledWith({
      url: '/core/ai/model/catalog',
      params: {
        version: 'version-1',
        outLinkAuthData: JSON.stringify(outLinkAuthData)
      },
      config: { deduplicate: true }
    });
  });

  it('forwards explicit creator expansion and normalizes unknown sourceMember status', async () => {
    requestMocks.GET.mockResolvedValueOnce({
      version: 'version-2',
      data: {
        models: [
          {
            modelId: 'm1',
            sourceMember: { name: 'Creator', avatar: null, status: 'future_status' }
          }
        ],
        providers: [],
        defaultModelIds: {}
      }
    });

    const result = await getUserModelCatalog({ includeSourceMember: true, orderBy: 'custom' });

    expect(requestMocks.GET).toHaveBeenCalledWith({
      url: '/core/ai/model/catalog',
      params: { includeSourceMember: true, orderBy: 'custom', outLinkAuthData: undefined },
      config: { deduplicate: true }
    });
    expect(result.data?.models[0]?.sourceMember?.status).toBe(UNKNOWN_ENUM_VALUE);
  });

  it('normalizes autoRerankStatus across missing, unknown, and valid values consistently with cache read', async () => {
    for (const [rawStatus, expected] of [
      [undefined, undefined],
      ['future_status', undefined],
      ['available', 'available'],
      ['unconfigured', 'unconfigured'],
      ['unauthorized', 'unauthorized']
    ] as const) {
      requestMocks.GET.mockResolvedValueOnce({
        version: 'version-status',
        data: {
          models: [],
          providers: [],
          defaultModelIds: {},
          ...(rawStatus !== undefined ? { autoRerankStatus: rawStatus } : {})
        }
      });

      const result = await getUserModelCatalog();
      expect(result.data?.autoRerankStatus).toBe(expected);
    }
  });
});
