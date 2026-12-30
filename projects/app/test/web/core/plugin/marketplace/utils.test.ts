import { describe, expect, it } from 'vitest';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import {
  buildMarketplaceBatchDownloadChunks,
  extractToolIdsFromBatchDownloadUrl
} from '@fastgpt/global/core/plugin/marketplace/utils';
import {
  buildMarketplaceBatchDownloadUrls,
  buildMarketplaceDisplayTools,
  buildTeamPluginInstallBatches,
  comparePluginVersion,
  createLatestWinsLoader,
  createMarketplaceTabRecord,
  executeAdminBatchPluginInstall,
  executeTeamBatchPluginInstall,
  filterSelectableMarketplaceTools,
  finalizeBatchInstallOutcome,
  getBatchUpdateFailures,
  getInstallErrorReason,
  getInstallFailureMessage,
  getMarketplacePluginEligibility,
  getMarketplacePluginStateKey,
  getMarketplaceToolStateAfterInstall,
  hasMarketplaceToolUpdate,
  isDefinitePluginInstallRejection,
  mergeInstalledPluginsByTab,
  parseMarketplacePluginStateKey,
  parseTeamInstallFailure,
  reconcilePluginWriteStatesAfterLoad,
  resolveBatchSubmitSelectionUpdate,
  resolveMarketplaceInstalledBannerState,
  resolveQualifiedBatchUpdateTargets,
  shouldReinstallOfflineMarketplaceTool,
  updateMarketplaceInstalledPluginStatus,
  type MarketplaceDisplayInstalledPlugin
} from '@/web/core/plugin/marketplace/utils';
import { isToolVersionInstalled } from '@fastgpt/web/components/core/plugin/tool/utils';

const createInstalledPlugins = () => {
  const plugin = {
    id: 'weather',
    systemToolId: 'systemTool-weather',
    status: PluginStatusEnum.Normal,
    version: '1.0.0'
  };

  return {
    ids: new Set([plugin.id]),
    map: new Map([[plugin.id, plugin]]),
    allMap: new Map([[plugin.id, plugin]]),
    list: [plugin]
  };
};

describe('shouldReinstallOfflineMarketplaceTool', () => {
  it('re-enables an offline tool only when the selected version matches', () => {
    expect(
      shouldReinstallOfflineMarketplaceTool({
        isOffline: true,
        installedVersion: '3.0.0',
        targetVersion: '3.0.0'
      })
    ).toBe(true);
    expect(
      shouldReinstallOfflineMarketplaceTool({
        isOffline: true,
        installedVersion: '3.0.0',
        targetVersion: '2.0.0'
      })
    ).toBe(false);
  });
});

describe('getMarketplaceToolStateAfterInstall', () => {
  it('keeps the detail installed when refresh has not returned the newly installed tool yet', () => {
    expect(
      getMarketplaceToolStateAfterInstall({
        targetVersion: '3.0.0',
        refreshedInstalledVersion: undefined
      })
    ).toEqual({
      installed: true,
      installedVersion: '3.0.0',
      update: false
    });
  });
});

describe('isToolVersionInstalled', () => {
  it('recognizes every installed version returned by plugin-server', () => {
    expect(
      isToolVersionInstalled({
        isInstalled: true,
        currentVersion: '2.0.0',
        installedVersions: ['3.0.0', '2.0.0'],
        installedVersion: '3.0.0'
      })
    ).toBe(true);
  });

  it('uses the updated installed version while the installed version list is stale', () => {
    expect(
      isToolVersionInstalled({
        isInstalled: true,
        currentVersion: '3.0.0',
        installedVersions: ['2.0.0'],
        installedVersion: '3.0.0'
      })
    ).toBe(true);
  });

  it('treats all versions as unavailable while the tool is offline', () => {
    expect(
      isToolVersionInstalled({
        isInstalled: false,
        currentVersion: '2.0.0',
        installedVersions: ['3.0.0', '2.0.0']
      })
    ).toBe(false);
  });
});

describe('getBatchUpdateFailures', () => {
  it('maps partial failures from download URLs back to tool IDs', () => {
    expect(
      getBatchUpdateFailures({
        toolIds: ['tool-1', 'tool-2', 'tool-3'],
        downloadUrls: ['url-1', 'url-2', 'url-3'],
        installResult: {
          failed: [
            {
              url: 'url-2',
              reason: { en: 'Install failed', 'zh-CN': '安装失败' }
            }
          ]
        },
        language: 'zh-CN'
      })
    ).toEqual([{ toolId: 'tool-2', reason: '安装失败' }]);
  });

  it('returns an empty list when every plugin succeeds', () => {
    expect(
      getBatchUpdateFailures({
        toolIds: ['tool-1'],
        downloadUrls: ['url-1'],
        installResult: {},
        language: 'en'
      })
    ).toEqual([]);
  });

  it('falls back to the English reason for an unsupported locale', () => {
    expect(
      getBatchUpdateFailures({
        toolIds: ['tool-1'],
        downloadUrls: ['url-1'],
        installResult: {
          failed: [{ url: 'url-1', reason: { en: 'Install failed', 'zh-CN': '安装失败' } }]
        },
        language: 'ja'
      })
    ).toEqual([{ toolId: 'tool-1', reason: 'Install failed' }]);
  });

  it('ignores failure URLs that are not part of this request', () => {
    expect(
      getBatchUpdateFailures({
        toolIds: ['tool-1'],
        downloadUrls: ['url-1'],
        installResult: {
          failed: [{ url: 'other-url', reason: { en: 'Install failed', 'zh-CN': '安装失败' } }]
        },
        language: 'en'
      })
    ).toEqual([]);
  });

  it('maps .zip bundle partial, full-success, and full-failure results using installed identities', () => {
    const zipUrls = [
      'https://mp.example.com/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=a,b'
    ];

    expect(
      getBatchUpdateFailures({
        toolIds: ['tool-a', 'tool-b'],
        downloadUrls: zipUrls,
        installResult: {
          installed: [{ pluginId: 'systemTool-tool-a', version: '1.0.0', etag: 'etag-a' }],
          failed: [
            {
              url: zipUrls[0],
              reason: { en: 'Bad pkg', 'zh-CN': '插件包无效' }
            }
          ]
        },
        language: 'zh-CN'
      })
    ).toEqual([{ toolId: 'tool-b', reason: '插件包无效' }]);

    expect(
      getBatchUpdateFailures({
        toolIds: ['tool-a', 'tool-b'],
        downloadUrls: zipUrls,
        installResult: {
          installed: [
            { pluginId: 'tool-a', version: '1.0.0', etag: 'etag-a' },
            { pluginId: 'tool-b', version: '1.0.0', etag: 'etag-b' }
          ],
          failed: []
        },
        language: 'en'
      })
    ).toEqual([]);

    expect(
      getBatchUpdateFailures({
        toolIds: ['tool-a', 'tool-b'],
        downloadUrls: zipUrls,
        installResult: {
          failed: [{ url: zipUrls[0], reason: { en: 'Network error', 'zh-CN': '网络错误' } }]
        },
        language: 'en'
      })
    ).toEqual([
      { toolId: 'tool-a', reason: 'Network error' },
      { toolId: 'tool-b', reason: 'Network error' }
    ]);
  });
});

describe('buildMarketplaceBatchDownloadUrls', () => {
  it('builds normalized .zip URLs and splits chunks by count and length limits', () => {
    expect(
      buildMarketplaceBatchDownloadUrls({
        marketplaceUrl: '  ',
        toolIds: ['tool-a']
      })
    ).toEqual([]);

    expect(
      buildMarketplaceBatchDownloadUrls({
        marketplaceUrl: 'https://mp.example.com///',
        toolIds: ['tool-a', 'tool-b', 'tool-a'],
        type: 'tool'
      })
    ).toEqual([
      'https://mp.example.com/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=tool-a%2Ctool-b&type=tool'
    ]);

    expect(
      buildMarketplaceBatchDownloadUrls({
        marketplaceUrl: 'https://mp.example.com',
        toolIds: ['t1', 't2', 't3'],
        maxToolsPerZip: 2
      })
    ).toEqual([
      'https://mp.example.com/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=t1%2Ct2',
      'https://mp.example.com/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=t3'
    ]);
  });

  it('supports relative base URLs, clamps maxToolsPerZip at 100, and parses toolIds back from zip URLs', () => {
    const ids = Array.from({ length: 101 }, (_, index) => `t${index}`);
    const chunks = buildMarketplaceBatchDownloadChunks({
      baseUrl: '',
      toolIds: ids,
      maxToolsPerZip: 200,
      maxUrlLength: 10000
    });
    expect(chunks).toHaveLength(2);
    expect(chunks[0].toolIds).toHaveLength(100);
    expect(chunks[0].url.startsWith('api/tool/batchDownload/fastgpt-plugins.zip?toolIds=')).toBe(
      true
    );
    expect(chunks[1].toolIds).toEqual(['t100']);

    expect(
      extractToolIdsFromBatchDownloadUrl(
        'https://mp.example.com/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=a,b,a&type=tool'
      )
    ).toEqual(['a', 'b']);
    expect(
      extractToolIdsFromBatchDownloadUrl('https://mp.example.com/plugin/weather.pkg?toolIds=a')
    ).toBeUndefined();
    expect(extractToolIdsFromBatchDownloadUrl('not-a-url')).toBeUndefined();
  });
});

