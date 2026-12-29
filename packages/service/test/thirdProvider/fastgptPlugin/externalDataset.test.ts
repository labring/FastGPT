import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginPermissionReadSchema } from '@fastgpt/global/core/plugin/type';
import {
  GetExternalDatasetPluginListResponseSchema,
  ListRemoteExternalDatasetsBodySchema,
  ListRemoteExternalDatasetsResponseSchema
} from '@fastgpt/global/openapi/core/dataset/external/api';
import {
  ExternalDatasetDetailSchema,
  ExternalDatasetEventNameSchema,
  ExternalDatasetListDatasetsInputSchema,
  ExternalDatasetListDatasetsResultSchema,
  PluginPermissionEnumSchema
} from '@fastgpt/global/sdk/fastgpt-plugin';

const mocks = vi.hoisted(() => ({
  listPlugins: vi.fn(),
  listRetainedPlugins: vi.fn(),
  getExternalDataset: vi.fn(),
  getExternalDatasetChunks: vi.fn()
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/index', () => ({
  pluginClient: {
    listPlugins: mocks.listPlugins,
    getExternalDataset: mocks.getExternalDataset,
    getExternalDatasetChunks: mocks.getExternalDatasetChunks
  },
  withPluginClientLocale: async (_lang: unknown, fn: () => unknown) => fn()
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/lifecycle', () => ({
  listRetainedPlugins: mocks.listRetainedPlugins
}));

import {
  getExternalDatasetChunks,
  listExternalDatasetPlugins
} from '@fastgpt/service/thirdProvider/fastgptPlugin/externalDataset';

describe('fastgptPlugin externalDataset isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('preserves the SDK detail, permissions and remote dataset contract in browser DTOs', () => {
    const permission = PluginPermissionEnumSchema.unwrap().options;
    expect(PluginPermissionReadSchema.unwrap().options).toEqual(permission);
    const detail = ExternalDatasetDetailSchema.parse({
      pluginId: 'dify',
      source: 'system',
      type: 'externalDataset',
      isLatestVersion: true,
      version: '1.0.0',
      etag: 'etag',
      name: 'Dify',
      description: 'Dataset',
      icon: 'dify.svg',
      supportedEvents: ExternalDatasetEventNameSchema.options,
      permission,
      meta: { provider: 'dify', docUrl: 'https://example.com' },
      secretSchema: { required: ['apiKey'] },
      inputSchema: { type: 'object' }
    });
    expect(GetExternalDatasetPluginListResponseSchema.parse([detail])).toEqual([detail]);

    const api = ListRemoteExternalDatasetsBodySchema.shape.input.unwrap();
    for (const pageSize of [0, 1, 100, 101]) {
      const input = { page: 1, keyword: 'news', pageSize };
      const sdk = ExternalDatasetListDatasetsInputSchema.safeParse(input);
      const read = api.safeParse(input);
      expect(read.success).toBe(sdk.success);
      if (sdk.success) expect(read.data).toEqual(sdk.data);
    }
    const result = ExternalDatasetListDatasetsResultSchema.parse({
      datasets: [{ id: '1', name: 'News', description: 'News feed' }],
      hasMore: true
    });
    expect(ListRemoteExternalDatasetsResponseSchema.parse(result)).toEqual(result);
  });

  it('requests only externalDataset plugins and filters out tool/moderation entries', async () => {
    mocks.listPlugins.mockResolvedValue([
      { pluginId: 'dify', type: 'externalDataset', version: '1.0.0' },
      { pluginId: 'google', type: 'tool', version: '1.0.0' },
      { pluginId: 'guard', type: 'moderation', version: '1.0.0' }
    ]);

    const res = await listExternalDatasetPlugins();
    expect(mocks.listPlugins).toHaveBeenCalledWith({ types: ['externalDataset'] });
    expect(res.map((p) => p.pluginId)).toEqual(['dify']);
  });

  it('filters retained plugins to externalDataset when includeDisabled is true', async () => {
    mocks.listRetainedPlugins.mockResolvedValue([
      { pluginId: 'dify', type: 'externalDataset', status: 'disabled' },
      { pluginId: 'tool-a', type: 'tool', status: 'disabled' }
    ]);

    const res = await listExternalDatasetPlugins({ includeDisabled: true });
    expect(mocks.listRetainedPlugins).toHaveBeenCalledTimes(1);
    expect(res.map((p) => p.pluginId)).toEqual(['dify']);
  });

  it('forwards a batch to the SDK with the caller abort signal', async () => {
    const { signal } = new AbortController();
    const items = [{ documentId: 'd1', chunkId: 'c1' }, { chunkId: 'c2' }];
    const result = {
      items: [
        { ...items[0], status: 'ok', content: 'hello' },
        { ...items[1], status: 'error' }
      ]
    };
    mocks.getExternalDatasetChunks.mockResolvedValue(result);
    const input = {
      pluginId: 'dify',
      input: { items },
      systemVar: {
        app: { id: 't1', name: 'n' },
        chat: { chatId: 'c', uid: 'u' },
        invokeToken: '',
        time: ''
      }
    };
    await expect(getExternalDatasetChunks(input, { signal })).resolves.toEqual(result);
    expect(mocks.getExternalDatasetChunks).toHaveBeenCalledWith(input, { signal });
  });
});
