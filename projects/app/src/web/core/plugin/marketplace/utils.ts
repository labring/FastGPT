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
import { formatPluginInstallFailureReasons } from '@fastgpt/global/core/plugin/utils';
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

type ParsedSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
};

const SEMVER_REGEX = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

const parseSemver = (version: string): ParsedSemver | undefined => {
  const match = SEMVER_REGEX.exec(version.trim());
  if (!match) return undefined;

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : []
  };
};

const comparePrereleaseIdentifiers = (a: string[], b: string[]): number => {
  if (a.length === 0 && b.length === 0) return 0;
  // 按 SemVer 规范，正式版优先级高于同主次补丁号的预发布版
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;

  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const idA = a[i];
    const idB = b[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;

    const isNumericA = /^\d+$/.test(idA);
    const isNumericB = /^\d+$/.test(idB);
    if (isNumericA && isNumericB) {
      return Number(idA) - Number(idB);
    }
    if (isNumericA !== isNumericB) {
      return isNumericA ? -1 : 1;
    }
    return idA < idB ? -1 : 1;
  }

  return 0;
};

/**
 * 比较两个插件语义化版本号；任一非标准 SemVer 时返回 `undefined`，由调用方回退到字符串对比。
 */
export const comparePluginVersion = (versionA: string, versionB: string): number | undefined => {
  const parsedA = parseSemver(versionA);
  const parsedB = parseSemver(versionB);
  if (!parsedA || !parsedB) return undefined;

  if (parsedA.major !== parsedB.major) return parsedA.major - parsedB.major;
  if (parsedA.minor !== parsedB.minor) return parsedA.minor - parsedB.minor;
  if (parsedA.patch !== parsedB.patch) return parsedA.patch - parsedB.patch;

  return comparePrereleaseIdentifiers(parsedA.prerelease, parsedB.prerelease);
};

/**
 * 判断市场插件相对已安装版本是否存在更新：
 * - 市场版本高于已安装版本时返回 true；
 * - 已安装版本高于市场版本时不提示降级更新；
 * - 同版本时通过双方非空 `etag` 识别同版本包内容替换。
 */
export const hasMarketplaceToolUpdate = ({
  installedVersion,
  installedEtag,
  marketplaceVersion,
  marketplaceEtag
}: {
  installedVersion?: string;
  installedEtag?: string;
  marketplaceVersion?: string;
  marketplaceEtag?: string;
}) => {
  const hasDifferentEtag = Boolean(
    marketplaceEtag && installedEtag && installedEtag !== marketplaceEtag
  );

  if (!marketplaceVersion) {
    return hasDifferentEtag;
  }
  if (!installedVersion) {
    return true;
  }

  const versionDiff = comparePluginVersion(marketplaceVersion, installedVersion);
  if (versionDiff !== undefined) {
    if (versionDiff > 0) return true;
    if (versionDiff < 0) return false;
    return hasDifferentEtag;
  }

  if (installedVersion !== marketplaceVersion) return true;
  return hasDifferentEtag;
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

/** 判断离线工具是否可以直接重新启用，版本不同时仍需下载安装所选版本。 */
export const shouldReinstallOfflineMarketplaceTool = ({
  isOffline,
  installedVersion,
  targetVersion
}: {
  isOffline: boolean;
  installedVersion?: string;
  targetVersion?: string;
}) => isOffline && installedVersion === targetVersion;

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
      if (tool.type === UNKNOWN_ENUM_VALUE || tool.type === 'model') {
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
      const update = installedTool
        ? hasMarketplaceToolUpdate({
            installedVersion: installedTool.version,
            installedEtag: installedTool.etag,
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
          update,
          version: tool.version,
          etag: tool.etag,
          source: tool.source,
          associatedPluginId: installedTool?.systemToolId,
          downloadCount: tool.downloadCount,
          type: tool.type
        }
      ];
    })
    .filter((tool) => (!installedFilter ? true : !tool.installed));
};

/** 解析内嵌插件市场当前生效的 Tab：非管理员模式固定回退为系统工具，避免团队成员通过 URL 进入管理员专属视图。 */
export const resolveEmbeddedMarketplaceTab = ({
  type,
  tab,
  mode
}: {
  type?: string | string[];
  tab?: string | string[];
  mode: 'admin' | 'team';
}): MarketplacePluginType => {
  if (mode !== 'admin') {
    return 'tool';
  }
  const rawType = Array.isArray(type) ? type[0] : type;
  const rawTab = Array.isArray(tab) ? tab[0] : tab;
  const candidate = rawType?.trim() || rawTab?.trim();

  if (candidate === 'moderation' || candidate === 'externalDataset' || candidate === 'model') {
    return candidate;
  }
  return 'tool';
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