describe('resolveBatchSubmitSelectionUpdate', () => {
  it('preserves user selection and batch mode when a response arrives after epoch changed', () => {
    expect(
      resolveBatchSubmitSelectionUpdate({
        status: 'success',
        submittedIds: ['tool-a'],
        failedIds: [],
        currentSelectedIds: ['tool-b'],
        isSameEpoch: false
      })
    ).toEqual({
      shouldUpdateSelection: false,
      nextSelectedIds: ['tool-b'],
      shouldExitBatchMode: false
    });
    expect(
      resolveBatchSubmitSelectionUpdate({
        status: 'partial',
        submittedIds: ['tool-a', 'tool-b'],
        failedIds: ['tool-a'],
        currentSelectedIds: ['tool-c'],
        isSameEpoch: false
      })
    ).toEqual({
      shouldUpdateSelection: false,
      nextSelectedIds: ['tool-c'],
      shouldExitBatchMode: false
    });
  });

  it('settles only submittedIds, preserves other failures/new selections, and exits only when completely idle and empty', () => {
    // Single-batch full success clears and exits.
    expect(
      resolveBatchSubmitSelectionUpdate({
        status: 'success',
        submittedIds: ['tool-a'],
        failedIds: [],
        currentSelectedIds: ['tool-a'],
        isSameEpoch: true,
        hasOtherPendingListBatches: false
      })
    ).toEqual({
      shouldUpdateSelection: true,
      nextSelectedIds: [],
      shouldExitBatchMode: true
    });

    // Single-batch partial keeps failed IDs and stays in batch mode.
    expect(
      resolveBatchSubmitSelectionUpdate({
        status: 'partial',
        submittedIds: ['tool-a', 'tool-b'],
        failedIds: ['tool-b'],
        currentSelectedIds: ['tool-a', 'tool-b'],
        isSameEpoch: true
      })
    ).toEqual({
      shouldUpdateSelection: true,
      nextSelectedIds: ['tool-b'],
      shouldExitBatchMode: false
    });

    // Single-batch full error keeps failed IDs selected.
    expect(
      resolveBatchSubmitSelectionUpdate({
        status: 'error',
        submittedIds: ['tool-a', 'tool-b'],
        failedIds: ['tool-a', 'tool-b'],
        currentSelectedIds: ['tool-a', 'tool-b'],
        isSameEpoch: true
      })
    ).toEqual({
      shouldUpdateSelection: false,
      nextSelectedIds: ['tool-a', 'tool-b'],
      shouldExitBatchMode: false
    });

    // Unknown outcome removes unknown item from retry selection but never exits batch mode.
    expect(
      resolveBatchSubmitSelectionUpdate({
        status: 'unknown',
        submittedIds: ['tool-a'],
        failedIds: [],
        currentSelectedIds: ['tool-a', 'tool-d'],
        isSameEpoch: true
      })
    ).toEqual({
      shouldUpdateSelection: true,
      nextSelectedIds: ['tool-d'],
      shouldExitBatchMode: false
    });

    // Parallel A & B order 1: B succeeds first while A is still pending -> removes B, keeps A, stays in batch mode.
    expect(
      resolveBatchSubmitSelectionUpdate({
        status: 'success',
        submittedIds: ['tool-b'],
        failedIds: [],
        currentSelectedIds: ['tool-a', 'tool-b'],
        isSameEpoch: true,
        hasOtherPendingListBatches: true
      })
    ).toEqual({
      shouldUpdateSelection: true,
      nextSelectedIds: ['tool-a'],
      shouldExitBatchMode: false
    });

    // Parallel A & B order 2: A failed first, then B succeeds -> removes B, keeps failed A, stays in batch mode.
    expect(
      resolveBatchSubmitSelectionUpdate({
        status: 'success',
        submittedIds: ['tool-b'],
        failedIds: [],
        currentSelectedIds: ['tool-a', 'tool-b'],
        isSameEpoch: true,
        hasOtherPendingListBatches: false
      })
    ).toEqual({
      shouldUpdateSelection: true,
      nextSelectedIds: ['tool-a'],
      shouldExitBatchMode: false
    });

    // Hanging A + newly checked D (not submitted) -> A succeeds -> removes A, keeps D, stays in batch mode.
    expect(
      resolveBatchSubmitSelectionUpdate({
        status: 'success',
        submittedIds: ['tool-a'],
        failedIds: [],
        currentSelectedIds: ['tool-a', 'tool-d'],
        isSameEpoch: true,
        hasOtherPendingListBatches: false
      })
    ).toEqual({
      shouldUpdateSelection: true,
      nextSelectedIds: ['tool-d'],
      shouldExitBatchMode: false
    });

    // Parallel A & B both succeed: B finishes last with no remaining selection -> exits batch mode.
    expect(
      resolveBatchSubmitSelectionUpdate({
        status: 'success',
        submittedIds: ['tool-b'],
        failedIds: [],
        currentSelectedIds: ['tool-b'],
        isSameEpoch: true,
        hasOtherPendingListBatches: false
      })
    ).toEqual({
      shouldUpdateSelection: true,
      nextSelectedIds: [],
      shouldExitBatchMode: true
    });
  });
});

