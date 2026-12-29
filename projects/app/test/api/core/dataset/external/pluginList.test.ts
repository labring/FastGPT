import { describe, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';
import {
  GetExternalDatasetPluginListResponseSchema,
  ListRemoteExternalDatasetsBodySchema
} from '@fastgpt/global/openapi/core/dataset/external/api';
import { handler } from '@/pages/api/core/dataset/external/pluginList';
import { getExternalDatasetPlugins } from '@/web/core/dataset/api';

const mocks = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn() }));
vi.mock('@/service/middleware/entry', () => ({ NextAPI: (fn: unknown) => fn }));
vi.mock('@fastgpt/service/support/permission/user/auth', () => ({ authUserPer: vi.fn() }));
vi.mock('@fastgpt/service/core/dataset/externalDataset/plugins', () => ({
  listAvailableExternalDatasetPlugins: mocks.list
}));
vi.mock('@/web/common/api/request', () => ({ GET: mocks.get }));

const plugin = {
  pluginId: 'dify',
  version: '1.0.0',
  etag: '1',
  type: 'externalDataset',
  name: { en: 'Dify' },
  description: { en: 'External dataset' },
  icon: 'dify.svg',
  source: 'system',
  isLatestVersion: true,
  supportedEvents: ['search', 'getChunks']
};

describe('external dataset plugin read contracts', () => {
  it.each(['handler', 'web'])('keeps mixed-version plugins usable in the %s', async (side) => {
    const newer = {
      ...plugin,
      pluginId: 'newer',
      readmeUrls: { en: 'https://example.com/en', 'ko-KR': 'https://example.com/ko' },
      supportedEvents: ['search', 'futureAction', 'validate'],
      meta: { provider: 'newer', futureOption: true }
    };
    const { req } = createNextHttpContext({
      method: 'GET',
      url: '/api/core/dataset/external/pluginList'
    });
    const list = [plugin, newer];
    mocks.list.mockResolvedValue(list);
    mocks.get.mockResolvedValue(list);
    const result = await (side === 'handler' ? handler(req) : getExternalDatasetPlugins());

    expect(result.map((item) => item.pluginId)).toEqual(['dify', 'newer']);
    expect(result[0].supportedEvents).toEqual(['search', 'getChunks']);
    expect(result[1].supportedEvents).toEqual(['search', 'unknown', 'validate']);
    expect(result[1].readmeUrls).toEqual({ en: 'https://example.com/en' });
    expect(result[1].meta?.provider).toBe('newer');
    expect(result[1].meta).not.toHaveProperty('futureOption');
  });

  it('rejects invalid URLs for known plugin documentation languages', () => {
    expect(
      GetExternalDatasetPluginListResponseSchema.safeParse([
        { ...plugin, readmeUrls: { 'zh-CN': 'not-a-url' } }
      ]).success
    ).toBe(false);
  });

  it('defaults omitted events to search but never grants search to unknown events', () => {
    const parse = (supportedEvents?: string[]) =>
      GetExternalDatasetPluginListResponseSchema.safeParse([{ ...plugin, supportedEvents }]);
    expect(parse().data?.[0].supportedEvents).toEqual(['search']);
    expect(parse(['futureAction']).success).toBe(false);
  });

  it('strips future list options while enforcing the existing page size limit', () => {
    const parse = (pageSize: number) =>
      ListRemoteExternalDatasetsBodySchema.safeParse({
        pluginId: 'dify',
        input: { pageSize, futureOption: true }
      });
    expect(parse(100).data?.input).toEqual({ pageSize: 100 });
    expect(parse(101).success).toBe(false);
  });
});
