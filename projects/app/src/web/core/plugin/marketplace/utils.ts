import { ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';
import {
  ToastHandledError,
  UserError,
  getErrText,
  getErrorMessage
} from '@fastgpt/global/common/error/utils';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import { parseI18nString, selectPluginText } from '@fastgpt/global/common/i18n/utils';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  buildMarketplaceBatchDownloadChunks,
  DEFAULT_MARKETPLACE_BATCH_DOWNLOAD_TOOLS_PER_ZIP,
  DEFAULT_MARKETPLACE_BATCH_DOWNLOAD_URL_LENGTH
} from '@fastgpt/global/core/plugin/marketplace/utils';
import {
  MARKETPLACE_PLUGIN_TYPES,
  type MarketplacePluginType
} from '@fastgpt/global/core/plugin/marketplace/type';
import {
  PluginStatusEnum,
  type PluginStatusType,
  type SystemPluginToolTagType
} from '@fastgpt/global/core/plugin/type';
import { formatPluginInstallFailureReasons } from '@fastgpt/global/core/plugin/utils';
import type {
  InstallPluginFromUrlBodyType,
  InstallPluginFromUrlResponseType
} from '@fastgpt/global/openapi/core/plugin/admin/api';
import type {
  InstallTeamPluginFromUrlBodyType,
  InstallTeamPluginFromUrlResponseType
} from '@fastgpt/global/openapi/core/plugin/team/pkg/api';
import type { MarketplaceToolListItemType } from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import type { PluginInstallFailureType } from '@fastgpt/global/sdk/fastgpt-plugin';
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

export type MarketplaceInstalledPluginsWithTabErrors<
  T extends MarketplaceInstalledPluginItem & { type: MarketplacePluginType }
> = MarketplaceInstalledPlugins<T> & {
  tabErrors: Record<MarketplacePluginType, boolean>;
  tabErrorReasons?: Record<MarketplacePluginType, unknown>;
  tabErrorReason: unknown;
};

/** 构造覆盖全部市场插件类型的记录对象，避免新增插件类型时遗漏分支。 */
export const createMarketplaceTabRecord = <T>(value: T): Record<MarketplacePluginType, T> => ({
  tool: value,
  moderation: value,
  externalDataset: value
});

const collectInstalledItemsByTab = <
  T extends MarketplaceInstalledPluginItem & { type: MarketplacePluginType }
