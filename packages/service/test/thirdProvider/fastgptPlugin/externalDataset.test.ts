import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listPlugins: vi.fn(),
  listRetainedPlugins: vi.fn(),
  getExternalDataset: vi.fn()
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/index', () => ({
  pluginClient: {
    listPlugins: mocks.listPlugins,
    getExternalDataset: mocks.getExternalDataset
  },
  withPluginClientLocale: async (_lang: unknown, fn: () => unknown) => fn()
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/lifecycle', () => ({
  listRetainedPlugins: mocks.listRetainedPlugins
}));

import { listExternalDatasetPlugins } from '@fastgpt/service/thirdProvider/fastgptPlugin/externalDataset';

describe('fastgptPlugin externalDataset isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
});