describe('buildTeamPluginInstallBatches & executeTeamBatchPluginInstall', () => {
  it('splits 101 team plugins into 50+50+1 aligned batches with one .zip URL each', () => {
    const tools = Array.from({ length: 101 }, (_, index) => ({
      id: `t${index}`,
      name: `Tool ${index}`,
      version: '1.0.0',
      etag: `etag-${index}`,
      source: 'official'
    }));
    const batches = buildTeamPluginInstallBatches({
      marketplaceUrl: 'https://mp.example.com',
      toolIds: tools.map((item) => item.id),
      tools,
      type: 'tool'
    });

    expect(batches).toHaveLength(3);
    expect(batches.map((b) => b.plugins.length)).toEqual([50, 50, 1]);
    expect(batches.every((b) => b.downloadUrls.length === 1 && b.plugins.length <= 100)).toBe(true);
    expect(batches[2].plugins[0]).toEqual({
      pluginId: 't100',
      version: '1.0.0',
      etag: 'etag-100',
      marketplaceToolId: 't100',
      marketplaceSource: 'official'
    });
  });

  it('distinguishes confirmed server rejection, unknown lost-receipt batch, and unexecuted batches', async () => {
    const tools = [
      { id: 't1', name: 'T1', version: '1.0.0', etag: 'e1' },
      { id: 't2', name: 'T2', version: '1.0.0', etag: 'e2' },
      { id: 't3', name: 'T3', version: '1.0.0', etag: 'e3' }
    ];
    const batches = buildTeamPluginInstallBatches({
      marketplaceUrl: 'https://mp.example.com',
      toolIds: ['t1', 't2', 't3'],
      tools,
      maxToolsPerZip: 1
    });

    // 1. Definite business rejection (UserError errorType) on batch 2 leaves batch 1 succeeded, batch 2 confirmed failure, batch 3 unexecuted.
    const calledForReject: string[] = [];
    const rejectResult = await executeTeamBatchPluginInstall({
      batches,
      language: 'zh-CN',
      fallbackError: 'Install failed',
      installBatch: async ({ plugins }) => {
        const id = plugins[0].pluginId;
        calledForReject.push(id);
        if (id === 't1') return { installed: [{ pluginId: 't1' }], failed: [] };
        if (id === 't2') {
          throw {
            code: 500,
            statusText: 'error',
            errorType: 'UserError',
            message: 'Bad package'
          };
        }
        return { installed: [{ pluginId: 't3' }], failed: [] };
      }
    });
    expect(calledForReject).toEqual(['t1', 't2']);
    expect(rejectResult).toEqual({
      confirmedSuccessCount: 1,
      confirmedFailures: [{ toolId: 't2', reason: 'Bad package' }],
      unknownToolIds: [],
      unexecutedToolIds: ['t3'],
      abortReason: 'Bad package'
    });

    // 2. Plain 500 without business marker on batch 1 is treated as unknown (must readback before retry).
    const calledForPlain500: string[] = [];
    const plain500Result = await executeTeamBatchPluginInstall({
      batches,
      language: 'zh-CN',
      fallbackError: 'Install failed',
      installBatch: async ({ plugins }) => {
        calledForPlain500.push(plugins[0].pluginId);
        throw { code: 500, message: 'Internal Server Error' };
      }
    });
    expect(calledForPlain500).toEqual(['t1']);
    expect(plain500Result).toEqual({
      confirmedSuccessCount: 0,
      confirmedFailures: [],
      unknownToolIds: ['t1'],
      unexecutedToolIds: ['t2', 't3'],
      abortReason: 'Internal Server Error'
    });

    // 3. Transport interruption on batch 1 keeps batch 1 unknown and batches 2/3 unexecuted (never marked Network reset).
    const calledForDrop: string[] = [];
    const dropResult = await executeTeamBatchPluginInstall({
      batches,
      language: 'zh-CN',
      fallbackError: 'Install failed',
      installBatch: async ({ plugins }) => {
        const id = plugins[0].pluginId;
        calledForDrop.push(id);
        throw new Error('Network reset');
      }
    });
    expect(calledForDrop).toEqual(['t1']);
    expect(dropResult).toEqual({
      confirmedSuccessCount: 0,
      confirmedFailures: [],
      unknownToolIds: ['t1'],
      unexecutedToolIds: ['t2', 't3'],
      abortReason: 'Network reset'
    });
  });

  it('preserves confirmed results when refresh fails and reconciles unknown receipts without retrying succeeded items', () => {
    const tools = Array.from({ length: 101 }, (_, index) => ({
      id: `t${index}`,
      name: `Tool ${index}`,
      version: '1.0.0',
      etag: `etag-${index}`,
      type: 'tool' as const
    }));

    // All 101 succeeded, only refresh failed -> status success, 0 retries, selection clears & exits.
    const allOkRefreshFailed = finalizeBatchInstallOutcome({
      targetTools: tools,
      execution: {
        confirmedSuccessCount: 101,
        confirmedFailures: [],
        unknownToolIds: [],
        unexecutedToolIds: []
      },
      refreshedInstalledPlugins: undefined,
      refreshSucceeded: false,
      unexecutedReason: 'Not executed',
      unknownReason: 'Status unknown'
    });
    expect(allOkRefreshFailed.status).toBe('success');
    expect(allOkRefreshFailed.retryableFailures).toEqual([]);
    expect(
      resolveBatchSubmitSelectionUpdate({
        status: allOkRefreshFailed.status,
        submittedIds: tools.map((t) => t.id),
        failedIds: [],
        currentSelectedIds: tools.map((t) => t.id),
        isSameEpoch: true
      })
    ).toEqual({
      shouldUpdateSelection: true,
      nextSelectedIds: [],
      shouldExitBatchMode: true
    });

    // Batch 1 (50) succeeded, batch 2 (50) rejected, batch 3 (1) unexecuted, refresh failed -> only retry 51 IDs.
    const partialRefreshFailed = finalizeBatchInstallOutcome({
      targetTools: tools,
      execution: {
        confirmedSuccessCount: 50,
        confirmedFailures: tools.slice(50, 100).map((t) => ({ toolId: t.id, reason: 'Bad pkg' })),
        unknownToolIds: [],
        unexecutedToolIds: ['t100']
      },
      refreshedInstalledPlugins: undefined,
      refreshSucceeded: false,
      unexecutedReason: 'Not executed',
      unknownReason: 'Status unknown'
    });
    expect(partialRefreshFailed.status).toBe('partial');
    expect(partialRefreshFailed.retryableFailures.map((item) => item.toolId)).toEqual(
      tools.slice(50).map((t) => t.id)
    );

    // Batch 1 (50) lost receipt, refresh confirms t0..t49 match target version & ETag -> only retry t50..t100.
    const confirmedList = tools.slice(0, 50).map((t) => ({
      id: t.id,
      type: 'tool' as const,
      systemToolId: `systemTool-${t.id}`,
      status: PluginStatusEnum.Normal,
      version: t.version,
      etag: t.etag
    }));
    const reconciledOk = finalizeBatchInstallOutcome({
      targetTools: tools,
      execution: {
        confirmedSuccessCount: 0,
        confirmedFailures: [],
        unknownToolIds: tools.slice(0, 50).map((t) => t.id),
        unexecutedToolIds: tools.slice(50).map((t) => t.id),
        abortReason: 'Network reset'
      },
      refreshedInstalledPlugins: {
        ids: new Set(confirmedList.map((i) => i.id)),
        map: new Map(confirmedList.map((i) => [i.id, i])),
        allMap: new Map(confirmedList.map((i) => [i.id, i])),
        list: confirmedList
      },
      refreshSucceeded: true,
      unexecutedReason: 'Not executed',
      unknownReason: 'Status unknown'
    });
    expect(reconciledOk.status).toBe('partial');
    expect(reconciledOk.confirmedSuccessCount).toBe(50);
    expect(reconciledOk.unresolvedUnknownIds).toEqual([]);
    expect(reconciledOk.retryableFailures.map((item) => item.toolId)).toEqual(
      tools.slice(50).map((t) => t.id)
    );

    // Batch 1 (50) lost receipt and refresh failed -> unknown items stay excluded from retryableFailures.
    const unresolvedDrop = finalizeBatchInstallOutcome({
      targetTools: tools,
      execution: {
        confirmedSuccessCount: 0,
        confirmedFailures: [],
        unknownToolIds: tools.slice(0, 50).map((t) => t.id),
        unexecutedToolIds: tools.slice(50).map((t) => t.id),
        abortReason: 'Network reset'
      },
      refreshedInstalledPlugins: undefined,
      refreshSucceeded: false,
      unexecutedReason: 'Not executed',
      unknownReason: 'Status unknown'
    });
    expect(unresolvedDrop.status).toBe('unknown');
    expect(unresolvedDrop.unresolvedUnknownIds).toEqual(tools.slice(0, 50).map((t) => t.id));
    expect(unresolvedDrop.retryableFailures.map((item) => item.toolId)).toEqual(
      tools.slice(50).map((t) => t.id)
    );

    // Positive identity check: target帶 ETag, readback matches version but ETag is missing/empty -> MUST stay unknown!
    const targetWithEtag = [
      { id: 't1', name: 'T1', version: '2.0.0', etag: 'etag-2', type: 'tool' as const }
    ];
    for (const readbackEtag of ['', undefined]) {
      const readbackItem = {
        id: 't1',
        type: 'tool' as const,
        systemToolId: 'systemTool-t1',
        status: PluginStatusEnum.Normal,
        version: '2.0.0',
        etag: readbackEtag
      };
      const missingEtagOutcome = finalizeBatchInstallOutcome({
        targetTools: targetWithEtag,
        execution: {
          confirmedSuccessCount: 0,
          confirmedFailures: [],
          unknownToolIds: ['t1'],
          unexecutedToolIds: []
        },
        refreshedInstalledPlugins: {
          ids: new Set(['t1']),
          map: new Map([['t1', readbackItem]]),
          allMap: new Map([['t1', readbackItem]]),
          list: [readbackItem]
        },
        refreshSucceeded: true,
        unexecutedReason: 'Not executed',
        unknownReason: 'Status unknown'
      });
      expect(missingEtagOutcome.status).toBe('unknown');
      expect(missingEtagOutcome.confirmedSuccessCount).toBe(0);
      expect(missingEtagOutcome.unresolvedUnknownIds).toEqual(['t1']);
    }

    // Matching both version and ETag confirms success positively.
    const matchedItem = {
      id: 't1',
      type: 'tool' as const,
      systemToolId: 'systemTool-t1',
      status: PluginStatusEnum.Normal,
      version: '2.0.0',
      etag: 'etag-2'
    };
    const matchedOutcome = finalizeBatchInstallOutcome({
      targetTools: targetWithEtag,
      execution: {
        confirmedSuccessCount: 0,
        confirmedFailures: [],
        unknownToolIds: ['t1'],
        unexecutedToolIds: []
      },
      refreshedInstalledPlugins: {
        ids: new Set(['t1']),
        map: new Map([['t1', matchedItem]]),
        allMap: new Map([['t1', matchedItem]]),
        list: [matchedItem]
      },
      refreshSucceeded: true,
      unexecutedReason: 'Not executed',
      unknownReason: 'Status unknown'
    });
    expect(matchedOutcome.status).toBe('success');
    expect(matchedOutcome.confirmedSuccessCount).toBe(1);
    expect(matchedOutcome.unresolvedUnknownIds).toEqual([]);

    // Insufficient target evidence (neither version nor etag) stays unknown.
    const emptyTargetOutcome = finalizeBatchInstallOutcome({
      targetTools: [{ id: 't1', name: 'T1', type: 'tool' as const }],
      execution: {
        confirmedSuccessCount: 0,
        confirmedFailures: [],
        unknownToolIds: ['t1'],
        unexecutedToolIds: []
      },
      refreshedInstalledPlugins: {
        ids: new Set(['t1']),
        map: new Map([['t1', matchedItem]]),
        allMap: new Map([['t1', matchedItem]]),
        list: [matchedItem]
      },
      refreshSucceeded: true,
      unexecutedReason: 'Not executed',
      unknownReason: 'Status unknown'
    });
    expect(emptyTargetOutcome.status).toBe('unknown');
    expect(emptyTargetOutcome.confirmedSuccessCount).toBe(0);
  });

  it('classifies admin 500 UserError vs plain 500 consistently with team flow', async () => {
    const urls = [
      'https://mp.example.com/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=t1,t2'
    ];
    expect(isDefinitePluginInstallRejection({ code: 500, errorType: 'UserError' })).toBe(true);
    expect(isDefinitePluginInstallRejection({ code: 500, message: 'Internal Server Error' })).toBe(
      false
    );
    expect(
      isDefinitePluginInstallRejection({
        code: 500,
        zodError: { issues: [{ message: 'missing zh-CN' }] },
        message: 'Response parse failed'
      })
    ).toBe(false);
    expect(
      isDefinitePluginInstallRejection({
        code: 400,
        zodError: { issues: [{ message: 'invalid input' }] },
        message: 'Invalid body'
      })
    ).toBe(true);
    expect(isDefinitePluginInstallRejection({ statusText: 'toString' })).toBe(false);
    expect(isDefinitePluginInstallRejection({ code: 400, message: 'Invalid body' })).toBe(true);
    expect(isDefinitePluginInstallRejection({ code: 429, message: 'Rate limited' })).toBe(false);

    // Post-write 500 with zodError on team batch install MUST go to unknownToolIds (reconcile before retry).
    const teamBatches = buildTeamPluginInstallBatches({
      marketplaceUrl: 'https://mp.example.com',
      toolIds: ['t1', 't2'],
      tools: [
        { id: 't1', name: 'T1', version: '1.0.0', etag: 'etag-1', type: 'tool' },
        { id: 't2', name: 'T2', version: '1.0.0', etag: 'etag-2', type: 'tool' }
      ],
      type: 'tool'
    });
    const postWriteZod500 = await executeTeamBatchPluginInstall({
      batches: teamBatches,
      language: 'zh-CN',
      fallbackError: 'Install failed',
      installBatch: async () => {
        throw {
          code: 500,
          statusText: 'error',
          zodError: { issues: [{ message: 'missing zh-CN' }] },
          message: 'Response schema invalid'
        };
      }
    });
    expect(postWriteZod500.unknownToolIds).toEqual(['t1', 't2']);
    expect(postWriteZod500.confirmedFailures).toEqual([]);
    const t1Committed = {
      id: 't1',
      type: 'tool' as const,
      systemToolId: 'systemTool-t1',
      status: PluginStatusEnum.Normal,
      version: '1.0.0',
      etag: 'etag-1'
    };
    const reconciledAfterZod500 = finalizeBatchInstallOutcome({
      targetTools: [
        { id: 't1', name: 'T1', version: '1.0.0', etag: 'etag-1', type: 'tool' },
        { id: 't2', name: 'T2', version: '1.0.0', etag: 'etag-2', type: 'tool' }
      ],
      execution: postWriteZod500,
      refreshedInstalledPlugins: {
        ids: new Set(['t1']),
        map: new Map([['t1', t1Committed]]),
        allMap: new Map([['t1', t1Committed]]),
        list: [t1Committed]
      },
      refreshSucceeded: true,
      unexecutedReason: 'Not executed',
      unknownReason: 'Status unknown'
    });
    expect(reconciledAfterZod500.status).toBe('unknown');
    expect(reconciledAfterZod500.confirmedSuccessCount).toBe(1);
    expect(reconciledAfterZod500.unresolvedUnknownIds).toEqual(['t2']);
    expect(reconciledAfterZod500.retryableFailures).toEqual([]);

    const userErrResult = await executeAdminBatchPluginInstall({
      downloadUrls: urls,
      toolIds: ['t1', 't2'],
      language: 'en',
      fallbackError: 'Install failed',
      installAdmin: async () => {
        throw {
          code: 500,
          statusText: 'error',
          message: 'Bad package',
          errorType: 'UserError'
        };
      }
    });
    expect(userErrResult).toEqual({
      confirmedFailures: [
        { toolId: 't1', reason: 'Bad package' },
        { toolId: 't2', reason: 'Bad package' }
      ],
      unknownToolIds: [],
      unexecutedToolIds: [],
      confirmedSuccessCount: 0,
      abortReason: 'Bad package'
    });

    const plain500Result = await executeAdminBatchPluginInstall({
      downloadUrls: urls,
      toolIds: ['t1', 't2'],
      language: 'en',
      fallbackError: 'Install failed',
      installAdmin: async () => {
        throw { code: 500, message: 'Internal Server Error' };
      }
    });
    expect(plain500Result).toEqual({
      confirmedFailures: [],
      unknownToolIds: ['t1', 't2'],
      unexecutedToolIds: [],
      confirmedSuccessCount: 0,
      abortReason: 'Internal Server Error'
    });
  });

  it('settles interleaved latest-wins refreshes independently and keeps only the latest state', async () => {
    const deferreds: Array<{
      resolve: (value: string) => void;
      reject: (reason?: unknown) => void;
      promise: Promise<string>;
    }> = [];
    const makeDeferred = () => {
      let resolve!: (value: string) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<string>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      const entry = { resolve, reject, promise };
      deferreds.push(entry);
      return entry;
    };

    const committed: string[] = [];
    const errors: Array<{ error: unknown; showErrorToast: boolean; seq: number }> = [];
    const loadingStates: boolean[] = [];
    const beforeSeqs: number[] = [];

    const load = createLatestWinsLoader<string>({
      fetcher: () => makeDeferred().promise,
      onSuccess: (val) => committed.push(val),
      onError: (error, opts) => errors.push({ error, ...opts }),
      onLoadingChange: (loading) => loadingStates.push(loading)
    });

    // Initial load failure notifies caller with showErrorToast: true.
    expect(load.getLatestSeq()).toBe(0);
    const initialPromise = load({ showErrorToast: true });
    expect(load.getLatestSeq()).toBe(1);
    deferreds[0].reject(new Error('Initial load failed'));
    const initialRes = await initialPromise;
    expect(initialRes.ok).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0].showErrorToast).toBe(true);
    expect(errors[0].seq).toBe(1);

    // Interleaved list (#2) and drawer (#3): #3 settles first, #2 resolves stale later.
    const listPromise = load({
      showErrorToast: false,
      beforeFetch: (seq) => beforeSeqs.push(seq)
    });
    const drawerPromise = load({
      showErrorToast: false,
      beforeFetch: (seq) => beforeSeqs.push(seq)
    });
    expect(load.getLatestSeq()).toBe(3);
    expect(beforeSeqs).toEqual([2, 3]);
    deferreds[2].resolve('drawer-fresh');
    const drawerRes = await drawerPromise;
    deferreds[1].resolve('list-stale');
    const listRes = await listPromise;

    expect(drawerRes).toEqual({ ok: true, data: 'drawer-fresh', isLatest: true, seq: 3 });
    expect(listRes).toEqual({ ok: true, data: 'list-stale', isLatest: false, seq: 2 });
    expect(committed).toEqual(['drawer-fresh']);
    expect(loadingStates[loadingStates.length - 1]).toBe(false);

    // Interleaved list (#4) hangs, drawer (#5) confirms fresh list, then stale #4 rejects:
    // onError must NOT run and committed state must NOT regress.
    const listFailPromise = load({ showErrorToast: false });
    const drawerOkPromise = load({ showErrorToast: false });
    deferreds[4].resolve('drawer-confirmed');
    const drawerOkRes = await drawerOkPromise;
    deferreds[3].reject(new Error('stale refresh failed'));
    const listFailRes = await listFailPromise;

    expect(drawerOkRes).toEqual({ ok: true, data: 'drawer-confirmed', isLatest: true, seq: 5 });
    expect(listFailRes.ok).toBe(false);
    expect(listFailRes.isLatest).toBe(false);
    expect(listFailRes.seq).toBe(4);
    expect(errors).toHaveLength(1);
    expect(committed).toEqual(['drawer-fresh', 'drawer-confirmed']);
    expect(loadingStates[loadingStates.length - 1]).toBe(false);
  });

  it('unifies per-plugin eligibility across initial failure, refresh failure, written-unverified, unknown, failed, and unexecuted states', () => {
    const modTools = [
      { id: 'M', name: 'Mod M', type: 'moderation' as const, installed: false },
      { id: 'N', name: 'Mod N', type: 'moderation' as const, installed: true, update: false }
    ];
    // Moderation initial load failed while tool tab loaded -> all moderation actions blocked.
    expect(
      getMarketplacePluginEligibility({
        tool: modTools[0],
        activeTab: 'moderation',
        isTabLoaded: false,
        isTabError: true,
        pluginWriteStates: new Map()
      })
    ).toEqual({
      status: 'initial-unknown',
      isInFlight: false,
      canInstall: false,
      canUpdate: false,
      canUninstall: false,
      canSelect: false
    });
    expect(
      filterSelectableMarketplaceTools({
        displayTools: modTools,
        activeTab: 'moderation',
        isTabLoaded: false,
        isTabError: true,
        pluginWriteStates: new Map(),
        inFlightKeys: new Set()
      })
    ).toEqual([]);

    // Single-card install A succeeded then refresh failed -> A blocked (written-unverified), untouched B blocked (refresh-failed).
    const toolCards = [
      { id: 'A', name: 'Tool A', type: 'tool' as const, installed: false },
      { id: 'B', name: 'Tool B', type: 'tool' as const, installed: false },
      { id: 'D', name: 'Tool D', type: 'tool' as const, installed: false }
    ];
    const singleWriteStates = new Map([
      [getMarketplacePluginStateKey('tool', 'A'), { status: 'written-unverified' as const, seq: 2 }]
    ]);
    expect(
      getMarketplacePluginEligibility({
        tool: toolCards[0],
        activeTab: 'tool',
        isTabLoaded: true,
        isTabError: true,
        pluginWriteStates: singleWriteStates
      })
    ).toEqual({
      status: 'written-unverified',
      isInFlight: false,
      canInstall: false,
      canUpdate: false,
      canUninstall: false,
      canSelect: false
    });
    expect(
      getMarketplacePluginEligibility({
        tool: toolCards[1],
        activeTab: 'tool',
        isTabLoaded: true,
        isTabError: true,
        pluginWriteStates: singleWriteStates
      })
    ).toEqual({
      status: 'refresh-failed',
      isInFlight: false,
      canInstall: false,
      canUpdate: false,
      canUninstall: false,
      canSelect: false
    });

    // 101-item update: 50 written-unverified (blocked), 50 confirmed-failed (retryable), 1 unexecuted (retryable)
    // even while tab refresh failed.
    const batchTools = Array.from({ length: 101 }, (_, idx) => ({
      id: `t${String(idx + 1).padStart(3, '0')}`,
      name: `Tool ${idx + 1}`,
      type: 'tool' as const,
      installed: true,
      update: true,
      version: '2.0.0',
      etag: `e-${idx + 1}`
    }));
    const batchWriteStates = new Map(
      batchTools.map((tool, idx) => [
        getMarketplacePluginStateKey('tool', tool.id),
        {
          status:
            idx < 50
              ? ('written-unverified' as const)
              : idx < 100
                ? ('confirmed-failed' as const)
                : ('unexecuted' as const),
          seq: 2
        }
      ])
    );
    const retryableFromList = filterSelectableMarketplaceTools({
      displayTools: batchTools,
      activeTab: 'tool',
      isTabLoaded: true,
      isTabError: true,
      pluginWriteStates: batchWriteStates,
      inFlightKeys: new Set()
    });
    expect(retryableFromList).toHaveLength(51);
    expect(retryableFromList[0].id).toBe('t051');
    expect(retryableFromList[50].id).toBe('t101');
    expect(
      getMarketplacePluginEligibility({
        tool: batchTools[50],
        activeTab: 'tool',
        isTabLoaded: true,
        isTabError: true,
        pluginWriteStates: batchWriteStates
      })
    ).toEqual({
      status: 'confirmed-failed',
      isInFlight: false,
      canInstall: false,
      canUpdate: true,
      canUninstall: false,
      canSelect: true
    });
    expect(
      getMarketplacePluginEligibility({
        tool: batchTools[50],
        activeTab: 'tool',
        isTabLoaded: true,
        isTabError: false,
        pluginWriteStates: batchWriteStates
      })
    ).toEqual({
      status: 'confirmed-failed',
      isInFlight: false,
      canInstall: false,
      canUpdate: true,
      canUninstall: true,
      canSelect: true
    });

    // resolveQualifiedBatchUpdateTargets drops ineligible & duplicate IDs and derives both IDs & tools together.
    const qualified = resolveQualifiedBatchUpdateTargets({
      requestedToolIds: ['t001', 't051', 't051', 't101'],
      updatableTools: retryableFromList
    });
    expect(qualified.toolIds).toEqual(['t051', 't101']);
    expect(qualified.tools.map((tool) => tool.id)).toEqual(['t051', 't101']);

    // While A/B are in flight, only D counts as visibly selected and cross-tab keys never collide.
    const inFlightKeys = new Set([
      getMarketplacePluginStateKey('tool', 'A'),
      getMarketplacePluginStateKey('tool', 'B')
    ]);
    const selectableWhileInFlight = filterSelectableMarketplaceTools({
      displayTools: toolCards,
      activeTab: 'tool',
      isTabLoaded: true,
      isTabError: false,
      pluginWriteStates: new Map(),
      inFlightKeys
    });
    expect(selectableWhileInFlight.map((t) => t.id)).toEqual(['D']);

    // Cross-entry in-flight mutex: A in-flight blocks A across list/detail/drawer while B and moderation:A stay independently operable.
    const updatablePair = [
      { id: 'A', name: 'Tool A', type: 'tool' as const, installed: true, update: true },
      { id: 'B', name: 'Tool B', type: 'tool' as const, installed: true, update: true }
    ];
    const inFlightA = new Set([getMarketplacePluginStateKey('tool', 'A')]);
    expect(
      getMarketplacePluginEligibility({
        tool: updatablePair[0],
        activeTab: 'tool',
        isTabLoaded: true,
        isTabError: false,
        pluginWriteStates: new Map(),
        inFlightKeys: inFlightA
      })
    ).toEqual({
      status: 'eligible-update',
      isInFlight: true,
      canInstall: false,
      canUpdate: false,
      canUninstall: false,
      canSelect: false
    });
    expect(
      getMarketplacePluginEligibility({
        tool: updatablePair[1],
        activeTab: 'tool',
        isTabLoaded: true,
        isTabError: false,
        pluginWriteStates: new Map(),
        inFlightKeys: inFlightA
      })
    ).toEqual({
      status: 'eligible-update',
      isInFlight: false,
      canInstall: false,
      canUpdate: true,
      canUninstall: true,
      canSelect: true
    });
    expect(
      getMarketplacePluginEligibility({
        tool: {
          id: 'A',
          name: 'Mod A',
          type: 'moderation' as const,
          installed: true,
          update: true
        },
        activeTab: 'moderation',
        isTabLoaded: true,
        isTabError: false,
        pluginWriteStates: new Map(),
        inFlightKeys: inFlightA
      })
    ).toEqual({
      status: 'eligible-update',
      isInFlight: false,
      canInstall: false,
      canUpdate: true,
      canUninstall: true,
      canSelect: true
    });
    const drawerLiveTargets = resolveQualifiedBatchUpdateTargets({
      requestedToolIds: ['A', 'B'],
      updatableTools: updatablePair.filter(
        (tool) =>
          getMarketplacePluginEligibility({
            tool,
            activeTab: 'tool',
            isTabLoaded: true,
            isTabError: false,
            pluginWriteStates: new Map(),
            inFlightKeys: inFlightA
          }).canUpdate
      )
    });
    expect(drawerLiveTargets.toolIds).toEqual(['B']);
    expect(drawerLiveTargets.tools.map((tool) => tool.id)).toEqual(['B']);
  });

  it('preserves failed tab records during admin partial read through display, filter, detail, drawer, and recovery', () => {
    const installedA = {
      id: 'A',
      type: 'tool' as const,
      systemToolId: 'systemTool-A',
      status: PluginStatusEnum.Normal,
      version: '1.0.0',
      etag: 'etag-a-1'
    };
    const installedB = {
      id: 'B',
      type: 'tool' as const,
      systemToolId: 'systemTool-B',
      status: PluginStatusEnum.Normal,
      version: '1.0.0',
      etag: 'etag-b-1'
    };
    const installedM = {
      id: 'M',
      type: 'moderation' as const,
      systemToolId: 'M',
      status: PluginStatusEnum.Normal,
      version: '1.0.0',
      etag: 'etag-m-1'
    };
    const initialList: MarketplaceDisplayInstalledPlugin[] = [installedA, installedB, installedM];
    const initialInstalled = {
      ids: new Set(initialList.map((item) => item.id)),
      map: new Map<string, MarketplaceDisplayInstalledPlugin>(
        initialList.map((item) => [item.id, item])
      ),
      allMap: new Map<string, MarketplaceDisplayInstalledPlugin>(
        initialList.map((item) => [item.id, item])
      ),
      list: initialList,
      tabErrors: createMarketplaceTabRecord(false),
      tabErrorReason: undefined
    };

    // Admin partial refresh: tool list fails (empty incoming tool records), moderation & externalDataset succeed.
    const partialList: MarketplaceDisplayInstalledPlugin[] = [installedM];
    const partialIncoming = {
      ids: new Set(['M']),
      map: new Map<string, MarketplaceDisplayInstalledPlugin>([['M', installedM]]),
      allMap: new Map<string, MarketplaceDisplayInstalledPlugin>([['M', installedM]]),
      list: partialList,
      tabErrors: { tool: true, moderation: false, externalDataset: false },
      tabErrorReason: new Error('tool list failed')
    };
    const mergedAfterPartialFail = mergeInstalledPluginsByTab({
      previous: initialInstalled,
      incoming: partialIncoming
    });

    expect(mergedAfterPartialFail.tabErrors).toEqual({
      tool: true,
      moderation: false,
      externalDataset: false
    });
    expect(mergedAfterPartialFail.list.map((item) => `${item.type}:${item.id}`).sort()).toEqual([
      'moderation:M',
      'tool:A',
      'tool:B'
    ]);

    const marketplaceToolItems = [
      {
        id: 'A',
        toolId: 'A',
        pluginId: 'A',
        type: 'tool' as const,
        version: '2.0.0',
        etag: 'etag-a-2',
        isToolset: false,
        hasSecret: false,
        name: { en: 'Tool A' },
        description: { en: 'Tool A desc' },
        icon: 'a.svg',
        downloadCount: 1,
        downloadUrl: 'https://mp.example.com/a.pkg'
      },
      {
        id: 'B',
        toolId: 'B',
        pluginId: 'B',
        type: 'tool' as const,
        version: '2.0.0',
        etag: 'etag-b-2',
        isToolset: false,
        hasSecret: false,
        name: { en: 'Tool B' },
        description: { en: 'Tool B desc' },
        icon: 'b.svg',
        downloadCount: 2,
        downloadUrl: 'https://mp.example.com/b.pkg'
      }
    ];

    const writeStatesAfterPartial = reconcilePluginWriteStatesAfterLoad({
      prev: new Map([
        [
          getMarketplacePluginStateKey('tool', 'A'),
          { status: 'written-unverified' as const, seq: 2, targetVersion: '2.0.0' }
        ],
        [
          getMarketplacePluginStateKey('tool', 'B'),
          { status: 'confirmed-failed' as const, seq: 2, targetVersion: '2.0.0' }
        ]
      ]),
      loadedSeq: 2,
      tabErrors: mergedAfterPartialFail.tabErrors,
      installedPlugins: mergedAfterPartialFail,
      isManual: false
    });

    // Display cards retain installed=true & update=true for both A and B; uninstalled-only filter hides both.
    const allCards = buildMarketplaceDisplayTools({
      tools: marketplaceToolItems,
      allTags: [],
      language: 'en',
      installedFilter: false,
      systemInstalledPlugins: mergedAfterPartialFail
    });
    expect(allCards.map((c) => ({ id: c.id, installed: c.installed, update: c.update }))).toEqual([
      { id: 'A', installed: true, update: true },
      { id: 'B', installed: true, update: true }
    ]);
    const uninstalledOnlyCards = buildMarketplaceDisplayTools({
      tools: marketplaceToolItems,
      allTags: [],
      language: 'en',
      installedFilter: true,
      systemInstalledPlugins: mergedAfterPartialFail
    });
    expect(uninstalledOnlyCards).toEqual([]);

    // Eligibility blocks A (written-unverified) and keeps ONLY B in update-retry mode (not install!).
    const eligibilityA = getMarketplacePluginEligibility({
      tool: allCards[0],
      activeTab: 'tool',
      isTabLoaded: true,
      isTabError: true,
      pluginWriteStates: writeStatesAfterPartial
    });
    const eligibilityB = getMarketplacePluginEligibility({
      tool: allCards[1],
      activeTab: 'tool',
      isTabLoaded: true,
      isTabError: true,
      pluginWriteStates: writeStatesAfterPartial
    });
    expect(eligibilityA).toEqual({
      status: 'written-unverified',
      isInFlight: false,
      canInstall: false,
      canUpdate: false,
      canUninstall: false,
      canSelect: false
    });
    expect(eligibilityB).toEqual({
      status: 'confirmed-failed',
      isInFlight: false,
      canInstall: false,
      canUpdate: true,
      canUninstall: false,
      canSelect: true
    });

    // Main list selectable tools & BatchUpdateDrawer rows/targets both contain ONLY B.
    const selectableFromList = filterSelectableMarketplaceTools({
      displayTools: allCards,
      activeTab: 'tool',
      isTabLoaded: true,
      isTabError: true,
      pluginWriteStates: writeStatesAfterPartial
    });
    expect(selectableFromList.map((tool) => tool.id)).toEqual(['B']);
    const drawerRows = allCards.filter(
      (tool) =>
        getMarketplacePluginEligibility({
          tool,
          activeTab: 'tool',
          isTabLoaded: true,
          isTabError: true,
          pluginWriteStates: writeStatesAfterPartial
        }).canUpdate
    );
    expect(drawerRows.map((tool) => tool.id)).toEqual(['B']);
    expect(
      resolveQualifiedBatchUpdateTargets({
        requestedToolIds: ['A', 'B'],
        updatableTools: drawerRows
      }).toolIds
    ).toEqual(['B']);

    // Initial load partial failure (no previous reliable moderation cache): moderation stays empty and does not inherit tool with same ID.
    const initialModList: MarketplaceDisplayInstalledPlugin[] = [installedA];
    const initialModerationFail = mergeInstalledPluginsByTab({
      previous: undefined,
      incoming: {
        ids: new Set(['A']),
        map: new Map<string, MarketplaceDisplayInstalledPlugin>([['A', installedA]]),
        allMap: new Map<string, MarketplaceDisplayInstalledPlugin>([['A', installedA]]),
        list: initialModList,
        tabErrors: { tool: false, moderation: true, externalDataset: false },
        tabErrorReason: new Error('moderation failed')
      }
    });
    const sameIdModCards = buildMarketplaceDisplayTools({
      tools: [
        {
          ...marketplaceToolItems[0],
          type: 'moderation' as const
        }
      ],
      allTags: [],
      language: 'en',
      systemInstalledPlugins: initialModerationFail
    });
    expect(sameIdModCards[0].installed).toBe(false);

    // Recovery refresh succeeds with A at 2.0.0 and B still at 1.0.0.
    const recoveredA = { ...installedA, version: '2.0.0', etag: 'etag-a-2' };
    const recoveredList: MarketplaceDisplayInstalledPlugin[] = [recoveredA, installedB, installedM];
    const recovered = mergeInstalledPluginsByTab({
      previous: mergedAfterPartialFail,
      incoming: {
        ids: new Set(recoveredList.map((item) => item.id)),
        map: new Map<string, MarketplaceDisplayInstalledPlugin>(
          recoveredList.map((item) => [item.id, item])
        ),
        allMap: new Map<string, MarketplaceDisplayInstalledPlugin>(
          recoveredList.map((item) => [item.id, item])
        ),
        list: recoveredList,
        tabErrors: createMarketplaceTabRecord(false),
        tabErrorReason: undefined
      }
    });
    const clearedStates = reconcilePluginWriteStatesAfterLoad({
      prev: writeStatesAfterPartial,
      loadedSeq: 3,
      tabErrors: recovered.tabErrors,
      installedPlugins: recovered,
      isManual: true
    });
    expect(clearedStates.size).toBe(0);
    const recoveredCards = buildMarketplaceDisplayTools({
      tools: marketplaceToolItems,
      allTags: [],
      language: 'en',
      systemInstalledPlugins: recovered
    });
    expect(
      recoveredCards.map((c) => ({ id: c.id, installed: c.installed, update: c.update }))
    ).toEqual([
      { id: 'A', installed: true, update: false },
      { id: 'B', installed: true, update: true }
    ]);
  });

  it('distinguishes loading, none, unknown, refresh-failed, and load-failed installed banner states', () => {
    const writtenUnverifiedMap = new Map([
      [getMarketplacePluginStateKey('tool', 'A'), { status: 'written-unverified' as const, seq: 2 }]
    ]);
    const outcomeUnknownMap = new Map([
      [getMarketplacePluginStateKey('tool', 'A'), { status: 'outcome-unknown' as const, seq: 2 }]
    ]);
    const otherTabUnverifiedMap = new Map([
      [
        getMarketplacePluginStateKey('moderation', 'M'),
        { status: 'written-unverified' as const, seq: 2 }
      ]
    ]);

    // 1. Pending post-write refresh shows loading (never red refresh-failed).
    expect(
      resolveMarketplaceInstalledBannerState({
        activeTab: 'tool',
        isLoadingInstalledPlugins: true,
        isTabLoaded: true,
        isTabError: false,
        pluginWriteStates: writtenUnverifiedMap
      })
    ).toBe('loading');
    // Clean initial page load hides banner.
    expect(
      resolveMarketplaceInstalledBannerState({
        activeTab: 'tool',
        isLoadingInstalledPlugins: true,
        isTabLoaded: false,
        isTabError: false,
        pluginWriteStates: new Map()
      })
    ).toBe('none');

    // 2. Normal readback succeeded -> none.
    expect(
      resolveMarketplaceInstalledBannerState({
        activeTab: 'tool',
        isLoadingInstalledPlugins: false,
        isTabLoaded: true,
        isTabError: false,
        pluginWriteStates: new Map()
      })
    ).toBe('none');

    // 3. Plain 500 + readback succeeded with old version / missing ETag (or readback also failed) -> unknown.
    expect(
      resolveMarketplaceInstalledBannerState({
        activeTab: 'tool',
        isLoadingInstalledPlugins: false,
        isTabLoaded: true,
        isTabError: false,
        pluginWriteStates: outcomeUnknownMap
      })
    ).toBe('unknown');
    expect(
      resolveMarketplaceInstalledBannerState({
        activeTab: 'tool',
        isLoadingInstalledPlugins: false,
        isTabLoaded: true,
        isTabError: true,
        pluginWriteStates: outcomeUnknownMap
      })
    ).toBe('unknown');

    // 4. Real post-write refresh failure -> refresh-failed; initial load failure -> load-failed.
    expect(
      resolveMarketplaceInstalledBannerState({
        activeTab: 'tool',
        isLoadingInstalledPlugins: false,
        isTabLoaded: true,
        isTabError: true,
        pluginWriteStates: writtenUnverifiedMap
      })
    ).toBe('refresh-failed');
    expect(
      resolveMarketplaceInstalledBannerState({
        activeTab: 'tool',
        isLoadingInstalledPlugins: false,
        isTabLoaded: false,
        isTabError: true,
        pluginWriteStates: new Map()
      })
    ).toBe('load-failed');
    // Other tab's write states do not leak into activeTab.
    expect(
      resolveMarketplaceInstalledBannerState({
        activeTab: 'tool',
        isLoadingInstalledPlugins: false,
        isTabLoaded: true,
        isTabError: false,
        pluginWriteStates: otherTabUnverifiedMap
      })
    ).toBe('none');
  });

  it('reconciles per-plugin write states only for succeeded tabs and matching unknown outcomes', () => {
    const installedPlugins = {
      ids: new Set(['t1', 't2']),
      map: new Map([
        [
          't1',
          {
            id: 't1',
            type: 'tool' as const,
            systemToolId: 'systemTool-t1',
            status: PluginStatusEnum.Normal,
            version: '2.0.0',
            etag: 'e-2'
          }
        ],
        [
          't2',
          {
            id: 't2',
            type: 'tool' as const,
            systemToolId: 'systemTool-t2',
            status: PluginStatusEnum.Normal,
            version: '1.0.0',
            etag: ''
          }
        ]
      ]),
      allMap: new Map(),
      list: [
        {
          id: 't1',
          type: 'tool' as const,
          systemToolId: 'systemTool-t1',
          status: PluginStatusEnum.Normal,
          version: '2.0.0',
          etag: 'e-2'
        },
        {
          id: 't2',
          type: 'tool' as const,
          systemToolId: 'systemTool-t2',
          status: PluginStatusEnum.Normal,
          version: '1.0.0',
          etag: ''
        }
      ]
    };

    const prev = new Map([
      [
        getMarketplacePluginStateKey('tool', 't0'),
        { status: 'written-unverified' as const, seq: 2 }
      ],
      [
        getMarketplacePluginStateKey('tool', 't1'),
        { status: 'outcome-unknown' as const, seq: 2, targetVersion: '2.0.0', targetEtag: 'e-2' }
      ],
      [
        getMarketplacePluginStateKey('tool', 't2'),
        { status: 'outcome-unknown' as const, seq: 2, targetVersion: '2.0.0', targetEtag: 'e-2' }
      ],
      [
        getMarketplacePluginStateKey('tool', 't3'),
        { status: 'written-unverified' as const, seq: 4 }
      ],
      [
        getMarketplacePluginStateKey('moderation', 'm1'),
        { status: 'written-unverified' as const, seq: 2 }
      ]
    ]);

    const autoReconciled = reconcilePluginWriteStatesAfterLoad({
      prev,
      loadedSeq: 3,
      tabErrors: { tool: false, moderation: true, externalDataset: false },
      installedPlugins,
      isManual: false
    });
    // t0 cleared (succeeded tab, seq<=3), t1 cleared (version+etag match),
    // t2 kept (unmatched outcome-unknown), t3 kept (newer write seq=4), m1 kept (moderation tab failed).
    expect(Array.from(autoReconciled.keys()).sort()).toEqual([
      'moderation:m1',
      'tool:t2',
      'tool:t3'
    ]);

    const manualReconciled = reconcilePluginWriteStatesAfterLoad({
      prev,
      loadedSeq: 4,
      tabErrors: createMarketplaceTabRecord(false),
      installedPlugins,
      isManual: true
    });
    expect(Array.from(manualReconciled.keys())).toEqual([]);
  });

  it('preserves externalDataset cache and write states when tool list succeeds and externalDataset list fails', () => {
    expect(parseMarketplacePluginStateKey('externalDataset:dify-kb')).toEqual({
      type: 'externalDataset',
      id: 'dify-kb'
    });
    expect(parseMarketplacePluginStateKey('moderation:mod-a')).toEqual({
      type: 'moderation',
      id: 'mod-a'
    });
    expect(parseMarketplacePluginStateKey('tool:tool-a')).toEqual({
      type: 'tool',
      id: 'tool-a'
    });

    const installedTool: MarketplaceDisplayInstalledPlugin = {
      id: 'shared-id',
      type: 'tool',
      systemToolId: 'systemTool-shared-id',
      status: PluginStatusEnum.Normal,
      version: '1.0.0',
      etag: 'etag-tool-1'
    };
    const installedExt: MarketplaceDisplayInstalledPlugin = {
      id: 'dify-kb',
      type: 'externalDataset',
      systemToolId: 'dify-kb',
      status: PluginStatusEnum.Normal,
      version: '1.0.0',
      etag: 'etag-ext-1'
    };

    const initialList = [installedTool, installedExt];
    const initial = {
      ids: new Set(initialList.map((i) => i.id)),
      map: new Map(initialList.map((i) => [i.id, i])),
      allMap: new Map(initialList.map((i) => [i.id, i])),
      list: initialList,
      tabErrors: createMarketplaceTabRecord(false),
      tabErrorReason: undefined
    };

    const extError = new Error('external dataset down');
    const mergedPartial = mergeInstalledPluginsByTab({
      previous: initial,
      incoming: {
        ids: new Set([installedTool.id]),
        map: new Map([[installedTool.id, installedTool]]),
        allMap: new Map([[installedTool.id, installedTool]]),
        list: [installedTool],
        tabErrors: { tool: false, moderation: false, externalDataset: true },
        tabErrorReasons: { tool: undefined, moderation: undefined, externalDataset: extError },
        tabErrorReason: extError
      }
    });

    expect(mergedPartial.list.map((item) => `${item.type}:${item.id}`).sort()).toEqual([
      'externalDataset:dify-kb',
      'tool:shared-id'
    ]);
    expect(mergedPartial.tabErrorReasons?.externalDataset).toBe(extError);

    const prevStates = new Map([
      [
        getMarketplacePluginStateKey('tool', 'shared-id'),
        { status: 'written-unverified' as const, seq: 2 }
      ],
      [
        getMarketplacePluginStateKey('externalDataset', 'dify-kb'),
        { status: 'written-unverified' as const, seq: 2, targetVersion: '2.0.0' }
      ],
      [
        getMarketplacePluginStateKey('externalDataset', 'ragflow-kb'),
        { status: 'outcome-unknown' as const, seq: 2, targetVersion: '2.0.0' }
      ]
    ]);
    const reconciled = reconcilePluginWriteStatesAfterLoad({
      prev: prevStates,
      loadedSeq: 2,
      tabErrors: mergedPartial.tabErrors,
      installedPlugins: mergedPartial,
      isManual: false
    });
    // Tool succeeded -> cleared; externalDataset failed -> both entries stay preserved!
    expect(Array.from(reconciled.keys()).sort()).toEqual([
      'externalDataset:dify-kb',
      'externalDataset:ragflow-kb'
    ]);

    // buildMarketplaceDisplayTools with activeTab: 'externalDataset' hides tools & matches installed externalDataset.
    const extCards = buildMarketplaceDisplayTools({
      tools: [
        {
          id: 'shared-id',
          toolId: 'shared-id',
          pluginId: 'shared-id',
          type: 'tool',
          version: '2.0.0',
          etag: 'etag-tool-2',
          isToolset: false,
          hasSecret: false,
          name: { en: 'Tool' },
          description: { en: 'Tool' },
          icon: '',
          downloadCount: 1,
          downloadUrl: 'https://mp.example.com/tool.pkg'
        },
        {
          id: 'dify-kb',
          toolId: 'dify-kb',
          pluginId: 'dify-kb',
          type: 'externalDataset',
          version: '2.0.0',
          etag: 'etag-ext-2',
          isToolset: false,
          hasSecret: false,
          name: { en: 'Dify KB' },
          description: { en: 'Dify' },
          icon: '',
          downloadCount: 1,
          downloadUrl: 'https://mp.example.com/dify.pkg'
        }
      ],
      allTags: [],
      language: 'en',
      activeTab: 'externalDataset',
      systemInstalledPlugins: mergedPartial
    });
    expect(extCards).toHaveLength(1);
    expect(extCards[0]).toMatchObject({
      id: 'dify-kb',
      type: 'externalDataset',
      installed: true,
      update: true
    });
    expect(
      getMarketplacePluginEligibility({
        tool: extCards[0],
        activeTab: 'externalDataset',
        isTabLoaded: true,
        isTabError: true,
        pluginWriteStates: reconciled
      }).status
    ).toBe('written-unverified');
  });
});

