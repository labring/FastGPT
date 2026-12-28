import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';
import list from '@/pages/api/core/ai/model/channel/list';
import logs from '@/pages/api/core/ai/model/channel/logs';

vi.unmock('@fastgpt/service/common/http/entry');
vi.unmock('@fastgpt/service/common/response');
vi.unmock('@fastgpt/service/common/logger');

const upstream = vi.hoisted(() => ({
  channels: { list: vi.fn(async () => ({ channels: [], total: 0 })) },
  logs: { search: vi.fn(async () => ({ list: [], total: 0 })) }
}));
vi.mock('@/service/core/ai/model/auth', () => ({
  authModelScope: async () => ({ teamId: 'team', tmbId: 'member' })
}));
vi.mock('@fastgpt/service/core/ai/model/channel/association', () => ({
  getSystemAssociableModels: async () => []
}));
vi.mock('@fastgpt/service/core/ai/model/channel/resolve', () => ({
  resolveChannelObservabilityScope: async () => ({})
}));
vi.mock('@fastgpt/service/core/ai/model/channel/client', () => ({
  getAiproxyClientByGroupId: () => upstream
}));

describe('AIProxy channel pagination', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    {
      name: 'list',
      handler: list,
      request: upstream.channels.list,
      expected: { page: 3, perPage: 20 }
    },
    {
      name: 'logs',
      handler: logs,
      request: upstream.logs.search,
      expected: { pageNum: 3, pageSize: 20 }
    }
  ])('translates only whole pages for $name', async ({ name, handler, request, expected }) => {
    const run = async (offset: string) => {
      const { req, res } = createNextHttpContext({
        method: 'GET',
        url: `/api/core/ai/model/channel/${name}`,
        query: {
          channelType: 'system',
          startTimestamp: '1787500800000',
          endTimestamp: '1787500800100',
          offset,
          pageSize: '20'
        }
      });
      await handler(req, res);
      return res;
    };
    const invalid = await run('15');
    expect(invalid.statusCode).toBe(400);
    expect(request).not.toHaveBeenCalled();
    const valid = await run('40');
    expect(valid.statusCode).toBe(200);
    expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(expected));
  });
});