>(
  data: MarketplaceInstalledPlugins<T> | undefined,
  tab: MarketplacePluginType
): T[] => {
  if (!data) return [];

  const result: T[] = [];
  const seen = new Set<string>();
  const appendIfMatching = (item: T) => {
    if (item.type !== tab) return;
    const key = `${item.type}:${item.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push(item);
  };

  data.allMap.forEach(appendIfMatching);
  data.list.forEach(appendIfMatching);
  return result;
};

/**
 * 按共享 `MARKETPLACE_PLUGIN_TYPES` 合并已安装清单：
 * - 读取成功的服务类型用最新结果替换；
 * - 读取失败的服务类型保留最近一次可靠清单（无可靠首载时为空），同时保留最新的 `tabErrors` 与 `tabErrorReasons`。
 */
export const mergeInstalledPluginsByTab = <
  T extends MarketplaceInstalledPluginItem & { type: MarketplacePluginType }
>({
  previous,
  incoming
}: {
  previous?: MarketplaceInstalledPlugins<T>;
  incoming: MarketplaceInstalledPluginsWithTabErrors<T>;
}): MarketplaceInstalledPluginsWithTabErrors<T> & {
  tabErrorReasons: Record<MarketplacePluginType, unknown>;
} => {
  const mergedAll = MARKETPLACE_PLUGIN_TYPES.flatMap((tab) =>
    collectInstalledItemsByTab(incoming.tabErrors[tab] ? previous : incoming, tab)
  );
  const allMap = new Map(mergedAll.map((item) => [item.id, item]));
  const list = mergedAll.filter((item) => item.status !== PluginStatusEnum.Offline);

  return {
    ids: new Set(list.map((item) => item.id)),
    map: new Map(list.map((item) => [item.id, item])),
    allMap,
    list,
    tabErrors: { ...incoming.tabErrors },
    tabErrorReasons: {
      ...(incoming.tabErrorReasons ?? createMarketplaceTabRecord<unknown>(undefined))
    },
    tabErrorReason: incoming.tabErrorReason
  };
};

/**
 * 更新前端缓存的已安装插件状态。
 * 软卸载后保留 `allMap` 记录，重新安装时才能继续走原地恢复路径。
 */
export const updateMarketplaceInstalledPluginStatus = <T extends MarketplaceInstalledPluginItem>({
  data,
  pluginId,
  status
}: {
  data?: MarketplaceInstalledPlugins<T>;
  pluginId: string;
  status: PluginStatusType;
}) => {
  const existing = data?.allMap.get(pluginId) ?? data?.map.get(pluginId);
  if (!data || !existing) return undefined;

  const updatedItem = { ...existing, status };
  const allMap = new Map(data.allMap);
  allMap.set(pluginId, updatedItem);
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
 * 构建插件市场无压缩流式 `.zip` 批量下载 URL 列表。
 * 当工具数量或 URL 长度超过阈值时自动拆分为多个 `.zip` 分片，兼容 `fastgpt-plugin` 的 `.zip` 扩展名检测与 HTTP GET 限制。
 */
export const buildMarketplaceBatchDownloadUrls = ({
  marketplaceUrl,
  toolIds,
  type,
  filename = 'fastgpt-plugins.zip',
  maxToolsPerZip = DEFAULT_MARKETPLACE_BATCH_DOWNLOAD_TOOLS_PER_ZIP,
  maxUrlLength = DEFAULT_MARKETPLACE_BATCH_DOWNLOAD_URL_LENGTH
}: {
  marketplaceUrl: string;
  toolIds: readonly string[];
  type?: MarketplacePluginType;
  filename?: string;
  maxToolsPerZip?: number;
  maxUrlLength?: number;
}): string[] => {
  if (!marketplaceUrl.trim()) return [];

  return buildMarketplaceBatchDownloadChunks({
    baseUrl: marketplaceUrl,
    toolIds,
    type,
    filename,
    maxToolsPerZip,
    maxUrlLength
  }).map((chunk) => chunk.url);
};

export type TeamPluginInstallBatch = InstallTeamPluginFromUrlBodyType & {
  toolIds: string[];
};

export type BatchInstallExecutionResult = {
  failed: BatchUpdateFailure[];
  unknownToolIds: string[];
  unexecutedToolIds: string[];
  confirmedSuccessCount: number;
  needsRefresh: boolean;
  errorReason?: string;
};

/**
 * 依据权威业务信号区分明确拒绝与回执未知异常（普通 5xx、超时、断连等）。
 */
export const isDefinitePluginInstallRejection = (error: unknown): boolean => {
  if (parseTeamInstallFailure(error)) return true;
  if (error instanceof UserError) return true;
  if (typeof error !== 'object' || error === null) return false;

  if (
    'errorType' in error &&
    (error.errorType === 'UserError' || error.errorType === 'UserConfigError')
  ) {
    return true;
  }
  if (
    'statusText' in error &&
    typeof error.statusText === 'string' &&
    Object.hasOwn(ERROR_RESPONSE, error.statusText)
  ) {
    return true;
  }
  if (
    'code' in error &&
    typeof error.code === 'number' &&
    error.code >= 400 &&
    error.code < 500 &&
    error.code !== 408 &&
    error.code !== 429
  ) {
    return true;
  }
  return false;
};

/**
 * 按类型、ID、目标版本与目标 ETag 正向核对回执未知的插件是否已落库。
 * 目标提供 ETag 时，回读缺失/为空/不匹配均保持未确认，禁止从「无可用更新」推断成功。
 */
export const reconcileUnknownBatchTools = ({
  targetTools,
  tab,
  unknownToolIds,
  refreshedList
}: {
  targetTools: readonly ToolCardItemType[];
  tab: MarketplacePluginType;
  unknownToolIds: readonly string[];
  refreshedList?: readonly MarketplaceDisplayInstalledPlugin[];
}): { confirmedCount: number; unresolvedUnknownIds: string[] } => {
  if (unknownToolIds.length === 0) {
    return { confirmedCount: 0, unresolvedUnknownIds: [] };
  }
  if (!refreshedList) {
    return { confirmedCount: 0, unresolvedUnknownIds: [...unknownToolIds] };
  }

  const targetMap = new Map(targetTools.map((tool) => [tool.id, tool]));
  let confirmedCount = 0;
  const unresolvedUnknownIds: string[] = [];

  for (const toolId of unknownToolIds) {
    const target = targetMap.get(toolId);
    const targetType = target?.type ?? tab;
    const installed = refreshedList.find((item) => item.id === toolId && item.type === targetType);
    const versionMatches = !target?.version || installed?.version === target.version;
    const etagMatches = !target?.etag || installed?.etag === target.etag;

    if (installed && versionMatches && etagMatches) {
      confirmedCount += 1;
    } else {
      unresolvedUnknownIds.push(toolId);
    }
  }

  return { confirmedCount, unresolvedUnknownIds };
};

/**
 * 将团队批量安装目标按共享 `.zip` 分片同步切分为多个受限于接口上限（<= 100 项）的请求批次。
 */
export const buildTeamPluginInstallBatches = ({
  marketplaceUrl,
  toolIds,
  tools,
  type,
  filename = 'fastgpt-plugins.zip',
  maxToolsPerZip = DEFAULT_MARKETPLACE_BATCH_DOWNLOAD_TOOLS_PER_ZIP,
  maxUrlLength = DEFAULT_MARKETPLACE_BATCH_DOWNLOAD_URL_LENGTH
}: {
  marketplaceUrl: string;
  toolIds: readonly string[];
  tools: readonly ToolCardItemType[];
  type?: MarketplacePluginType;
  filename?: string;
  maxToolsPerZip?: number;
  maxUrlLength?: number;
}): TeamPluginInstallBatch[] => {
  if (!marketplaceUrl.trim()) return [];

  const toolMap = new Map(tools.map((tool) => [tool.id, tool]));
  return buildMarketplaceBatchDownloadChunks({
    baseUrl: marketplaceUrl,
    toolIds,
    type,
    filename,
    maxToolsPerZip,
    maxUrlLength
  }).map((chunk) => ({
    toolIds: chunk.toolIds,
    downloadUrls: [chunk.url],
    plugins: chunk.toolIds.map((id) => {
      const tool = toolMap.get(id);
      return {
        pluginId: id,
        version: tool?.version || '',
        etag: tool?.etag || '',
        marketplaceToolId: id,
        marketplaceSource: tool?.source
      };
    })
  }));
};

const normalizePluginIdForCompare = (id: string) => id.replace(/^systemTool-/, '');

/**
 * 将安装接口返回的 `installed` / `failed` 映射为按 `toolId` 归类的失败列表：
 * - 优先使用新版 `fastgpt-plugin` 返回的 `installed` 列表差集判定 `.zip` 合集包部分失败；
 * - 兼容旧版无 `installed` 列表且 URL 与 toolId 等长时按下标匹配 `failed`；
 * - 旧版 `.zip` 合集包无 `installed` 列表且存在 `failed` 时，将本批全部工具标记为失败。
 */
export const getBatchUpdateFailures = ({
  toolIds,
  downloadUrls,
  installResult,
  language
}: {
  toolIds: string[];
  downloadUrls: string[];
  installResult: InstallPluginFromUrlResponseType;
  language: string;
}): BatchUpdateFailure[] => {
  const failed = installResult.failed ?? [];
  const fallbackReason =
    formatPluginInstallFailureReasons({ failed, lang: language }) ||
    (failed[0]?.reason ? parseI18nString(failed[0].reason, language) : '');

  if (Array.isArray(installResult.installed)) {
    const installedIdSet = new Set(
      installResult.installed.map((item) => normalizePluginIdForCompare(item.pluginId))
    );
    return toolIds.flatMap((toolId) => {
      if (installedIdSet.has(normalizePluginIdForCompare(toolId))) return [];
      return [{ toolId, reason: fallbackReason }];
    });
  }

  if (downloadUrls.length === toolIds.length) {
    const failureByUrl = new Map<string, PluginInstallFailureType>(
      failed.map((failure) => [failure.url, failure])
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
  }

  if (failed.length > 0) {
    return toolIds.map((toolId) => ({
      toolId,
      reason: fallbackReason
    }));
  }

  return [];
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
  installResult?: InstallPluginFromUrlResponseType;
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

/**
 * 执行管理员 `.zip` 批量安装/更新请求，统一归一化成功数量、失败列表与是否需要回读清单。
 */
export const executeAdminBatchPluginInstall = async ({
  downloadUrls,
  toolIds,
  installAdmin,
  language,
  fallbackError
}: {
  downloadUrls: string[];
  toolIds: string[];
  installAdmin: (
    payload: InstallPluginFromUrlBodyType
  ) => Promise<InstallPluginFromUrlResponseType>;
  language: string;
  fallbackError: string;
}): Promise<BatchInstallExecutionResult> => {
  try {
    const installResult = await installAdmin({ downloadUrls });
    const failures = getBatchUpdateFailures({
      toolIds,
      downloadUrls,
      installResult,
      language
    });
    const confirmedSuccessCount = Math.max(0, toolIds.length - failures.length);
    return {
      failed: failures,
      unknownToolIds: [],
      unexecutedToolIds: [],
      confirmedSuccessCount,
      needsRefresh: confirmedSuccessCount > 0,
      errorReason: failures[0]?.reason
    };
  } catch (error) {
    if (error instanceof ToastHandledError) {
      throw error;
    }
    const reason = getInstallErrorReason({ error, language, fallback: fallbackError });
    const parsedFailed = parseTeamInstallFailure(error);
    if (parsedFailed) {
      const failures = getBatchUpdateFailures({
        toolIds,
        downloadUrls,
        installResult: { failed: parsedFailed },
        language
      });
      const confirmedSuccessCount = Math.max(0, toolIds.length - failures.length);
      return {
        failed: failures,
        unknownToolIds: [],
        unexecutedToolIds: [],
        confirmedSuccessCount,
        needsRefresh: confirmedSuccessCount > 0,
        errorReason: reason
      };
    }

    if (isDefinitePluginInstallRejection(error)) {
      return {
        failed: toolIds.map((toolId) => ({ toolId, reason })),
        unknownToolIds: [],
        unexecutedToolIds: [],
        confirmedSuccessCount: 0,
        needsRefresh: false,
        errorReason: reason
      };
    }

    return {
      failed: [],
      unknownToolIds: [...toolIds],
      unexecutedToolIds: [],
      confirmedSuccessCount: 0,
      needsRefresh: true,
      errorReason: reason
    };
  }
};

/**
 * 顺序执行团队 `.zip` 批量安装分片：
 * - 分片返回部分失败明细时记录失败并继续下一分片；
 * - 明确拒绝中止剩余分片并记录 `failed` + `unexecutedToolIds`；
 * - 回执未知异常（普通 5xx、断连、超时）中止剩余分片并记入 `unknownToolIds`，触发刷新正向核对。
 */
export const executeTeamBatchPluginInstall = async ({
  batches,
  installBatch,
  language,
  fallbackError
}: {
  batches: readonly TeamPluginInstallBatch[];
  installBatch: (
    payload: InstallTeamPluginFromUrlBodyType
  ) => Promise<InstallTeamPluginFromUrlResponseType>;
  language: string;
  fallbackError: string;
}): Promise<BatchInstallExecutionResult> => {
  const failed: BatchUpdateFailure[] = [];
  const unknownToolIds: string[] = [];
  const unexecutedToolIds: string[] = [];
  let confirmedSuccessCount = 0;
  let needsRefresh = false;
  let errorReason: string | undefined;

  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index];
    try {
      const installResult = await installBatch({
        downloadUrls: batch.downloadUrls,
        plugins: batch.plugins
      });
      const batchFailures =
        installResult && 'failed' in installResult && installResult.failed?.length
          ? getBatchUpdateFailures({
              toolIds: batch.toolIds,
              downloadUrls: batch.downloadUrls,
              installResult,
              language
            })
          : [];
      const batchSuccessCount = Math.max(0, batch.toolIds.length - batchFailures.length);
      failed.push(...batchFailures);
      confirmedSuccessCount += batchSuccessCount;
      if (batchSuccessCount > 0) {
        needsRefresh = true;
      }
      if (!errorReason && batchFailures[0]?.reason) {
        errorReason = batchFailures[0].reason;
      }
    } catch (error) {
      const reason = getInstallErrorReason({ error, language, fallback: fallbackError });
      const parsedFailed = parseTeamInstallFailure(error);

      if (parsedFailed) {
        const batchFailures = getBatchUpdateFailures({
          toolIds: batch.toolIds,
          downloadUrls: batch.downloadUrls,
          installResult: { failed: parsedFailed },
          language
        });
        const batchSuccessCount = Math.max(0, batch.toolIds.length - batchFailures.length);
        failed.push(...batchFailures);
        confirmedSuccessCount += batchSuccessCount;
        if (batchSuccessCount > 0) {
          needsRefresh = true;
        }
        errorReason = errorReason ?? reason;
        continue;
      }

      if (
        error instanceof ToastHandledError &&
        batches.length === 1 &&
        confirmedSuccessCount === 0
      ) {
        throw error;
      }

      const remainingToolIds = batches.slice(index + 1).flatMap((item) => item.toolIds);
      if (isDefinitePluginInstallRejection(error)) {
        for (const toolId of batch.toolIds) {
          failed.push({ toolId, reason });
        }
        unexecutedToolIds.push(...remainingToolIds);
        errorReason = reason;
        break;
      }

      unknownToolIds.push(...batch.toolIds);
      unexecutedToolIds.push(...remainingToolIds);
      needsRefresh = true;
      errorReason = reason;
      break;
    }
  }

  return {
    failed,
    unknownToolIds,
    unexecutedToolIds,
    confirmedSuccessCount,
    needsRefresh,
    errorReason
  };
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
      if (tool.type === UNKNOWN_ENUM_VALUE) {
        return [];
      }
      // 兼容旧版未实现 type 筛选的远端市场：防止在外部知识库/内容审核 Tab 下错展示系统工具
      if (activeTab && tool.type !== activeTab) {
        return [];
      }

      const toolId = tool.toolId || tool.pluginId;
      const installedTool = tool.type
        ? systemInstalledPlugins?.list.find((item) => item.id === toolId && item.type === tool.type)
        : systemInstalledPlugins?.map.get(toolId);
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
