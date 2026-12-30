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

/** 解析 `${type}:${id}` 键为真实插件类型与 ID，严格对照共享 `MARKETPLACE_PLUGIN_TYPES`。 */
export const parseMarketplacePluginStateKey = (
  key: string
): { type: MarketplacePluginType; id: string } => {
  const colonIdx = key.indexOf(':');
  if (colonIdx <= 0) {
    return { type: 'tool', id: key };
  }
  const prefix = key.slice(0, colonIdx);
  const matchedType = MARKETPLACE_PLUGIN_TYPES.find((item) => item === prefix);
  return {
    type: matchedType ?? 'tool',
    id: key.slice(colonIdx + 1)
  };
};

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
    const key = getMarketplacePluginStateKey(item.type, item.id);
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
  previous?: MarketplaceInstalledPluginsWithTabErrors<T>;
  incoming: MarketplaceInstalledPluginsWithTabErrors<T>;
}): MarketplaceInstalledPluginsWithTabErrors<T> & {
  tabErrorReasons: Record<MarketplacePluginType, unknown>;
} => {
  const mergedAllItems: T[] = [];
  const tabErrorReasons = createMarketplaceTabRecord<unknown>(undefined);

  MARKETPLACE_PLUGIN_TYPES.forEach((tab) => {
    const source = incoming.tabErrors[tab] ? previous : incoming;
    mergedAllItems.push(...collectInstalledItemsByTab(source, tab));
    tabErrorReasons[tab] = incoming.tabErrors[tab]
      ? (incoming.tabErrorReasons?.[tab] ?? incoming.tabErrorReason)
      : undefined;
  });

  const list = mergedAllItems.filter((item) => item.status !== PluginStatusEnum.Offline);

  return {
    ids: new Set(list.map((item) => item.id)),
    map: new Map(list.map((item) => [item.id, item])),
    allMap: new Map(mergedAllItems.map((item) => [item.id, item])),
    list,
    tabErrors: { ...incoming.tabErrors },
    tabErrorReasons,
    tabErrorReason: incoming.tabErrorReason
  };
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

export const MAX_MARKETPLACE_BATCH_DOWNLOAD_TOOLS =
  DEFAULT_MARKETPLACE_BATCH_DOWNLOAD_TOOLS_PER_ZIP;
export const MAX_MARKETPLACE_BATCH_DOWNLOAD_URL_LENGTH =
  DEFAULT_MARKETPLACE_BATCH_DOWNLOAD_URL_LENGTH;

/**
 * 构建插件市场无压缩流式 `.zip` 批量下载 URL 列表。
 * 当工具数量或 URL 长度超过阈值时自动拆分为多个 `.zip` 分片，兼容 `fastgpt-plugin` 的 `.zip` 扩展名检测与 HTTP GET 限制。
 */
export const buildMarketplaceBatchDownloadUrls = ({
  marketplaceUrl,
  toolIds,
  type,
  filename = 'fastgpt-plugins.zip',
  maxToolsPerZip = MAX_MARKETPLACE_BATCH_DOWNLOAD_TOOLS,
  maxUrlLength = MAX_MARKETPLACE_BATCH_DOWNLOAD_URL_LENGTH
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
  confirmedFailures: BatchUpdateFailure[];
  unknownToolIds: string[];
  unexecutedToolIds: string[];
  confirmedSuccessCount: number;
  abortReason?: string;
};

/**
 * 按权威业务信号区分明确安装拒绝与结果未知的服务端/网络异常：
 * - 明确拒绝：结构化 `failed` 明细、`UserError`/`UserConfigError`、`errorType`、已登记 `ERROR_RESPONSE` 业务码或非 408/429 的 4xx；
 * - 结果未知：无业务标记的普通 5xx（含写后响应校验 500 `zodError`）、502/503/504、408/429 及网络断连/超时。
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
    Object.prototype.hasOwnProperty.call(ERROR_RESPONSE, error.statusText)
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
 * 执行管理员批量安装/更新，并与团队入口复用同一套明确拒绝 vs 结果未知判定及 OpenAPI 传输契约。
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
    return {
      confirmedFailures: failures,
      unknownToolIds: [],
      unexecutedToolIds: [],
      confirmedSuccessCount: Math.max(0, toolIds.length - failures.length)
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
      return {
        confirmedFailures: failures,
        unknownToolIds: [],
        unexecutedToolIds: [],
        confirmedSuccessCount: Math.max(0, toolIds.length - failures.length),
        abortReason: reason
      };
    }

    if (isDefinitePluginInstallRejection(error)) {
      return {
        confirmedFailures: toolIds.map((toolId) => ({ toolId, reason })),
        unknownToolIds: [],
        unexecutedToolIds: [],
        confirmedSuccessCount: 0,
        abortReason: reason
      };
    }

    return {
      confirmedFailures: [],
      unknownToolIds: [...toolIds],
      unexecutedToolIds: [],
      confirmedSuccessCount: 0,
      abortReason: reason
    };
  }
};

export type LatestWinsLoadResult<T> =
  | { ok: true; data: T; isLatest: boolean; seq: number }
  | { ok: false; error: unknown; isLatest: boolean; seq: number };

/**
 * 创建可独立结算且仅允许最新请求回写状态的并发加载器。
 * 避免共用 ahooks `runAsync` 时过期请求返回永不结束的 Promise 导致调用方 loading 卡死。
 */
export const createLatestWinsLoader = <T>({
  fetcher,
  onSuccess,
  onError,
  onLoadingChange
}: {
  fetcher: () => Promise<T>;
  onSuccess: (data: T, meta: { seq: number; showErrorToast: boolean; isManual: boolean }) => void;
  onError?: (
    error: unknown,
    meta: { seq: number; showErrorToast: boolean; isManual: boolean }
  ) => void;
  onLoadingChange?: (loading: boolean) => void;
}) => {
  let latestSeq = 0;

  const load = async ({
    showErrorToast = false,
    isManual = false,
    beforeFetch
  }: {
    showErrorToast?: boolean;
    isManual?: boolean;
    beforeFetch?: (seq: number) => void;
  } = {}): Promise<LatestWinsLoadResult<T>> => {
    const requestSeq = ++latestSeq;
    beforeFetch?.(requestSeq);
    onLoadingChange?.(true);
    try {
      const data = await fetcher();
      const isLatest = requestSeq === latestSeq;
      if (isLatest) {
        onSuccess(data, { seq: requestSeq, showErrorToast, isManual });
      }
      return { ok: true, data, isLatest, seq: requestSeq };
    } catch (error) {
      const isLatest = requestSeq === latestSeq;
      if (isLatest) {
        onError?.(error, { seq: requestSeq, showErrorToast, isManual });
      }
      return { ok: false, error, isLatest, seq: requestSeq };
    } finally {
      if (requestSeq === latestSeq) {
        onLoadingChange?.(false);
      }
    }
  };

  return Object.assign(load, {
    getLatestSeq: () => latestSeq
  });
};

/**
 * 将团队批量安装目标按共享 `.zip` 分片同步切分为多个受限于接口上限（<= 100 项）的请求批次。
 * 每批直接复用 `InstallTeamPluginFromUrlBodyType`，仅附带本批对应的 `toolIds`。
 */
export const buildTeamPluginInstallBatches = ({
  marketplaceUrl,
  toolIds,
  tools,
  type,
  filename = 'fastgpt-plugins.zip',
  maxToolsPerZip = MAX_MARKETPLACE_BATCH_DOWNLOAD_TOOLS,
  maxUrlLength = MAX_MARKETPLACE_BATCH_DOWNLOAD_URL_LENGTH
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

/**
 * 顺序执行团队插件分批安装，严格区分「明确失败 / 结果未知 / 未执行」三类结果：
 * - 结构化 `failed` 明细或明确业务拒绝计入 `confirmedFailures`；
 * - 网络断连、超时、502/503/504 等无回执错误把当前批计入 `unknownToolIds`，后续未发送批次计入 `unexecutedToolIds`，
 *   避免把可能已生效的批次或未发送的批次误标为确定失败并重复提交。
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
  const confirmedFailures: BatchUpdateFailure[] = [];
  const unknownToolIds: string[] = [];
  const unexecutedToolIds: string[] = [];
  let confirmedSuccessCount = 0;
  let abortReason: string | undefined;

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
      confirmedFailures.push(...batchFailures);
      confirmedSuccessCount += Math.max(0, batch.toolIds.length - batchFailures.length);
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
        confirmedFailures.push(...batchFailures);
        confirmedSuccessCount += Math.max(0, batch.toolIds.length - batchFailures.length);
        continue;
      }

      const remainingToolIds = batches.slice(index + 1).flatMap((item) => item.toolIds);
      if (isDefinitePluginInstallRejection(error)) {
        for (const toolId of batch.toolIds) {
          confirmedFailures.push({ toolId, reason });
        }
        unexecutedToolIds.push(...remainingToolIds);
        abortReason = reason;
        break;
      }

      if (
        error instanceof ToastHandledError &&
        batches.length === 1 &&
        confirmedSuccessCount === 0
      ) {
        throw error;
      }

      unknownToolIds.push(...batch.toolIds);
      unexecutedToolIds.push(...remainingToolIds);
      abortReason = reason;
      break;
    }
  }

  return {
    confirmedFailures,
    unknownToolIds,
    unexecutedToolIds,
    confirmedSuccessCount,
    abortReason
  };
};

/** 正向核对已读回插件是否匹配目标版本与 ETag；证据不足时返回 false，避免误报成功。 */
const isInstalledPluginMatchingTarget = ({
  targetTool,
  installedTool
}: {
  targetTool?: ToolCardItemType;
  installedTool?: MarketplaceDisplayInstalledPlugin;
}): boolean => {
  if (!installedTool) return false;

  const targetVersion = targetTool?.version?.trim() || '';
  const targetEtag = targetTool?.etag?.trim() || '';
  const installedVersion = installedTool.version?.trim() || '';
  const installedEtag = installedTool.etag?.trim() || '';

  if (!targetVersion && !targetEtag) return false;
  if (targetVersion) {
    if (!installedVersion) return false;
    const isSameVersion =
      installedVersion === targetVersion ||
      comparePluginVersion(installedVersion, targetVersion) === 0;
    if (!isSameVersion) return false;
  }
  if (targetEtag) {
    if (!installedEtag || installedEtag !== targetEtag) return false;
  }
  return true;
};

/** 复用团队/管理员已安装列表核对无回执批次：仅在版本与 ETag 正向匹配目标包时归入成功项。 */
export const reconcileUnknownBatchInstallTools = ({
  targetTools,
  unknownToolIds,
  installedPlugins
}: {
  targetTools: readonly ToolCardItemType[];
  unknownToolIds: readonly string[];
  installedPlugins?: MarketplaceInstalledPlugins<MarketplaceDisplayInstalledPlugin>;
}): {
  confirmedInstalledIds: string[];
  unresolvedUnknownIds: string[];
} => {
  if (!installedPlugins || unknownToolIds.length === 0) {
    return {
      confirmedInstalledIds: [],
      unresolvedUnknownIds: [...unknownToolIds]
    };
  }

  const targetToolMap = new Map(targetTools.map((tool) => [tool.id, tool]));
  const confirmedInstalledIds: string[] = [];
  const unresolvedUnknownIds: string[] = [];

  for (const toolId of unknownToolIds) {
    const targetTool = targetToolMap.get(toolId);
    const installedTool = targetTool?.type
      ? installedPlugins.list.find((item) => item.id === toolId && item.type === targetTool.type)
      : installedPlugins.map.get(toolId);

    if (isInstalledPluginMatchingTarget({ targetTool, installedTool })) {
      confirmedInstalledIds.push(toolId);
    } else {
      unresolvedUnknownIds.push(toolId);
    }
  }

  return { confirmedInstalledIds, unresolvedUnknownIds };
};

export type BatchInstallOutcomeStatus = 'success' | 'partial' | 'unknown' | 'error';

export type BatchInstallOutcome = {
  status: BatchInstallOutcomeStatus;
  confirmedSuccessCount: number;
  retryableFailures: BatchUpdateFailure[];
  unresolvedUnknownIds: string[];
  firstReason?: string;
};

/**
 * 综合安装执行结果与可选的列表核对结果，生成最终 UI 状态与可安全重试的失败清单。
 * 已确认成功项与仍无法确认状态的未知项均不会进入 `retryableFailures`，避免重复提交。
 */
export const finalizeBatchInstallOutcome = ({
  targetTools,
  execution,
  refreshedInstalledPlugins,
  refreshSucceeded,
  unexecutedReason,
  unknownReason
}: {
  targetTools: readonly ToolCardItemType[];
  execution: BatchInstallExecutionResult;
  refreshedInstalledPlugins?: MarketplaceInstalledPlugins<MarketplaceDisplayInstalledPlugin>;
  refreshSucceeded: boolean;
  unexecutedReason: string;
  unknownReason: string;
}): BatchInstallOutcome => {
  const reconciled =
    execution.unknownToolIds.length > 0 && refreshSucceeded && refreshedInstalledPlugins
      ? reconcileUnknownBatchInstallTools({
          targetTools,
          unknownToolIds: execution.unknownToolIds,
          installedPlugins: refreshedInstalledPlugins
        })
      : {
          confirmedInstalledIds: [],
          unresolvedUnknownIds: [...execution.unknownToolIds]
        };

  const confirmedSuccessCount =
    execution.confirmedSuccessCount + reconciled.confirmedInstalledIds.length;
  const retryableFailures: BatchUpdateFailure[] = [
    ...execution.confirmedFailures,
    ...execution.unexecutedToolIds.map((toolId) => ({
      toolId,
      reason: unexecutedReason
    }))
  ];

  const status: BatchInstallOutcomeStatus =
    reconciled.unresolvedUnknownIds.length > 0
      ? 'unknown'
      : retryableFailures.length === 0
        ? 'success'
        : confirmedSuccessCount > 0
          ? 'partial'
          : 'error';

  const firstReason =
    execution.confirmedFailures[0]?.reason ||
    (reconciled.unresolvedUnknownIds.length > 0 ? unknownReason : undefined) ||
    execution.abortReason ||
    retryableFailures[0]?.reason;

  return {
    status,
    confirmedSuccessCount,
    retryableFailures,
    unresolvedUnknownIds: reconciled.unresolvedUnknownIds,
    firstReason
  };
};

const normalizePluginIdForCompare = (id: string) => id.replace(/^systemTool-/, '').split('/')[0];

export type MarketplacePluginWriteStatus =
  | 'written-unverified'
  | 'outcome-unknown'
  | 'confirmed-failed'
  | 'unexecuted';

export type MarketplacePluginWriteStateEntry = {
  status: MarketplacePluginWriteStatus;
  seq: number;
  targetVersion?: string;
  targetEtag?: string;
};

export type MarketplacePluginEligibilityStatus =
  | 'initial-unknown'
  | 'refresh-failed'
  | 'written-unverified'
  | 'outcome-unknown'
  | 'confirmed-failed'
  | 'unexecuted'
  | 'confirmed-installed'
  | 'eligible-install'
  | 'eligible-update';

export type MarketplacePluginEligibility = {
  status: MarketplacePluginEligibilityStatus;
  isInFlight: boolean;
  canInstall: boolean;
  canUpdate: boolean;
  canUninstall: boolean;
  canSelect: boolean;
};

const BLOCKED_PLUGIN_CAPABILITIES = {
  canInstall: false,
  canUpdate: false,
  canUninstall: false,
  canSelect: false
} as const;

export type MarketplaceInstalledBannerState =
  | 'none'
  | 'loading'
  | 'unknown'
  | 'refresh-failed'
  | 'load-failed';

/**
 * 统一解析市场页顶部清单状态横幅，严格隔离等待回读、结果未知、写后刷新失败与普通加载失败：
 * - 清单回读挂起时若当前标签页存在待核实/未知/失败状态，仅展示加载状态，不提前报刷新失败；
 * - 存在无法确认结果的写入时始终展示 `unknown`，不得误报“操作已完成”；
 * - 仅在回读已结束、无未知结果且最新清单请求确实失败时展示 `refresh-failed` 或 `load-failed`。
 */
export const resolveMarketplaceInstalledBannerState = ({
  activeTab,
  isLoadingInstalledPlugins,
  isTabLoaded,
  isTabError,
  pluginWriteStates
}: {
  activeTab: MarketplacePluginType;
  isLoadingInstalledPlugins: boolean;
  isTabLoaded: boolean;
  isTabError: boolean;
  pluginWriteStates: ReadonlyMap<string, MarketplacePluginWriteStateEntry>;
}): MarketplaceInstalledBannerState => {
  const prefix = `${activeTab}:`;
  let hasWrittenUnverified = false;
  let hasOutcomeUnknown = false;

  for (const [key, entry] of pluginWriteStates) {
    if (!key.startsWith(prefix)) continue;
    if (entry.status === 'written-unverified') {
      hasWrittenUnverified = true;
    } else if (entry.status === 'outcome-unknown') {
      hasOutcomeUnknown = true;
    }
  }

  if (isLoadingInstalledPlugins) {
    return hasWrittenUnverified || hasOutcomeUnknown || isTabError ? 'loading' : 'none';
  }
  if (hasOutcomeUnknown) {
    return 'unknown';
  }
  if (isTabError) {
    return isTabLoaded && hasWrittenUnverified ? 'refresh-failed' : 'load-failed';
  }
  return 'none';
};

/** 构造按插件类型区分的状态键，防止某标签页刷新失败时误锁其他标签页或放行重复提交。 */
export const getMarketplacePluginStateKey = (type: MarketplacePluginType, id: string) =>
  `${type}:${id}`;

/**
 * 按插件类型与 ID 统一判定操作资格，供卡片、详情抽屉、批量更新抽屉与提交入口共享：
 * - `written-unverified` / `outcome-unknown`：一律禁止重复安装、更新、卸载与勾选；
 * - 首载未知（`!isTabLoaded`）：禁止一切写操作与勾选；
 * - `confirmed-failed` / `unexecuted`：即使本标签页后续刷新失败，仍保留重试安装/更新能力（不允许卸载）；
 * - 已加载标签页的刷新失败且无逐项回执：禁止写操作与勾选；
 * - 已加载且可靠：按已安装/可更新状态与页面级在途互斥（`inFlightKeys`）精确判定。
 */
export const getMarketplacePluginEligibility = ({
  tool,
  activeTab,
  isTabLoaded,
  isTabError,
  pluginWriteStates,
  inFlightKeys
}: {
  tool: ToolCardItemType;
  activeTab: MarketplacePluginType;
  isTabLoaded: boolean;
  isTabError: boolean;
  pluginWriteStates: ReadonlyMap<string, MarketplacePluginWriteStateEntry>;
  inFlightKeys?: ReadonlySet<string>;
}): MarketplacePluginEligibility => {
  const stateKey = getMarketplacePluginStateKey(tool.type ?? activeTab, tool.id);
  const isInFlight = Boolean(inFlightKeys?.has(stateKey));
  const writeEntry = pluginWriteStates.get(stateKey);
  const isInstalled = Boolean(tool.installed);
  const hasUpdate = isInstalled && Boolean(tool.update);

  if (writeEntry?.status === 'written-unverified') {
    return {
      status: 'written-unverified',
      isInFlight,
      ...BLOCKED_PLUGIN_CAPABILITIES
    };
  }
  if (writeEntry?.status === 'outcome-unknown') {
    return {
      status: 'outcome-unknown',
      isInFlight,
      ...BLOCKED_PLUGIN_CAPABILITIES
    };
  }
  if (!isTabLoaded) {
    return {
      status: 'initial-unknown',
      isInFlight,
      ...BLOCKED_PLUGIN_CAPABILITIES
    };
  }
  if (writeEntry?.status === 'confirmed-failed' || writeEntry?.status === 'unexecuted') {
    return {
      status: writeEntry.status,
      isInFlight,
      canInstall: !isInstalled && !isInFlight,
      canUpdate: hasUpdate && !isInFlight,
      canUninstall: !isTabError && isInstalled && !isInFlight,
      canSelect: (!isInstalled || hasUpdate) && !isInFlight
    };
  }
  if (isTabError) {
    return {
      status: 'refresh-failed',
      isInFlight,
      ...BLOCKED_PLUGIN_CAPABILITIES
    };
  }
  if (isInstalled && !hasUpdate) {
    return {
      status: 'confirmed-installed',
      isInFlight,
      canInstall: false,
      canUpdate: false,
      canUninstall: !isInFlight,
      canSelect: false
    };
  }
  if (hasUpdate) {
    return {
      status: 'eligible-update',
      isInFlight,
      canInstall: false,
      canUpdate: !isInFlight,
      canUninstall: !isInFlight,
      canSelect: !isInFlight
    };
  }
  return {
    status: 'eligible-install',
    isInFlight,
    canInstall: !isInFlight,
    canUpdate: false,
    canUninstall: false,
    canSelect: !isInFlight
  };
};

/**
 * 仅在最新成功读回后收敛逐项写入状态：
 * - 对应标签页仍失败或写入序号晚于本次读回开始的条目一律保留；
 * - 自动回读中 `outcome-unknown` 仅在目标版本/ETag 正向匹配已安装项时清除；
 * - 手动刷新成功后或 `written-unverified` / `confirmed-failed` / `unexecuted` 条目在读回成功时清除。
 */
export const reconcilePluginWriteStatesAfterLoad = ({
  prev,
  loadedSeq,
  tabErrors,
  installedPlugins,
  isManual = false
}: {
  prev: ReadonlyMap<string, MarketplacePluginWriteStateEntry>;
  loadedSeq: number;
  tabErrors: Record<MarketplacePluginType, boolean>;
  installedPlugins: MarketplaceInstalledPlugins<MarketplaceDisplayInstalledPlugin>;
  isManual?: boolean;
}): Map<string, MarketplacePluginWriteStateEntry> => {
  if (prev.size === 0) return new Map();

  const next = new Map<string, MarketplacePluginWriteStateEntry>();
  prev.forEach((entry, key) => {
    const { type, id } = parseMarketplacePluginStateKey(key);

    if (tabErrors[type] || entry.seq > loadedSeq) {
      next.set(key, entry);
      return;
    }

    if (entry.status === 'outcome-unknown' && !isManual) {
      const installedTool = installedPlugins.list.find(
        (item) => item.id === id && item.type === type
      );
      const matched = isInstalledPluginMatchingTarget({
        targetTool: {
          id,
          name: id,
          version: entry.targetVersion,
          etag: entry.targetEtag
        },
        installedTool
      });
      if (!matched) {
        next.set(key, entry);
      }
      return;
    }
  });

  return next;
};

/** 从同一批合格可更新目标派生最终提交的 ID 列表与元数据，避免透传未过滤的原始 ID。 */
export const resolveQualifiedBatchUpdateTargets = ({
  requestedToolIds,
  updatableTools
}: {
  requestedToolIds: readonly string[];
  updatableTools: readonly ToolCardItemType[];
}): {
  toolIds: string[];
  tools: ToolCardItemType[];
} => {
  const updatableToolMap = new Map(updatableTools.map((tool) => [tool.id, tool]));
  const seen = new Set<string>();
  const tools: ToolCardItemType[] = [];

  for (const id of requestedToolIds) {
    if (seen.has(id)) continue;
    const tool = updatableToolMap.get(id);
    if (!tool) continue;
    seen.add(id);
    tools.push(tool);
  }

  return {
    toolIds: tools.map((tool) => tool.id),
    tools
  };
};

/** 筛选批量模式下允许勾选的插件（委托给统一操作资格判定，确保明确失败与未执行项在刷新失败时仍可重试）。 */
export const filterSelectableMarketplaceTools = ({
  displayTools,
  activeTab,
  isTabLoaded,
  isTabError,
  pluginWriteStates,
  inFlightKeys
}: {
  displayTools: readonly ToolCardItemType[];
  activeTab: MarketplacePluginType;
  isTabLoaded: boolean;
  isTabError: boolean;
  pluginWriteStates: ReadonlyMap<string, MarketplacePluginWriteStateEntry>;
  inFlightKeys?: ReadonlySet<string>;
}): ToolCardItemType[] =>
  displayTools.filter(
    (tool) =>
      getMarketplacePluginEligibility({
        tool,
        activeTab,
        isTabLoaded,
        isTabError,
        pluginWriteStates,
        inFlightKeys
      }).canSelect
  );

/**
 * 将 plugin-server 返回的安装结果映射回 marketplace toolId 失败明细：
 * - 新版返回精确 `installed` 列表时，未出现在 `installed` 中的工具均视为失败（兼容 `.zip` 合集包）；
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

/**
 * 按本次提交的 `submittedIds` 增量结算列表勾选态与批量模式退出时机：
 * - 若提交期间筛选条件/标签页/批量模式代际已变化（`!isSameEpoch`），不改写当前勾选且不退出批量模式；
 * - 否则仅结算属于本批 `submittedIds` 的项：保留本批确定失败项（`failedIds`），移除本批已成功或结果未知项，
 *   完整保留其他批次的失败项、仍在途项及用户新勾选的项；
 * - 仅在同代际、本批成功、无其他在途列表批量提交且结算后无任何残留勾选项时自动退出批量模式。
 */
export const resolveBatchSubmitSelectionUpdate = ({
  status,
  submittedIds,
  failedIds,
  currentSelectedIds,
  isSameEpoch,
  hasOtherPendingListBatches = false
}: {
  status: BatchInstallOutcomeStatus;
  submittedIds: readonly string[];
  failedIds: readonly string[];
  currentSelectedIds: readonly string[];
  isSameEpoch: boolean;
  hasOtherPendingListBatches?: boolean;
}): {
  shouldUpdateSelection: boolean;
  nextSelectedIds: string[];
  shouldExitBatchMode: boolean;
} => {
  if (!isSameEpoch) {
    return {
      shouldUpdateSelection: false,
      nextSelectedIds: [...currentSelectedIds],
      shouldExitBatchMode: false
    };
  }

  const submittedIdSet = new Set(submittedIds);
  const failedIdSet = new Set(failedIds);
  const nextSelectedIds = currentSelectedIds.filter(
    (id) => !submittedIdSet.has(id) || failedIdSet.has(id)
  );
  const selectionChanged = nextSelectedIds.length !== currentSelectedIds.length;
  const shouldExitBatchMode =
    status === 'success' && !hasOtherPendingListBatches && nextSelectedIds.length === 0;

  return {
    shouldUpdateSelection: selectionChanged || shouldExitBatchMode,
    nextSelectedIds,
    shouldExitBatchMode
  };
};