describe('marketplace installed plugin cache', () => {
  it('removes a soft-uninstalled plugin from active collections while retaining it in allMap', () => {
    const result = updateMarketplaceInstalledPluginStatus({
      data: createInstalledPlugins(),
      pluginId: 'weather',
      status: PluginStatusEnum.Offline
    });

    expect(result?.ids).toEqual(new Set());
    expect(result?.map).toEqual(new Map());
    expect(result?.list).toEqual([]);
    expect(result?.allMap.get('weather')?.status).toBe(PluginStatusEnum.Offline);
  });

  it('restores a soft-uninstalled plugin from the retained allMap entry', () => {
    const offline = updateMarketplaceInstalledPluginStatus({
      data: createInstalledPlugins(),
      pluginId: 'weather',
      status: PluginStatusEnum.Offline
    });
    const result = updateMarketplaceInstalledPluginStatus({
      data: offline,
      pluginId: 'weather',
      status: PluginStatusEnum.Normal
    });

    expect(result?.ids).toEqual(new Set(['weather']));
    expect(result?.map.get('weather')?.status).toBe(PluginStatusEnum.Normal);
    expect(result?.list).toHaveLength(1);
  });
});

describe('comparePluginVersion', () => {
  it('compares semver versions including prereleases and v-prefixes', () => {
    expect(comparePluginVersion('1.2.0', '1.1.9')).toBeGreaterThan(0);
    expect(comparePluginVersion('v1.0.10', '1.0.2')).toBeGreaterThan(0);
    expect(comparePluginVersion('1.0.0', '1.0.0-beta.1')).toBeGreaterThan(0);
    expect(comparePluginVersion('1.0.0-beta.2', '1.0.0-beta.10')).toBeLessThan(0);
    expect(comparePluginVersion('1.0.0', '1.0.0')).toBe(0);
    expect(comparePluginVersion('latest', '1.0.0')).toBeUndefined();
  });
});

