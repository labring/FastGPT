import { getErrText, getErrorMessage } from '@fastgpt/global/common/error/utils';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import { parseI18nString, selectPluginText } from '@fastgpt/global/common/i18n/utils';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import type { MarketplacePluginType } from '@fastgpt/global/core/plugin/marketplace/type';
import {
  PluginStatusEnum,
  type PluginStatusType,
  type SystemPluginToolTagType
} from '@fastgpt/global/core/plugin/type';
import {
  formatPluginInstallFailureReasons,
  hasMarketplaceToolUpdate
} from '@fastgpt/global/core/plugin/utils';
import type { MarketplaceToolListItemType } from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import type {
  PluginInstallFailureType,
  PluginInstallResultType
} from '@fastgpt/global/sdk/fastgpt-plugin';
import type { ToolCardItemType } from '@fastgpt/web/components/core/plugin/tool/ToolCard';

export type BatchUpdateFailure = {
  toolId: string;
  reason: string;
};

/**
 * 解析团队插件通过 URL 安装/更新时写入团队账本的单一目标包元数据：
 * - 显式选中特定版本时，必须使用该选中版本对应的 `etag`（绝不混用卡片默认版本的 `etag`）；
 * - 仅在未指定版本或选中版本与卡片默认版本一致时，才回退使用卡片默认 `etag`。
 */
export const resolveTeamInstallPackageMetadata = ({
  tool,
  version,
  etag,
  marketplaceVersions
}: {
  tool: Pick<ToolCardItemType, 'id' | 'version' | 'etag' | 'source'>;
  version?: string;
  etag?: string;
  marketplaceVersions?: readonly { toolId: string; version: string; etag?: string }[];
}) => {
  const targetVersion = version || tool.version || '';
  const isSelectedDifferentVersion = Boolean(version && tool.version && version !== tool.version);
  const matchedVersionEtag = version
    ? marketplaceVersions?.find((item) => item.toolId === tool.id && item.version === version)?.etag
    : undefined;
  const targetEtag = etag ?? matchedVersionEtag ?? (isSelectedDifferentVersion ? '' : tool.etag || '');

  return {
    pluginId: tool.id,
    version: targetVersion,
    etag: targetEtag,
    marketplaceToolId: tool.id,
    marketplaceSource: tool.source
  };
};

/** 根据安装后的刷新结果生成详情页安装状态。 */
export const getMarketplaceToolStateAfterInstall = ({
  targetVersion,
  refreshedInstalledVersion
}: {
  targetVersion?: string;
  refreshedInstalledVersion?: string;
}) => ({
  installed: true,
  installedVersion: targetVersion ?? refreshedInstalledVersion,
  update: false
});

/** 判断离线工具是否可以直接重新启用，版本不同或已装版本不兼容时仍需下载安装目标兼容版本。 */
export const shouldReinstallOfflineMarketplaceTool = ({
  isOffline,
  installedVersion,
  installedCompatible,
  targetVersion
}: {
  isOffline: boolean;
  installedVersion?: string;
  installedCompatible?: boolean;
  targetVersion?: string;
}) => isOffline && installedCompatible !== false && installedVersion === targetVersion;

type MarketplaceInstalledPluginItem = {
  id: string;
  status: PluginStatusType;
};

export type MarketplaceInstalledPlugins<T extends MarketplaceInstalledPluginItem> = {
  ids: Set<string>;
  map: Map<string, T>;
  allMap: Map<string, T>;
  list: T[];
};

/** 更新管理员市场页的本地安装缓存，避免软卸载/恢复后重新请求 plugin 列表。 */
export const updateMarketplaceInstalledPluginStatus = <T extends MarketplaceInstalledPluginItem>({
  data,
  pluginId,
  status
}: {
  data?: MarketplaceInstalledPlugins<T>;
  pluginId: string;
  status: PluginStatusType;
}) => {
  if (!data) return data;

  const plugin = data.allMap.get(pluginId);
  if (!plugin) return data;

  const allMap = new Map(data.allMap);
  allMap.set(pluginId, { ...plugin, status });
  const list = Array.from(allMap.values()).filter(
    (item) => item.status !== PluginStatusEnum.Offline
  );

  return {
    ids: new Set(list.map((item) => item.id)),
    map: new Map(list.map((item) => [item.id, item])),
    allMap,
    list
  } satisfies MarketplaceInstalledPlugins<T>;
};

/**
 * 将 plugin-server 按下载地址返回的失败项映射回 marketplace toolId。
 * 下载地址与 toolId 按请求数组下标一一对应，未出现在 failed 中的项目视为更新成功。
 */
export const getBatchUpdateFailures = ({
  toolIds,
  downloadUrls,
  installResult,
  language
}: {
  toolIds: string[];
  downloadUrls: string[];
  installResult: PluginInstallResultType;
  language: string;
}): BatchUpdateFailure[] => {
  const failureByUrl = new Map<string, PluginInstallFailureType>(
    installResult.failed?.map((failure) => [failure.url, failure]) ?? []
  );

  return toolIds.flatMap((toolId, index) => {
    const failure = failureByUrl.get(downloadUrls[index]);
    if (!failure) return [];

    return [
      {
        toolId,
        reason: parseI18nString(failure.reason, language)
      }
    ];
  });
};

const isPluginInstallFailureItem = (value: unknown): value is PluginInstallFailureType =>
  typeof value === 'object' && value !== null && 'url' in value && 'reason' in value;

/**
 * 兼容解析安装异常中可能携带的失败明细列表：
 * - 支持服务端直接返回的结构化 `data.failed`；
 * - 兼容历史/团队接口把 `failed` 数组 JSON 序列化进错误消息字符串或响应体 `message` 的情况。
 */
