import { describe, expect, it } from 'vitest';
import { getSystemMigrationPluginAvailability } from '@/migration/pluginAvailability';

describe('getSystemMigrationPluginAvailability', () => {
  it('summarizes online availability and updatable counts across all three plugin categories (D1)', async () => {
    const result = await getSystemMigrationPluginAvailability({
      getServerVersion: async () => '1.3.2',
      listSystemTools: async () => [
        { pluginId: 'weather', version: '1.0.0', etag: 'e1', compatible: true },
        { pluginId: 'crawler', version: '2.0.0', etag: 'e2', compatible: false }
      ],
      listTeamTools: async () => [
        { pluginId: 'team-search', version: '1.0.0', etag: 't1', compatible: true },
        { pluginId: 'team-new', version: '2.0.0', etag: 't2', compatible: false }
      ],
      listModerationPlugins: async () => [
        { pluginId: 'mod-a', version: '1.0.0', etag: 'm1', compatible: true },
        { pluginId: 'mod-b', version: '2.0.0', etag: 'm2', compatible: false }
      ],
      fetchMarketplaceVersions: async ({ type }) =>
        type === 'tool'
          ? [
              { toolId: 'weather', version: '1.1.0', etag: 'e1-new' },
              { toolId: 'crawler', version: '1.1.0', etag: 'e2-compat' },
              { toolId: 'team-search', version: '1.0.0', etag: 't1' },
              { toolId: 'team-new', version: '1.0.0', etag: 't2-compat' }
            ]
          : [{ toolId: 'mod-a', version: '1.0.0', etag: 'm1-new' }]
    });

    expect(result).toEqual({
      serverVersion: '1.3.2',
      marketplaceConnected: true,
      systemTools: { total: 2, available: 1, incompatible: 1, updatable: 2 },
      teamTools: { total: 2, available: 1, incompatible: 1, updatable: 1 },
      moderation: { total: 2, available: 1, incompatible: 1, updatable: 1 }
    });
  });

  it('reports offline mode with zero updatable counts when marketplace is unreachable (D2)', async () => {
    const result = await getSystemMigrationPluginAvailability({
      getServerVersion: async () => '1.3.2',
      listSystemTools: async () => [{ pluginId: 'crawler', version: '2.0.0', compatible: false }],
      listTeamTools: async () => [{ pluginId: 'team-a', version: '1.0.0', compatible: true }],
      listModerationPlugins: async () => [
        { pluginId: 'mod-b', version: '2.0.0', compatible: false }
      ],
      fetchMarketplaceVersions: async () => null
    });

    expect(result).toEqual({
      serverVersion: '1.3.2',
      marketplaceConnected: false,
      systemTools: { total: 1, available: 0, incompatible: 1, updatable: 0 },
      teamTools: { total: 1, available: 1, incompatible: 0, updatable: 0 },
      moderation: { total: 1, available: 0, incompatible: 1, updatable: 0 }
    });
  });

  it('reports all plugins available when every installed plugin is compatible (D3)', async () => {
    const result = await getSystemMigrationPluginAvailability({
      getServerVersion: async () => '1.5.0',
      listSystemTools: async () => [{ pluginId: 'weather', version: '1.0.0', compatible: true }],
      listTeamTools: async () => [],
      listModerationPlugins: async () => [{ pluginId: 'mod-a', version: '1.0.0', compatible: true }],
      fetchMarketplaceVersions: async () => []
    });

    expect(result).toEqual({
      serverVersion: '1.5.0',
      marketplaceConnected: true,
      systemTools: { total: 1, available: 1, incompatible: 0, updatable: 0 },
      teamTools: { total: 0, available: 0, incompatible: 0, updatable: 0 },
      moderation: { total: 1, available: 1, incompatible: 0, updatable: 0 }
    });
  });
});