describe('hasMarketplaceToolUpdate', () => {
  it('detects updates when marketplace semver is newer', () => {
    expect(
      hasMarketplaceToolUpdate({
        installedVersion: '1.0.0',
        installedEtag: 'etag-1',
        marketplaceVersion: '1.0.1',
        marketplaceEtag: 'etag-2'
      })
    ).toBe(true);
  });

  it('does not prompt downgrade when installed semver is newer than marketplace', () => {
    expect(
      hasMarketplaceToolUpdate({
        installedVersion: '1.1.0',
        installedEtag: 'etag-2',
        marketplaceVersion: '1.0.0',
        marketplaceEtag: 'etag-1'
      })
    ).toBe(false);
  });

  it('detects same-version package replacements when both etags exist and differ', () => {
    expect(
      hasMarketplaceToolUpdate({
        installedVersion: '1.0.0',
        installedEtag: 'etag-old',
        marketplaceVersion: '1.0.0',
        marketplaceEtag: 'etag-new'
      })
    ).toBe(true);
    expect(
      hasMarketplaceToolUpdate({
        installedVersion: '1.0.0',
        installedEtag: 'etag-same',
        marketplaceVersion: '1.0.0',
        marketplaceEtag: 'etag-same'
      })
    ).toBe(false);
  });

  it('requires non-empty installed etag to treat same-version packages as updatable', () => {
    expect(
      hasMarketplaceToolUpdate({
        installedVersion: '1.0.0',
        installedEtag: '',
        marketplaceVersion: '1.0.0',
        marketplaceEtag: 'etag-new'
      })
    ).toBe(false);
  });

  it('falls back to string inequality for non-semver versions', () => {
    expect(
      hasMarketplaceToolUpdate({
        installedVersion: '2026.01',
        marketplaceVersion: '2026.02'
      })
    ).toBe(true);
    expect(
      hasMarketplaceToolUpdate({
        installedVersion: '',
        marketplaceVersion: '1.0.0'
      })
    ).toBe(true);
  });
});

