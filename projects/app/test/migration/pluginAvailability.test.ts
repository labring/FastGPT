import { describe, expect, it, vi } from 'vitest';
import { getTeamPluginSource } from '@fastgpt/global/core/app/tool/utils';
import { getSystemMigrationPluginAvailability } from '@/migration/pluginAvailability';

const TEAM_ID_1 = '65f000000000000000000001';
const TEAM_ID_2 = '65f000000000000000000002';

describe('getSystemMigrationPluginAvailability', () => {
  it('summarizes online availability and updatable counts across all three plugin categories (D1)', async () => {
    const result = await getSystemMigrationPluginAvailability({
      getServerVersion: async () => '1.3.2',
      listSystemTools: async () => [
        { pluginId: 'weather', version: '1.0.0', etag: 'e1', compatible: true },
        { pluginId: 'crawler', version: '2.0.0', etag: 'e2', compatible: false }
      ],
      listTeamToolPage: async () => ({
        items: [
          {
            _id: '65f100000000000000000001',
            teamId: TEAM_ID_1,
            pluginId: 'team-search',
            version: '1.0.0',
            etag: 't1'
          },
          {
            _id: '65f100000000000000000002',
            teamId: TEAM_ID_2,
            pluginId: 'team-new',
            version: '2.0.0',
            etag: 't2'
          }
        ]
      }),
      listPluginToolsBySources: async () => [
        {
          source: getTeamPluginSource(TEAM_ID_1),
          pluginId: 'team-search',
          version: '1.0.0',
          etag: 't1',
          engines: { pluginServer: '>=1.3.0' }
        },
        {
          source: getTeamPluginSource(TEAM_ID_2),
          pluginId: 'team-new',
          version: '2.0.0',
          etag: 't2',
          engines: { pluginServer: '>=1.5.0' }
        }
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
      systemTools: {
        total: 2,
        available: 1,
        incompatible: 1,
        updatable: 2,
        unknown: 0,
        status: 'ok',
        marketplaceConnected: true
      },
      teamTools: {
        total: 2,
        available: 1,
        incompatible: 1,
        updatable: 1,
        unknown: 0,
        status: 'ok',
        marketplaceConnected: true
      },
      moderation: {
        total: 2,
        available: 1,
        incompatible: 1,
        updatable: 1,
        unknown: 0,
        status: 'ok',
        marketplaceConnected: true
      }
    });
  });

  it('reports offline mode with zero updatable counts when marketplace is unreachable (D2)', async () => {
    const result = await getSystemMigrationPluginAvailability({
      getServerVersion: async () => '1.3.2',
      listSystemTools: async () => [{ pluginId: 'crawler', version: '2.0.0', compatible: false }],
      listTeamToolPage: async () => ({
        items: [
          {
            _id: '65f100000000000000000003',
            teamId: TEAM_ID_1,
            pluginId: 'team-a',
            version: '1.0.0'
          }
        ]
      }),
      listPluginToolsBySources: async () => [
        {
          source: getTeamPluginSource(TEAM_ID_1),
          pluginId: 'team-a',
          version: '1.0.0'
        }
      ],
      listModerationPlugins: async () => [
        { pluginId: 'mod-b', version: '2.0.0', compatible: false }
      ],
      fetchMarketplaceVersions: async () => null
    });

    expect(result).toEqual({
      serverVersion: '1.3.2',
      marketplaceConnected: false,
      systemTools: {
        total: 1,
        available: 0,
        incompatible: 1,
        updatable: 0,
        unknown: 0,
        status: 'ok',
        marketplaceConnected: false
      },
      teamTools: {
        total: 1,
        available: 1,
        incompatible: 0,
        updatable: 0,
        unknown: 0,
        status: 'ok',
        marketplaceConnected: false
      },
      moderation: {
        total: 1,
        available: 0,
        incompatible: 1,
        updatable: 0,
        unknown: 0,
        status: 'ok',
        marketplaceConnected: false
      }
    });
  });

  it('reports all plugins available when every installed plugin is compatible (D3)', async () => {
    const result = await getSystemMigrationPluginAvailability({
      getServerVersion: async () => '1.5.0',
      listSystemTools: async () => [{ pluginId: 'weather', version: '1.0.0', compatible: true }],
      listTeamToolPage: async () => ({ items: [] }),
      listPluginToolsBySources: async () => [],
      listModerationPlugins: async () => [{ pluginId: 'mod-a', version: '1.0.0', compatible: true }],
      fetchMarketplaceVersions: async () => []
    });

    expect(result).toEqual({
      serverVersion: '1.5.0',
      marketplaceConnected: true,
      systemTools: {
        total: 1,
        available: 1,
        incompatible: 0,
        updatable: 0,
        unknown: 0,
        status: 'ok',
        marketplaceConnected: true
      },
      teamTools: {
        total: 0,
        available: 0,
        incompatible: 0,
        updatable: 0,
        unknown: 0,
        status: 'ok',
        marketplaceConnected: true
      },
      moderation: {
        total: 1,
        available: 1,
        incompatible: 0,
        updatable: 0,
        unknown: 0,
        status: 'ok',
        marketplaceConnected: true
      }
    });
  });

  it('shares update rules with Marketplace: compatible 2.0.0 vs market 1.1.0 is not updatable, while incompatible 2.0.0 is updatable', async () => {
    const result = await getSystemMigrationPluginAvailability({
      getServerVersion: async () => '1.3.2',
      listSystemTools: async () => [
        { pluginId: 'higher-compat', version: '2.0.0', etag: 'e2', compatible: true },
        { pluginId: 'higher-incompat', version: '2.0.0', etag: 'e2', compatible: false }
      ],
      listTeamToolPage: async () => ({ items: [] }),
      listPluginToolsBySources: async () => [],
      listModerationPlugins: async () => [],
      fetchMarketplaceVersions: async ({ type }) =>
        type === 'tool'
          ? [
              { toolId: 'higher-compat', version: '1.1.0', etag: 'e1' },
              { toolId: 'higher-incompat', version: '1.1.0', etag: 'e1' }
            ]
          : []
    });

    expect(result.systemTools).toEqual({
      total: 2,
      available: 1,
      incompatible: 1,
      updatable: 1,
      unknown: 0,
      status: 'ok',
      marketplaceConnected: true
    });
  });

  it('preserves unknown/partial/error states on 51-team batch failures, ledger failures, missing runtime metadata, and single-category marketplace outages', async () => {
    const teams51 = Array.from({ length: 51 }, (_, idx) => ({
      _id: `${(idx + 1).toString(16).padStart(24, '0')}`,
      teamId: `${(idx + 100).toString(16).padStart(24, '0')}`,
      pluginId: idx === 50 ? 'plugin-incompat' : 'plugin-legacy',
      version: idx === 50 ? '2.0.0' : '1.0.0',
      etag: `etag-${idx}`
    }));

    // 1. 末批 1 个团队读取失败 -> 50 可用、1 未知、status='partial'，绝不伪造成 51/51 可用；同时仅 moderation 市场失败时顶层不标全联网
    const listPageMock = vi
      .fn()
      .mockResolvedValueOnce({ items: teams51, nextCursor: undefined });
    const listPluginToolsMock = vi.fn().mockImplementation(async (sources: string[]) => {
      if (sources.length === 1) {
        throw new Error('plugin server timeout on last batch');
      }
      // 成功读到的旧包（无 engines 字段）应视为兼容
      return sources.map((source) => ({
        source,
        pluginId: 'plugin-legacy',
        version: '1.0.0',
        etag: 'e-ok'
      }));
    });

    const partialResult = await getSystemMigrationPluginAvailability({
      getServerVersion: async () => '1.3.2',
      listSystemTools: async () => {
        throw new Error('system tool query boom');
      },
      listTeamToolPage: listPageMock,
      listPluginToolsBySources: listPluginToolsMock,
      listModerationPlugins: async () => [],
      fetchMarketplaceVersions: async ({ type }) => (type === 'tool' ? [] : null)
    });

    expect(partialResult.marketplaceConnected).toBe(false);
    expect(partialResult.systemTools).toEqual({
      total: 0,
      available: 0,
      incompatible: 0,
      updatable: 0,
      unknown: 0,
      status: 'error',
      marketplaceConnected: true
    });
    expect(partialResult.teamTools).toEqual({
      total: 51,
      available: 50,
      incompatible: 0,
      updatable: 0,
      unknown: 1,
      status: 'partial',
      marketplaceConnected: true
    });
    expect(partialResult.moderation).toEqual({
      total: 0,
      available: 0,
      incompatible: 0,
      updatable: 0,
      unknown: 0,
      status: 'ok',
      marketplaceConnected: false
    });

    // 2. 账本分页读取失败 -> status='error'（绝不伪造成 0/0 ok）
    const ledgerErrorResult = await getSystemMigrationPluginAvailability({
      getServerVersion: async () => '1.3.2',
      listSystemTools: async () => [],
      listTeamToolPage: async () => {
        throw new Error('mongo unavailable');
      },
      listPluginToolsBySources: async () => [],
      listModerationPlugins: async () => [],
      fetchMarketplaceVersions: async () => []
    });
    expect(ledgerErrorResult.teamTools.status).toBe('error');

    // 3. 全部批次均失败 -> status='error' 且 unknown=51, available=0
    const allFailedResult = await getSystemMigrationPluginAvailability({
      getServerVersion: async () => '1.3.2',
      listSystemTools: async () => [],
      listTeamToolPage: async () => ({ items: teams51 }),
      listPluginToolsBySources: async () => {
        throw new Error('plugin server down');
      },
      listModerationPlugins: async () => [],
      fetchMarketplaceVersions: async () => []
    });
    expect(allFailedResult.teamTools).toEqual({
      total: 51,
      available: 0,
      incompatible: 0,
      updatable: 0,
      unknown: 51,
      status: 'error',
      marketplaceConnected: true
    });
  });
});
