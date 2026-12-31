import { describe, expect, it } from 'vitest';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import {
  comparePluginVersion,
  hasMarketplaceToolUpdate
} from '@fastgpt/global/core/plugin/utils';
import {
  buildMarketplaceDisplayTools,
  getBatchUpdateFailures,
  getInstallErrorReason,
  getInstallFailureMessage,
  getMarketplaceToolStateAfterInstall,
  parseTeamInstallFailure,
  resolveTeamInstallPackageMetadata,
  shouldReinstallOfflineMarketplaceTool,
  summarizeBatchUpdateResult,
  updateMarketplaceInstalledPluginStatus
} from '@/web/core/plugin/marketplace/utils';
import { resolveToolDetailActionState } from '@fastgpt/web/components/core/plugin/tool/ToolDetail/compatibility';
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

  it('does not prompt downgrade when installed semver is newer and compatible, but allows update when installed version is incompatible', () => {
    expect(
      hasMarketplaceToolUpdate({
        installedVersion: '1.1.0',
        installedEtag: 'etag-2',
        installedCompatible: true,
        marketplaceVersion: '1.0.0',
        marketplaceEtag: 'etag-1'
      })
    ).toBe(false);
    expect(
      hasMarketplaceToolUpdate({
        installedVersion: '2.0.0',
        installedEtag: 'etag-2',
        installedCompatible: false,
        marketplaceVersion: '1.0.0',
        marketplaceEtag: 'etag-1'
      })
    ).toBe(true);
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

  it('summarizes batch update outcomes across full success, partial success, and full failure', () => {
    expect(summarizeBatchUpdateResult({ totalCount: 2, failures: [] })).toEqual({
      status: 'success',
      successCount: 2,
      failedCount: 0,
      firstReason: undefined
    });

    expect(
      summarizeBatchUpdateResult({
        totalCount: 2,
        failures: [{ toolId: 'tool-2', reason: '安装失败' }]
      })
    ).toEqual({
      status: 'partial',
      successCount: 1,
      failedCount: 1,
      firstReason: '安装失败'
    });

    expect(
      summarizeBatchUpdateResult({
        totalCount: 2,
        failures: [
          { toolId: 'tool-1', reason: '下载超时' },
          { toolId: 'tool-2', reason: '校验失败' }
        ]
      })
    ).toEqual({
      status: 'error',
      successCount: 0,
      failedCount: 2,
      firstReason: '下载超时'
    });
  });

  it('forwards engines/compatible/latestVersion and suppresses update flag when incompatible', () => {
    const cards = buildMarketplaceDisplayTools({
      tools: [
        {
          type: 'tool',
          id: 'tool-new',
          toolId: 'tool-new',
          pluginId: 'tool-new',
          version: '2.0.0',
          etag: 'e2',
          isToolset: false,
          hasSecret: false,
          name: { en: 'New Tool', 'zh-CN': '新工具' },
          description: { en: 'Desc', 'zh-CN': '简介' },
          icon: 'icon.svg',
          downloadCount: 10,
          downloadUrl: 'https://cdn.example.com/tool-new.pkg',
          engines: { pluginServer: '>=1.5.0' },
          compatible: false,
          latestVersion: '2.0.0'
        }
      ],
      allTags: [],
      language: 'zh-CN',
      systemInstalledPlugins: {
        ids: new Set(['tool-new']),
        map: new Map([
          [
            'tool-new',
            {
              id: 'tool-new',
              systemToolId: 'systemTool-tool-new',
              type: 'tool',
              status: PluginStatusEnum.Normal,
              version: '1.0.0',
              etag: 'e1'
            }
          ]
        ]),
        allMap: new Map(),
        list: [
          {
            id: 'tool-new',
            systemToolId: 'systemTool-tool-new',
            type: 'tool',
            status: PluginStatusEnum.Normal,
            version: '1.0.0',
            etag: 'e1'
          }
        ]
      }
    });

    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      id: 'tool-new',
      installedVersion: '1.0.0',
      compatible: false,
      engines: { pluginServer: '>=1.5.0' },
      latestVersion: '2.0.0',
      update: false
    });
  });

  it('marks incompatible installed plugin as updatable when marketplace has a compatible version', () => {
    const cards = buildMarketplaceDisplayTools({
      tools: [
        {
          type: 'tool',
          id: 'tool-downgraded',
          toolId: 'tool-downgraded',
          pluginId: 'tool-downgraded',
          version: '1.0.0',
          etag: 'e1-compat',
          source: 'official',
          isToolset: false,
          hasSecret: false,
          downloadUrl: 'https://marketplace.example/tool-downgraded-1.0.0.pkg',
          name: { en: 'Downgraded Tool' },
          description: { en: 'desc' },
          icon: '',
          tags: [],
          downloadCount: 0,
          engines: { pluginServer: '>=1.3.0' },
          compatible: true,
          latestVersion: '2.0.0'
        }
      ],
      allTags: [],
      language: 'en',
      systemInstalledPlugins: {
        ids: new Set(['tool-downgraded']),
        map: new Map([
          [
            'tool-downgraded',
            {
              id: 'tool-downgraded',
              systemToolId: 'systemTool-tool-downgraded',
              type: 'tool',
              status: PluginStatusEnum.Normal,
              version: '2.0.0',
              etag: 'e2-incompat',
              compatible: false
            }
          ]
        ]),
        allMap: new Map(),
        list: [
          {
            id: 'tool-downgraded',
            systemToolId: 'systemTool-tool-downgraded',
            type: 'tool',
            status: PluginStatusEnum.Normal,
            version: '2.0.0',
            etag: 'e2-incompat',
            compatible: false
          }
        ]
      }
    });

    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      id: 'tool-downgraded',
      installed: true,
      installedVersion: '2.0.0',
      version: '1.0.0',
      compatible: true,
      update: true
    });
  });

  it('computes ToolDetailDrawer action buttons without an explicit switch button across incompatible, upgrade, and recovery cases', () => {
    // 场景 #7/#8：已安装且当前查看版本不兼容 -> 不误显禁用「更新」，仅保留「卸载」
    expect(
      resolveToolDetailActionState({
        mode: 'admin',
        isInstalled: true,
        isCurrentVersionInstalled: true,
        isCurrentVersionIncompatible: true,
        isLatestVersionSelected: true,
        hasAvailableUpdate: false,
        showActionButton: false,
        hasOnUpdate: true,
        hasOnDelete: true
      })
    ).toEqual({
      showInstallButton: false,
      showUpdateButton: false,
      showUninstallButton: true
    });

    // 已装兼容版 1.1.0，下拉查看历史兼容版 1.0.0 -> 不展示显式切换按钮，仅保留「卸载」
    expect(
      resolveToolDetailActionState({
        mode: 'admin',
        isInstalled: true,
        isCurrentVersionInstalled: false,
        isCurrentVersionIncompatible: false,
        isLatestVersionSelected: false,
        hasAvailableUpdate: false,
        showActionButton: false,
        hasOnUpdate: true,
        hasOnDelete: true
      })
    ).toEqual({
      showInstallButton: false,
      showUpdateButton: false,
      showUninstallButton: true
    });

    // 场景 #5 / 服务降级兼容恢复：已装 1.0.0（或已装不兼容 2.0.0），当前查看最新兼容版且 hasAvailableUpdate 为 true -> 显示「更新」+「卸载」
    expect(
      resolveToolDetailActionState({
        mode: 'admin',
        isInstalled: true,
        isCurrentVersionInstalled: false,
        isCurrentVersionIncompatible: false,
        isLatestVersionSelected: true,
        hasAvailableUpdate: true,
        showActionButton: false,
        hasOnUpdate: true,
        hasOnDelete: true
      })
    ).toEqual({
      showInstallButton: false,
      showUpdateButton: true,
      showUninstallButton: true
    });

    // 同版本 ETag 覆盖更新：当前版本已安装且 hasAvailableUpdate 为 true -> 显示「更新」
    expect(
      resolveToolDetailActionState({
        mode: 'admin',
        isInstalled: true,
        isCurrentVersionInstalled: true,
        isCurrentVersionIncompatible: false,
        isLatestVersionSelected: true,
        hasAvailableUpdate: true,
        showActionButton: false,
        hasOnUpdate: true,
        hasOnDelete: true
      })
    ).toEqual({
      showInstallButton: false,
      showUpdateButton: true,
      showUninstallButton: true
    });

    // 场景 #3：未安装且当前版本不兼容 -> 保留「安装」（由组件置灰禁用），不显示「更新」或「卸载」
    expect(
      resolveToolDetailActionState({
        mode: 'admin',
        isInstalled: false,
        isCurrentVersionInstalled: false,
        isCurrentVersionIncompatible: true,
        isLatestVersionSelected: true,
        hasAvailableUpdate: false,
        showActionButton: true,
        hasOnUpdate: true,
        hasOnDelete: true
      })
    ).toEqual({
      showInstallButton: true,
      showUpdateButton: false,
      showUninstallButton: false
    });
  });

  it('keeps selected version and etag aligned for team install and single-item batch update payloads', () => {
    const cardTool = {
      id: 'weather',
      version: '1.1.0',
      etag: 'e11',
      source: 'official'
    };
    const marketplaceVersions = [
      { toolId: 'weather', version: '1.1.0', etag: 'e11' },
      { toolId: 'weather', version: '1.0.0', etag: 'e10' }
    ];

    // 1. 详情抽屉 / 批量抽屉单项选中 1.0.0 并传入该版本记录对应的 e10 -> 载荷为 1.0.0 / e10（绝不混用卡片默认 e11）
    expect(
      resolveTeamInstallPackageMetadata({
        tool: cardTool,
        version: '1.0.0',
        etag: 'e10',
        marketplaceVersions
      })
    ).toEqual({
      pluginId: 'weather',
      version: '1.0.0',
      etag: 'e10',
      marketplaceToolId: 'weather',
      marketplaceSource: 'official'
    });

    // 2. 选版 1.0.0 未显式传 etag 时从同版本目录回查 e10；若版本目录无记录则置空，绝不回退成不同版本的 e11
    expect(
      resolveTeamInstallPackageMetadata({
        tool: cardTool,
        version: '1.0.0',
        marketplaceVersions
      })
    ).toEqual({
      pluginId: 'weather',
      version: '1.0.0',
      etag: 'e10',
      marketplaceToolId: 'weather',
      marketplaceSource: 'official'
    });
    expect(
      resolveTeamInstallPackageMetadata({
        tool: cardTool,
        version: '1.0.0'
      }).etag
    ).toBe('');

    // 3. 未指定版本或直接更新默认最高兼容版 1.1.0 -> 保持 1.1.0 / e11
    expect(
      resolveTeamInstallPackageMetadata({
        tool: cardTool,
        version: '1.1.0',
        marketplaceVersions
      })
    ).toEqual({
      pluginId: 'weather',
      version: '1.1.0',
      etag: 'e11',
      marketplaceToolId: 'weather',
      marketplaceSource: 'official'
    });
  });
});