describe('marketplace install failure helpers', () => {
  it('parses team install failure arrays from plain strings, responseError objects, and structured data', () => {
    const failed = [{ url: 'url-1', reason: { en: 'Install failed', 'zh-CN': '安装失败' } }];

    expect(parseTeamInstallFailure(JSON.stringify(failed))).toEqual(failed);
    expect(
      parseTeamInstallFailure({
        code: 500,
        statusText: 'error',
        message: JSON.stringify(failed),
        data: null
      })
    ).toEqual(failed);
    expect(parseTeamInstallFailure({ data: { failed } })).toEqual(failed);
    expect(parseTeamInstallFailure({ code: 500, message: 'plain error' })).toBeUndefined();
    expect(parseTeamInstallFailure('[invalid json')).toBeUndefined();
  });

  it('formats deduplicated localized install failure messages and returns undefined when empty', () => {
    expect(
      getInstallFailureMessage({
        installResult: { failed: [] },
        language: 'zh-CN',
        fallback: 'Error'
      })
    ).toBeUndefined();

    expect(
      getInstallFailureMessage({
        installResult: {
          failed: [
            { url: 'url-1', reason: { en: 'Timeout', 'zh-CN': '下载超时' } },
            { url: 'url-2', reason: { en: 'Timeout', 'zh-CN': '下载超时' } },
            { url: 'url-3', reason: { en: 'Invalid pkg', 'zh-CN': '插件包无效' } }
          ]
        },
        language: 'zh-CN',
        fallback: 'Error'
      })
    ).toBe('下载超时; 插件包无效');

    expect(
      getInstallFailureMessage({
        installResult: {
          failed: [{ url: 'url-1', reason: { en: '   ', 'zh-CN': '   ' } }]
        },
        language: 'en',
        fallback: 'Error'
      })
    ).toBe('Error');
  });

  it('extracts readable install error reason from JSON failure payloads and plain errors', () => {
    expect(
      getInstallErrorReason({
        error: {
          code: 500,
          message: JSON.stringify([
            { url: 'url-1', reason: { en: 'Bad pkg', 'zh-CN': '包格式错误' } }
          ])
        },
        language: 'zh-CN',
        fallback: 'Error'
      })
    ).toBe('包格式错误');

    expect(
      getInstallErrorReason({
        error: { code: 500, message: 'Download failed: network error' },
        language: 'en',
        fallback: 'Error'
      })
    ).toBe('Download failed: network error');
  });

  it('summarizes full success, partial success, and full failure through finalizeBatchInstallOutcome', () => {
    const tools = [
      { id: 'tool-1', name: 'Tool 1', version: '1.0.0', etag: 'e1' },
      { id: 'tool-2', name: 'Tool 2', version: '1.0.0', etag: 'e2' }
    ];

    expect(
      finalizeBatchInstallOutcome({
        targetTools: tools,
        execution: {
          confirmedSuccessCount: 2,
          confirmedFailures: [],
          unknownToolIds: [],
          unexecutedToolIds: []
        },
        refreshSucceeded: true,
        unexecutedReason: 'Not executed',
        unknownReason: 'Status unknown'
      })
    ).toEqual({
      status: 'success',
      confirmedSuccessCount: 2,
      retryableFailures: [],
      unresolvedUnknownIds: [],
      firstReason: undefined
    });

    expect(
      finalizeBatchInstallOutcome({
        targetTools: tools,
        execution: {
          confirmedSuccessCount: 1,
          confirmedFailures: [{ toolId: 'tool-2', reason: '安装失败' }],
          unknownToolIds: [],
          unexecutedToolIds: []
        },
        refreshSucceeded: true,
        unexecutedReason: 'Not executed',
        unknownReason: 'Status unknown'
      })
    ).toEqual({
      status: 'partial',
      confirmedSuccessCount: 1,
      retryableFailures: [{ toolId: 'tool-2', reason: '安装失败' }],
      unresolvedUnknownIds: [],
      firstReason: '安装失败'
    });

    expect(
      finalizeBatchInstallOutcome({
        targetTools: tools,
        execution: {
          confirmedSuccessCount: 0,
          confirmedFailures: [
            { toolId: 'tool-1', reason: '下载超时' },
            { toolId: 'tool-2', reason: '校验失败' }
          ],
          unknownToolIds: [],
          unexecutedToolIds: []
        },
        refreshSucceeded: true,
        unexecutedReason: 'Not executed',
        unknownReason: 'Status unknown'
      })
    ).toEqual({
      status: 'error',
      confirmedSuccessCount: 0,
      retryableFailures: [
        { toolId: 'tool-1', reason: '下载超时' },
        { toolId: 'tool-2', reason: '校验失败' }
      ],
      unresolvedUnknownIds: [],
      firstReason: '下载超时'
    });
  });
});