export const parseTeamInstallFailure = (error: unknown): PluginInstallFailureType[] | undefined => {
  if (typeof error === 'object' && error !== null && 'data' in error) {
    const data = (error as { data?: unknown }).data;
    if (
      typeof data === 'object' &&
      data !== null &&
      'failed' in data &&
      Array.isArray((data as { failed?: unknown }).failed)
    ) {
      const failedList = (data as { failed: unknown[] }).failed;
      if (failedList.every(isPluginInstallFailureItem)) {
        return failedList;
      }
    }
  }

  const rawText = typeof error === 'string' ? error : getErrorMessage(error);
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('[')) return undefined;

  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed) && parsed.every(isPluginInstallFailureItem)) {
      return parsed;
    }
    return undefined;
  } catch {
    return undefined;
  }
};

/** 从安装接口返回的 `failed` 字段中提取去重后的本地化错误文案；无失败项时返回 `undefined`。 */
export const getInstallFailureMessage = ({
  installResult,
  language,
  fallback
}: {
  installResult?: PluginInstallResultType;
  language: string;
  fallback: string;
}): string | undefined => {
  const failed = installResult?.failed;
  if (!failed || failed.length === 0) return undefined;

  return formatPluginInstallFailureReasons({ failed, lang: language }) || fallback;
};

/** 提取插件安装/更新失败的可读错误提示，优先解析结构化 `failed` 明细。 */
export const getInstallErrorReason = ({
  error,
  language,
  fallback
}: {
  error: unknown;
  language: string;
  fallback: string;
}): string => {
  const failed = parseTeamInstallFailure(error);
  if (failed && failed.length > 0) {
    return (
      getInstallFailureMessage({
        installResult: { failed },
        language,
        fallback
      }) ?? fallback
    );
  }

  return getErrText(error, { def: fallback, lang: language as localeType }) || fallback;
};

export type BatchUpdateSummary = {
  status: 'success' | 'partial' | 'error';
  successCount: number;
  failedCount: number;
  firstReason?: string;
};

export type MarketplaceDisplayInstalledPlugin = {
  id: string;
  type: MarketplacePluginType;
  systemToolId: string;
  status: PluginStatusType;
  version?: string;
  etag?: string;
  compatible?: boolean;
};

/**
 * 将已按 HTTP 读取边界归一化后的市场列表项转换为可操作卡片数据：
 * - 跳过当前版本无法识别的未知插件类型（`'unknown'`），避免生成可触发详情或安装/卸载流程的卡片；
 * - 汇总已安装状态、可更新标记与多语言文案。
 */
export const buildMarketplaceDisplayTools = ({
  tools,
  allTags,
  language,
  activeTab,
  installedFilter = false,
  systemInstalledPlugins
}: {
  tools?: readonly MarketplaceToolListItemType[];
  allTags: readonly SystemPluginToolTagType[];
  language: string;
  activeTab?: MarketplacePluginType;
  installedFilter?: boolean;
  systemInstalledPlugins?: MarketplaceInstalledPlugins<MarketplaceDisplayInstalledPlugin>;
}): ToolCardItemType[] => {
  if (!tools) return [];

  return tools
    .flatMap((tool): ToolCardItemType[] => {
      if (tool.type === UNKNOWN_ENUM_VALUE) {
        return [];
      }
      // 兼容旧版未实现 type 筛选的远端市场：防止在外部知识库/内容审核 Tab 下错展示系统工具
      if (activeTab && tool.type !== activeTab) {
        return [];
      }

      const toolId = tool.toolId || tool.pluginId;
      const installedTool =
        systemInstalledPlugins?.list.find(
          (item) => item.id === toolId && item.type === tool.type
        ) ?? systemInstalledPlugins?.map.get(toolId);
      const isInstalled = !!installedTool;
      const isIncompatible = tool.compatible === false;
      const update =
        installedTool && !isIncompatible
          ? hasMarketplaceToolUpdate({
              installedVersion: installedTool.version,
              installedEtag: installedTool.etag,
              installedCompatible: installedTool.compatible,
              marketplaceVersion: tool.version,
              marketplaceEtag: tool.etag
            })
          : false;

      return [
        {
          id: toolId,
          name: selectPluginText(tool.name, language),
          description: selectPluginText(tool.description, language),
          icon: tool.icon,
          author: tool.author || '',
          tags: tool.tags?.map((tag: string) => {
            const currentTag = allTags.find((t) => t.tagId === tag);
            return parseI18nString(currentTag?.tagName || '', language) || '';
          }),
          installed: isInstalled,
          installedVersion: installedTool?.version,
          update,
          version: tool.version,
          etag: tool.etag,
          source: tool.source,
          engines: tool.engines,
          compatible: tool.compatible,
          latestVersion: tool.latestVersion,
          associatedPluginId: installedTool?.systemToolId,
          downloadCount: tool.downloadCount,
          type: tool.type
        }
      ];
    })
    .filter((tool) => (!installedFilter ? true : !tool.installed));
};

/** 汇总批量更新结果，区分全成功、部分成功和全部失败以决定后续 Toast 与抽屉状态。 */
export const summarizeBatchUpdateResult = ({
  totalCount,
  failures
}: {
  totalCount: number;
  failures: BatchUpdateFailure[];
}): BatchUpdateSummary => {
  if (failures.length === 0) {
    return {
      status: 'success',
      successCount: totalCount,
      failedCount: 0,
      firstReason: undefined
    };
  }

  const failedCount = failures.length;
  const successCount = Math.max(0, totalCount - failedCount);

  return {
    status: successCount > 0 ? 'partial' : 'error',
    successCount,
    failedCount,
    firstReason: failures[0]?.reason
  };
};
