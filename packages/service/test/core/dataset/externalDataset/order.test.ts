import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SystemInstanceConfigRepository } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo.type';
import { ExternalDatasetPluginsConfigSchema } from '@fastgpt/global/common/system/config/scopes';
import { UpdateExternalDatasetPluginOrderBodySchema } from '@fastgpt/global/openapi/core/plugin/admin/externalDataset/api';

const systemConfigOverrides = vi.hoisted((): Partial<SystemInstanceConfigRepository> => ({}));

const mocks = vi.hoisted(() => ({
  savedOrder: [] as string[],
  listExternalDatasetPlugins: vi.fn(),
  getExternalDatasetPluginDetail: vi.fn()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'SystemInstanceConfigRepository',
    overrides: systemConfigOverrides
  });
});

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/externalDataset', () => ({
  listExternalDatasetPlugins: mocks.listExternalDatasetPlugins,
  getExternalDatasetPluginDetail: mocks.getExternalDatasetPluginDetail
}));

import {
  getExternalDatasetPluginOrder,
  listAvailableExternalDatasetPlugins,
  saveExternalDatasetPluginOrder,
  sortExternalDatasetPlugins
} from '@fastgpt/service/core/dataset/externalDataset/plugins';

describe('externalDataset plugin ordering', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.savedOrder = [];
    systemConfigOverrides.findOverridesByDomain = vi.fn<
      SystemInstanceConfigRepository['findOverridesByDomain']
    >(async () => ({
      _id: 'cfg-external-dataset-plugins',
      domain: 'externalDatasetPlugins',
      overrides: { pluginOrder: [...mocks.savedOrder] },
      revision: 1
    }));
    systemConfigOverrides.upsertDomainOverrides = vi.fn<
      SystemInstanceConfigRepository['upsertDomainOverrides']
    >(async ({ data }) => {
      const next = (data.overrides as { pluginOrder?: string[] }).pluginOrder ?? [];
      mocks.savedOrder = [...next];
      return {
        _id: 'cfg-external-dataset-plugins',
        domain: 'externalDatasetPlugins',
        schemaVersion: 1,
        overrides: { pluginOrder: [...mocks.savedOrder] },
        explicitDefaultPaths: [],
        revision: 1,
        updatedAt: new Date(0)
      };
    });
  });

  afterEach(() => {
    delete systemConfigOverrides.findOverridesByDomain;
    delete systemConfigOverrides.upsertDomainOverrides;
  });

  it('sorts plugins by saved order and keeps newly installed plugins after in original order', () => {
    const plugins = [
      { pluginId: 'custom-http-dataset', name: 'HTTP' },
      { pluginId: 'dify-dataset', name: 'Dify' },
      { pluginId: 'maxkb-dataset', name: 'MaxKB' },
      { pluginId: 'ragflow-dataset', name: 'RAGFlow' }
    ];
    const snapshot = [...plugins];

    const sorted = sortExternalDatasetPlugins(plugins, [
      'ragflow-dataset',
      'dify-dataset',
      'uninstalled-plugin',
      'dify-dataset'
    ]);

    expect(sorted.map((item) => item.pluginId)).toEqual([
      'ragflow-dataset',
      'dify-dataset',
      'custom-http-dataset',
      'maxkb-dataset'
    ]);
    // Pure helper must not mutate caller input
    expect(plugins).toEqual(snapshot);
  });

  it('returns a shallow copy preserving original order when saved order is empty or blank', () => {
    const plugins = [{ pluginId: 'dify-dataset' }, { pluginId: 'ragflow-dataset' }];

    const sortedEmpty = sortExternalDatasetPlugins(plugins, []);
    const sortedBlank = sortExternalDatasetPlugins(plugins, ['   ', '']);

    expect(sortedEmpty).toEqual(plugins);
    expect(sortedEmpty).not.toBe(plugins);
    expect(sortedBlank).toEqual(plugins);
  });

  it('normalizes legacy translations and tags without rejecting newer event and meta fields', async () => {
    mocks.listExternalDatasetPlugins.mockResolvedValueOnce([{ pluginId: 'dify' }]);
    mocks.getExternalDatasetPluginDetail.mockResolvedValueOnce({
      pluginId: 'dify',
      name: { en: 'Dify' },
      description: { zh: '知识库' },
      versionDescription: 'First',
      tags: ['search', 'newTag'],
      supportedEvents: ['search', 'futureAction'],
      meta: { provider: 'dify', futureOption: true }
    });

    const plugins = await listAvailableExternalDatasetPlugins();
    expect(plugins).toMatchObject([
      {
        name: { en: 'Dify', 'zh-CN': 'Dify' },
        description: { en: '知识库', 'zh-CN': '知识库' },
        versionDescription: { en: 'First', 'zh-CN': 'First' },
        tags: ['search', 'other'],
        supportedEvents: ['search', 'futureAction']
      }
    ]);
  });

  it('validates config scope defaults and updateOrder API body schema using pluginIds array only', () => {
    expect(ExternalDatasetPluginsConfigSchema.parse({})).toEqual({ pluginOrder: [] });
    expect(
      ExternalDatasetPluginsConfigSchema.parse({
        pluginOrder: ['dify-dataset', 'ragflow-dataset'],
        unknownFutureField: true
      })
    ).toEqual({ pluginOrder: ['dify-dataset', 'ragflow-dataset'] });

    expect(
      UpdateExternalDatasetPluginOrderBodySchema.parse({
        pluginIds: [' ragflow-dataset ', 'dify-dataset']
      })
    ).toEqual({
      pluginIds: ['ragflow-dataset', 'dify-dataset']
    });

    expect(
      UpdateExternalDatasetPluginOrderBodySchema.safeParse({ pluginIds: ['   '] })
    ).toMatchObject({
      success: false,
      error: { issues: [{ code: 'too_small', path: ['pluginIds', 0] }] }
    });
  });

  it('persists order on write, restores exact order after reload/disable/restore, and keeps create-menu aligned', async () => {
    const saved = await saveExternalDatasetPluginOrder({
      pluginIds: ['custom-http-dataset', 'ragflow-dataset', 'dify-dataset', 'ragflow-dataset']
    });
    expect(saved).toEqual(['custom-http-dataset', 'ragflow-dataset', 'dify-dataset']);
    await expect(getExternalDatasetPluginOrder()).resolves.toEqual([
      'custom-http-dataset',
      'ragflow-dataset',
      'dify-dataset'
    ]);

    // 模拟停用 ragflow 后仅返回激活插件，顺序仍按服务端保存的 custom-http -> dify（不强行把 custom-http 置底）
    mocks.listExternalDatasetPlugins.mockResolvedValueOnce([
      { pluginId: 'dify-dataset', type: 'externalDataset' },
      { pluginId: 'custom-http-dataset', type: 'externalDataset' }
    ]);
    mocks.getExternalDatasetPluginDetail.mockImplementation(
      async ({ pluginId }: { pluginId: string }) => ({
        pluginId,
        name: pluginId,
        description: pluginId,
        type: 'externalDataset',
        version: '1.0.0',
        supportedEvents: ['search']
      })
    );

    const availableWhileDisabled = await listAvailableExternalDatasetPlugins();
    expect(availableWhileDisabled.map((item) => item.pluginId)).toEqual([
      'custom-http-dataset',
      'dify-dataset'
    ]);

    // 模拟恢复 ragflow 后重新拉取，ragflow 回到既定位置
    mocks.listExternalDatasetPlugins.mockResolvedValueOnce([
      { pluginId: 'dify-dataset', type: 'externalDataset' },
      { pluginId: 'ragflow-dataset', type: 'externalDataset' },
      { pluginId: 'custom-http-dataset', type: 'externalDataset' }
    ]);
    const availableAfterRestore = await listAvailableExternalDatasetPlugins();
    expect(availableAfterRestore.map((item) => item.pluginId)).toEqual([
      'custom-http-dataset',
      'ragflow-dataset',
      'dify-dataset'
    ]);
  });
});
