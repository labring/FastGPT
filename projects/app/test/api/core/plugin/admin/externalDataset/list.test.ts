import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';

const mocks = vi.hoisted(() => ({
  authSystemAdmin: vi.fn(),
  listExternalDatasetPlugins: vi.fn(),
  getExternalDatasetPluginOrder: vi.fn(),
  sortExternalDatasetPlugins: vi.fn(),
  countExternalDatasetsByPluginId: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (fn: unknown) => fn
}));

vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authSystemAdmin: mocks.authSystemAdmin
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/externalDataset', () => ({
  listExternalDatasetPlugins: mocks.listExternalDatasetPlugins
}));

vi.mock('@fastgpt/service/core/dataset/externalDataset/service', () => ({
  countExternalDatasetsByPluginId: mocks.countExternalDatasetsByPluginId,
  getExternalDatasetPluginOrder: mocks.getExternalDatasetPluginOrder,
  sortExternalDatasetPlugins: mocks.sortExternalDatasetPlugins
}));

import { handler as listHandler } from '@/pages/api/core/plugin/admin/externalDataset/list';

describe('admin externalDataset list API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSystemAdmin.mockResolvedValue({
      teamId: '507f1f77bcf86cd799439001',
      tmbId: '507f1f77bcf86cd799439002',
      userId: '507f1f77bcf86cd799439003'
    });
    mocks.getExternalDatasetPluginOrder.mockResolvedValue(['dify-dataset', 'ragflow-dataset']);
    mocks.sortExternalDatasetPlugins.mockImplementation((plugins: unknown[]) => plugins);
    mocks.countExternalDatasetsByPluginId.mockResolvedValue(2);
  });

  it('returns version and etag for installed external dataset plugins', async () => {
    mocks.listExternalDatasetPlugins.mockResolvedValue([
      {
        pluginId: 'dify-dataset',
        version: '1.0.0',
        etag: 'sha256:dify-etag-v1',
        name: { en: 'Dify KB', 'zh-CN': 'Dify 知识库' },
        description: { en: 'Dify adapter', 'zh-CN': 'Dify 适配器' },
        icon: 'https://example.com/dify.svg',
        installationStatus: 'active'
      },
      {
        pluginId: 'ragflow-dataset',
        version: '1.0.0',
        name: { en: 'RAGFlow KB', 'zh-CN': 'RAGFlow 知识库' },
        installationStatus: 'disabled'
      }
    ]);

    const { req } = createNextHttpContext({
      method: 'GET',
      headers: { 'accept-language': 'zh-CN' }
    });

    const result = await listHandler(req);

    expect(result).toEqual([
      {
        pluginId: 'dify-dataset',
        version: '1.0.0',
        etag: 'sha256:dify-etag-v1',
        name: { en: 'Dify KB', 'zh-CN': 'Dify 知识库' },
        description: { en: 'Dify adapter', 'zh-CN': 'Dify 适配器' },
        avatar: 'https://example.com/dify.svg',
        installationStatus: 'active',
        referencedDatasetCount: 2
      },
      {
        pluginId: 'ragflow-dataset',
        version: '1.0.0',
        etag: undefined,
        name: { en: 'RAGFlow KB', 'zh-CN': 'RAGFlow 知识库' },
        description: undefined,
        avatar: undefined,
        installationStatus: 'disabled',
        referencedDatasetCount: 2
      }
    ]);
  });
});
