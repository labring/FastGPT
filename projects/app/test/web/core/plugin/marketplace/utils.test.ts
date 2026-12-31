import { describe, expect, it, vi } from 'vitest';
import {
  buildMarketplaceBatchDownloadUrls,
  buildMarketplaceDisplayTools,
  buildTeamPluginInstallBatches,
  comparePluginVersion,
  executeAdminBatchPluginInstall,
  executeTeamBatchPluginInstall,
  getBatchUpdateFailures,
  getInstallErrorReason,
  getInstallFailureMessage,
  getMarketplaceToolStateAfterInstall,
  hasMarketplaceToolUpdate,
  isDefinitePluginInstallRejection,
  mergeInstalledPluginsByTab,
  parseTeamInstallFailure,
  reconcileUnknownBatchTools,
  shouldReinstallOfflineMarketplaceTool,
  updateMarketplaceInstalledPluginStatus
} from '@/web/core/plugin/marketplace/utils';
import { isToolVersionInstalled } from '@fastgpt/web/components/core/plugin/tool/utils';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import { ToastHandledError, UserError } from '@fastgpt/global/common/error/utils';
import { extractToolIdsFromBatchDownloadUrl } from '@fastgpt/global/core/plugin/marketplace/utils';

describe('marketplace utils (slimmed)', () => {
  it('handles offline reinstall & post-install state helpers', () => {
    expect(
      shouldReinstallOfflineMarketplaceTool({
        isOffline: true,
        installedVersion: '1.0.0',
        targetVersion: '1.0.0'
      })
    ).toBe(true);
    expect(
      shouldReinstallOfflineMarketplaceTool({
        isOffline: true,
        installedVersion: '1.0.0',
        targetVersion: '2.0.0'
      })
    ).toBe(false);
    expect(
      getMarketplaceToolStateAfterInstall({
        targetVersion: '2.0.0',
        refreshedInstalledVersion: '1.0.0'
      })
    ).toEqual({
      installed: true,
      installedVersion: '2.0.0',
      update: false
    });
  });

  it('checks installed tool versions accurately', () => {
    expect(
      isToolVersionInstalled({
        isInstalled: true,
        installedVersion: '1.0.0',
        installedVersions: ['1.0.0', '1.1.0'],
        currentVersion: '1.1.0'
      })
    ).toBe(true);
    expect(
      isToolVersionInstalled({
        isInstalled: false,
        installedVersion: '1.0.0',
        installedVersions: ['1.0.0'],
        currentVersion: '1.0.0'
      })
    ).toBe(false);
  });

  it('compares semver versions and detects version / same-version etag updates', () => {
    expect(comparePluginVersion('v1.2.0', '1.2.0-beta.1')).toBeGreaterThan(0);
    expect(comparePluginVersion('1.10.0', '1.2.0')).toBeGreaterThan(0);
    expect(comparePluginVersion('custom-a', 'custom-b')).toBeUndefined();

    expect(
      hasMarketplaceToolUpdate({
        installedVersion: '1.0.0',
        marketplaceVersion: '1.1.0'
      })
    ).toBe(true);
    expect(
      hasMarketplaceToolUpdate({
        installedVersion: '2.0.0',
        marketplaceVersion: '1.1.0'
      })
    ).toBe(false);
    expect(
      hasMarketplaceToolUpdate({
        installedVersion: '1.0.0',
        installedEtag: 'etag-1',
        marketplaceVersion: '1.0.0',
        marketplaceEtag: 'etag-2'
      })
    ).toBe(true);
    expect(
      hasMarketplaceToolUpdate({
        installedVersion: '1.0.0',
        installedEtag: '',
        marketplaceVersion: '1.0.0',
        marketplaceEtag: 'etag-2'
      })
    ).toBe(false);
  });

  it('merges installed plugins across all 3 types preserving cached data on partial read failure', () => {
    type TestInstalledItem = {
      id: string;
      type: 'tool' | 'moderation' | 'externalDataset';
      status: typeof PluginStatusEnum.Normal;
    };
    const prevTool: TestInstalledItem = {
      id: 'tool-a',
      type: 'tool',
      status: PluginStatusEnum.Normal
    };
    const prevExt: TestInstalledItem = {
      id: 'dify-kb',
      type: 'externalDataset',
      status: PluginStatusEnum.Normal
    };
    const nextTool: TestInstalledItem = {
      id: 'tool-b',
      type: 'tool',
      status: PluginStatusEnum.Normal
    };
    const nextMod: TestInstalledItem = {
      id: 'mod-a',
      type: 'moderation',
      status: PluginStatusEnum.Normal
    };

    const merged = mergeInstalledPluginsByTab<TestInstalledItem>({
      previous: {
        ids: new Set(['tool-a', 'dify-kb']),
        map: new Map<string, TestInstalledItem>([
          ['tool-a', prevTool],
          ['dify-kb', prevExt]
        ]),
        allMap: new Map<string, TestInstalledItem>([
          ['tool-a', prevTool],
          ['dify-kb', prevExt]
        ]),
        list: [prevTool, prevExt]
      },
      incoming: {
        ids: new Set(['tool-b', 'mod-a']),
        map: new Map<string, TestInstalledItem>([
          ['tool-b', nextTool],
          ['mod-a', nextMod]
        ]),
        allMap: new Map<string, TestInstalledItem>([
          ['tool-b', nextTool],
          ['mod-a', nextMod]
        ]),
        list: [nextTool, nextMod],
        tabErrors: { tool: false, moderation: false, externalDataset: true },
        tabErrorReasons: {
          tool: undefined,
          moderation: undefined,
          externalDataset: new Error('ext failed')
        },
        tabErrorReason: new Error('ext failed')
      }
    });

    expect(merged.list.map((i) => `${i.type}:${i.id}`)).toEqual([
      'tool:tool-b',
      'moderation:mod-a',
      'externalDataset:dify-kb'
    ]);
    expect(merged.tabErrors).toEqual({
      tool: false,
      moderation: false,
      externalDataset: true
    });
  });

  it('retains offline entries in allMap on soft uninstall and restores them', () => {
    const active = { id: 'tool-a', status: PluginStatusEnum.Normal };
    const initial = {
      ids: new Set(['tool-a']),
      map: new Map([['tool-a', active]]),
      allMap: new Map([['tool-a', active]]),
      list: [active]
    };

    const offline = updateMarketplaceInstalledPluginStatus({
      data: initial,
      pluginId: 'tool-a',
      status: PluginStatusEnum.Offline
    })!;
    expect(offline.list).toHaveLength(0);
    expect(offline.allMap.get('tool-a')?.status).toBe(PluginStatusEnum.Offline);

    const restored = updateMarketplaceInstalledPluginStatus({
      data: offline,
      pluginId: 'tool-a',
      status: PluginStatusEnum.Normal
    })!;
    expect(restored.list).toHaveLength(1);
    expect(restored.ids.has('tool-a')).toBe(true);
  });

  it('builds .zip batch URLs and splits 101 team plugins into 50+50+1 batches', () => {
    const ids = Array.from({ length: 101 }, (_, i) => `tool-${String(i + 1).padStart(3, '0')}`);
    const urls = buildMarketplaceBatchDownloadUrls({
      marketplaceUrl: 'https://mp.example.com',
      toolIds: ids,
      type: 'externalDataset'
    });
    expect(urls).toHaveLength(3);
    expect(extractToolIdsFromBatchDownloadUrl(urls[0])).toHaveLength(50);
    expect(extractToolIdsFromBatchDownloadUrl(urls[1])).toHaveLength(50);
    expect(extractToolIdsFromBatchDownloadUrl(urls[2])).toHaveLength(1);
    expect(new URL(urls[0]).searchParams.get('type')).toBe('externalDataset');

    const batches = buildTeamPluginInstallBatches({
      marketplaceUrl: 'https://mp.example.com',
      toolIds: ids,
      tools: ids.map((id) => ({
        id,
        name: id,
        icon: '',
        version: '2.0.0',
        etag: `etag-${id}`,
        installed: true,
        update: true
      })),
      type: 'tool'
    });
    expect(batches.map((b) => b.plugins.length)).toEqual([50, 50, 1]);
    expect(batches[0].plugins[0]).toMatchObject({
      pluginId: 'tool-001',
      version: '2.0.0',
      etag: 'etag-tool-001'
    });
  });

  it('maps partial and full failures for admin and team batch executors', async () => {
    const zipUrl = 'https://mp.example.com/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=a,b';
    const failures = getBatchUpdateFailures({
      toolIds: ['a', 'b'],
      downloadUrls: [zipUrl],
      installResult: {
        installed: [{ pluginId: 'systemTool-a', version: '2.0.0' }],
        failed: [{ url: zipUrl, reason: { en: 'b broken', 'zh-CN': 'b 损坏' } }]
      },
      language: 'en'
    });
    expect(failures).toEqual([{ toolId: 'b', reason: 'b broken' }]);

    const adminUnknownRes = await executeAdminBatchPluginInstall({
      downloadUrls: [zipUrl],
      toolIds: ['a', 'b'],
      installAdmin: vi.fn().mockRejectedValueOnce(new Error('500 boom')),
      language: 'en',
      fallbackError: 'fallback'
    });
    expect(adminUnknownRes).toEqual({
      failed: [],
      unknownToolIds: ['a', 'b'],
      unexecutedToolIds: [],
      confirmedSuccessCount: 0,
      needsRefresh: true,
      errorReason: '500 boom'
    });

    const adminRejectedRes = await executeAdminBatchPluginInstall({
      downloadUrls: [zipUrl],
      toolIds: ['a', 'b'],
      installAdmin: vi.fn().mockRejectedValueOnce(new UserError('invalid package')),
      language: 'en',
      fallbackError: 'fallback'
    });
    expect(adminRejectedRes).toEqual({
      failed: [
        { toolId: 'a', reason: 'invalid package' },
        { toolId: 'b', reason: 'invalid package' }
      ],
      unknownToolIds: [],
      unexecutedToolIds: [],
      confirmedSuccessCount: 0,
      needsRefresh: false,
      errorReason: 'invalid package'
    });

    const teamBatches = buildTeamPluginInstallBatches({
      marketplaceUrl: 'https://mp.example.com',
      toolIds: ['a', 'b', 'c'],
      tools: ['a', 'b', 'c'].map((id) => ({
        id,
        name: id,
        icon: '',
        version: '1.0.0',
        installed: false
      })),
      maxToolsPerZip: 1
    });
    const teamUnknownRes = await executeTeamBatchPluginInstall({
      batches: teamBatches,
      installBatch: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('chunk 2 timeout')),
      language: 'en',
      fallbackError: 'fallback'
    });
    expect(teamUnknownRes).toEqual({
      failed: [],
      unknownToolIds: ['b'],
      unexecutedToolIds: ['c'],
      confirmedSuccessCount: 1,
      needsRefresh: true,
      errorReason: 'chunk 2 timeout'
    });

    expect(isDefinitePluginInstallRejection(new UserError('bad'))).toBe(true);
    expect(isDefinitePluginInstallRejection({ code: 400 })).toBe(true);
    expect(isDefinitePluginInstallRejection({ code: 408 })).toBe(false);
    expect(isDefinitePluginInstallRejection({ code: 429 })).toBe(false);
    expect(isDefinitePluginInstallRejection({ code: 500, zodError: {} })).toBe(false);
    expect(isDefinitePluginInstallRejection(new Error('Network Error'))).toBe(false);

    // Positive reconciliation: missing ETag, empty ETag, old version, and missing readback all stay unresolved.
    const targets = [
      {
        id: 't-match',
        name: 'Match',
        icon: '',
        version: '2.0.0',
        etag: 'etag-new',
        type: 'tool' as const
      },
      {
        id: 't-missing-etag',
        name: 'Missing ETag',
        icon: '',
        version: '2.0.0',
        etag: 'etag-new',
        type: 'tool' as const
      },
      {
        id: 't-old',
        name: 'Old',
        icon: '',
        version: '2.0.0',
        etag: 'etag-new',
        type: 'tool' as const
      }
    ];
    expect(
      reconcileUnknownBatchTools({
        targetTools: targets,
        tab: 'tool',
        unknownToolIds: ['t-match', 't-missing-etag', 't-old'],
        refreshedList: [
          {
            id: 't-match',
            type: 'tool',
            systemToolId: 'systemTool-t-match',
            status: PluginStatusEnum.Normal,
            version: '2.0.0',
            etag: 'etag-new'
          },
          {
            id: 't-missing-etag',
            type: 'tool',
            systemToolId: 'systemTool-t-missing-etag',
            status: PluginStatusEnum.Normal,
            version: '2.0.0',
            etag: ''
          },
          {
            id: 't-old',
            type: 'tool',
            systemToolId: 'systemTool-t-old',
            status: PluginStatusEnum.Normal,
            version: '1.0.0',
            etag: 'etag-old'
          }
        ]
      })
    ).toEqual({
      confirmedCount: 1,
      unresolvedUnknownIds: ['t-missing-etag', 't-old']
    });
    expect(
      reconcileUnknownBatchTools({
        targetTools: targets,
        tab: 'tool',
        unknownToolIds: ['t-match'],
        refreshedList: undefined
      })
    ).toEqual({
      confirmedCount: 0,
      unresolvedUnknownIds: ['t-match']
    });

    await expect(
      executeAdminBatchPluginInstall({
        downloadUrls: [zipUrl],
        toolIds: ['a'],
        installAdmin: vi.fn().mockRejectedValueOnce(new ToastHandledError('handled')),
        language: 'en',
        fallbackError: 'fallback'
      })
    ).rejects.toBeInstanceOf(ToastHandledError);
  });

  it('parses structured failure payloads and builds display cards', () => {
    const failed = [{ url: 'u1', reason: { en: 'Bad pkg', 'zh-CN': '包损坏' } }];
    expect(parseTeamInstallFailure({ data: { failed } })).toEqual(failed);
    expect(
      getInstallFailureMessage({ installResult: { failed }, language: 'zh-CN', fallback: 'x' })
    ).toBe('包损坏');
    expect(
      getInstallErrorReason({ error: JSON.stringify(failed), language: 'en', fallback: 'x' })
    ).toBe('Bad pkg');

    const cards = buildMarketplaceDisplayTools({
      tools: [
        {
          id: 'tool-a',
          toolId: 'tool-a',
          pluginId: 'tool-a',
          type: 'tool',
          version: '2.0.0',
          etag: 'e2',
          isToolset: false,
          hasSecret: false,
          name: { en: 'Tool A' },
          description: { en: 'Desc' },
          icon: '',
          downloadCount: 1,
          downloadUrl: 'u'
        },
        {
          id: 'mod-a',
          toolId: 'mod-a',
          pluginId: 'mod-a',
          type: 'moderation',
          version: '1.0.0',
          etag: 'e1',
          isToolset: false,
          hasSecret: false,
          name: { en: 'Mod A' },
          description: { en: 'Desc' },
          icon: '',
          downloadCount: 1,
          downloadUrl: 'u'
        }
      ],
      allTags: [],
      language: 'en',
      activeTab: 'tool'
    });
    expect(cards.map((c) => c.id)).toEqual(['tool-a']);
  });
});
