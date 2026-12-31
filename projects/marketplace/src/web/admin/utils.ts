import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import type {
  MarketplacePluginType,
  MarketplacePluginTypeRead
} from '@fastgpt/global/core/plugin/marketplace/type';
import {
  MarketplaceCommunitySource,
  MarketplaceOfficialSource
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import type {
  AdminPluginDetailResponse,
  AdminPluginListItem,
  AdminPluginsListResponse
} from '@/global/admin/type';
import { isPlainRecord, parseStringArray } from '@/global/admin/utils';
import type { DeleteVersionTarget } from './DeleteVersionModal';

/** 判断管理台插件类型是否受当前版本支持；未识别类型（'unknown'）不得触发详情或删除操作。 */
export const isActionableAdminPluginType = (
  type: MarketplacePluginTypeRead
): type is MarketplacePluginType => type !== UNKNOWN_ENUM_VALUE;

/** 获取管理台插件类型标签的颜色与文案键，列表与详情抽屉共用同一映射。 */
export const getAdminPluginTypeTagMeta = (
  type: MarketplacePluginTypeRead
): {
  colorSchema: 'purple' | 'blue' | 'green' | 'cyan' | 'gray';
  labelKey:
    | 'marketplace:tab_moderation'
    | 'marketplace:tab_system_tool'
    | 'marketplace:tab_external_dataset'
    | 'marketplace:tab_model_preset'
    | 'common:UnKnow';
} => {
  if (type === 'moderation') {
    return { colorSchema: 'purple', labelKey: 'marketplace:tab_moderation' };
  }
  if (type === 'externalDataset') {
    return { colorSchema: 'green', labelKey: 'marketplace:tab_external_dataset' };
  }
  if (type === 'model') {
    return { colorSchema: 'cyan', labelKey: 'marketplace:tab_model_preset' };
  }
  if (type === 'tool') {
    return { colorSchema: 'blue', labelKey: 'marketplace:tab_system_tool' };
  }
  return { colorSchema: 'gray', labelKey: 'common:UnKnow' };
};

/** 从列表条目构造详情选中目标；未知类型返回 null，阻断以错误类型查询详情。 */
export const buildAdminPluginDetailTarget = ({
  item,
  version
}: {
  item: Pick<AdminPluginListItem, 'pluginId' | 'type' | 'latestVersion'>;
  version?: string;
}): { pluginId: string; type: MarketplacePluginType; version: string } | null => {
  if (!isActionableAdminPluginType(item.type)) {
    return null;
  }

  return {
    pluginId: item.pluginId,
    type: item.type,
    version: version ?? item.latestVersion
  };
};

/** 从列表条目构造删除最新版本目标；未知类型返回 null，阻断误删错误插件类型。 */
export const buildAdminLatestDeleteTarget = ({
  item,
  pluginName
}: {
  item: AdminPluginListItem;
  pluginName: string;
}): DeleteVersionTarget | null => {
  if (!isActionableAdminPluginType(item.type)) {
    return null;
  }

  const latestVersionMeta = item.versions[0];
  return {
    pluginId: item.pluginId,
    pluginName,
    version: latestVersionMeta?.version ?? item.latestVersion,
    source: latestVersionMeta?.source ?? item.source,
    type: item.type,
    etag: latestVersionMeta?.etag ?? item.etag,
    totalVersions: item.versionCount,
    isLatest: true
  };
};

export type SortOption = 'downloads' | 'downloads7d' | 'updated' | 'versions' | 'pluginId';

const SORT_OPTION_SET: ReadonlySet<string> = new Set<SortOption>([
  'downloads',
  'downloads7d',
  'updated',
  'versions',
  'pluginId'
]);

export const isSortOption = (value: string): value is SortOption => SORT_OPTION_SET.has(value);

/**
 * 校验外部链接协议，仅放行 http: 与 https:，阻断 javascript:/data:/vbscript: 等危险协议。
 */
export const getSafeHttpUrl = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
    return undefined;
  } catch {
    return undefined;
  }
};

/**
 * 判断 JSON Schema 是否存在实质定义：排除 null/undefined 与空对象 {}（如 moderation 常见的 secretSchema: {}）。
 */
export const hasMeaningfulSchema = (schema: unknown): boolean => {
  if (schema === undefined || schema === null) return false;
  if (isPlainRecord(schema) && Object.keys(schema).length === 0) return false;
  return true;
};

export const readSessionStorage = (key: string): string | null => {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
};

export const writeSessionStorage = (key: string, value: string): void => {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    // 存储受限的隐私模式或沙箱 iframe 下静默降级为仅内存态保存。
  }
};

export const removeSessionStorage = (key: string): void => {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // 忽略存储受限异常
  }
};

export const formatNumber = (value: number, locale = 'en'): string =>
  new Intl.NumberFormat(locale || 'en').format(Number.isFinite(value) ? value : 0);

const getLocaleFallbackOrder = (preferredLocale: string): string[] => {
  const normalized = preferredLocale.trim() || 'en';
  if (normalized.toLowerCase().startsWith('zh-hant')) {
    return [normalized, 'zh-Hant', 'zh-CN', 'en'];
  }
  if (normalized.toLowerCase().startsWith('zh')) {
    return [normalized, 'zh-CN', 'zh-Hant', 'en'];
  }
  return [normalized, 'en', 'zh-CN', 'zh-Hant'];
};

export const extractLocalizedText = ({
  value,
  preferredLocale = 'en'
}: {
  value: unknown;
  preferredLocale?: string;
}): string => {
  if (typeof value === 'string') return value;
  if (!isPlainRecord(value)) return '';

  const candidates = getLocaleFallbackOrder(preferredLocale);
  for (const key of candidates) {
    const candidate = value[key];
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate;
    }
  }

  for (const candidate of Object.values(value)) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate;
    }
  }

  return '';
};

export const extractAllLocaleEntries = (
  value: unknown
): Array<{ locale: string; text: string }> => {
  if (typeof value === 'string') {
    return value.trim() ? [{ locale: 'default', text: value }] : [];
  }
  if (!isPlainRecord(value)) return [];

  return Object.entries(value)
    .filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' && entry[1].trim().length > 0
    )
    .map(([locale, text]) => ({ locale, text }));
};

export type JsonSchemaFieldSummary = {
  key: string;
  type: string;
  required: boolean;
  description?: string;
  defaultValue?: string;
  enumValues?: string[];
};

const formatSchemaType = (schema: Record<string, unknown>): string => {
  if (typeof schema.type === 'string') {
    if (
      schema.type === 'array' &&
      isPlainRecord(schema.items) &&
      typeof schema.items.type === 'string'
    ) {
      return `array<${schema.items.type}>`;
    }
    return schema.type;
  }
  if (Array.isArray(schema.type)) {
    const types = parseStringArray(schema.type);
    return types.length > 0 ? types.join(' | ') : 'unknown';
  }
  if (Array.isArray(schema.anyOf)) return 'anyOf';
  if (Array.isArray(schema.oneOf)) return 'oneOf';
  return 'unknown';
};

export const extractJsonSchemaFields = (
  schema: unknown,
  preferredLocale = 'en'
): JsonSchemaFieldSummary[] => {
  if (!isPlainRecord(schema) || !isPlainRecord(schema.properties)) return [];

  const requiredSet = new Set(parseStringArray(schema.required));

  return Object.entries(schema.properties).map(([key, rawProp]) => {
    if (!isPlainRecord(rawProp)) {
      return {
        key,
        type: 'unknown',
        required: requiredSet.has(key)
      };
    }

    const description =
      typeof rawProp.description === 'string'
        ? rawProp.description
        : extractLocalizedText({ value: rawProp.description, preferredLocale }) || undefined;
    const defaultValue =
      rawProp.default !== undefined ? JSON.stringify(rawProp.default) : undefined;
    const enumValues =
      Array.isArray(rawProp.enum) && rawProp.enum.length > 0
        ? rawProp.enum.map((item) => String(item))
        : undefined;

    return {
      key,
      type: formatSchemaType(rawProp),
      required: requiredSet.has(key),
      description,
      defaultValue,
      enumValues
    };
  });
};

export type ParsedChildTool = {
  id: string;
  name: unknown;
  description?: unknown;
  icon?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
};

export const extractChildTools = (tool: Record<string, unknown>): ParsedChildTool[] => {
  if (!Array.isArray(tool.children)) return [];

  return tool.children
    .filter(isPlainRecord)
    .filter((child) => typeof child.id === 'string')
    .map((child) => ({
      id: String(child.id),
      name: child.name,
      description: child.description,
      icon: typeof child.icon === 'string' ? child.icon : undefined,
      inputSchema: child.inputSchema,
      outputSchema: child.outputSchema
    }));
};

export const getSearchableText = (value: unknown): string => {
  if (typeof value === 'string') return value.toLowerCase();
  if (!isPlainRecord(value)) return '';
  return parseStringArray(Object.values(value)).join(' ').toLowerCase();
};

export type DeletedVersionRef = {
  pluginId: string;
  type: MarketplacePluginType;
  version: string;
  source: string;
};

/**
 * 删除成功但列表全量刷新失败时，从本地列表中精确剔除已删版本并重算概览计数，
 * 避免列表中残留已删版本导致二次误操作。
 */
export const reconcilePluginsListAfterDelete = ({
  data,
  target
}: {
  data: AdminPluginsListResponse;
  target: DeletedVersionRef;
}): AdminPluginsListResponse => {
  let changed = false;
  const nextList: AdminPluginsListResponse['list'] = [];

  for (const item of data.list) {
    if (item.pluginId !== target.pluginId || item.type !== target.type) {
      nextList.push(item);
      continue;
    }

    const remainingVersions = item.versions.filter(
      (ver) => !(ver.version === target.version && ver.source === target.source)
    );
    if (remainingVersions.length === item.versions.length) {
      nextList.push(item);
      continue;
    }

    changed = true;
    if (remainingVersions.length === 0) {
      continue;
    }

    const latest = remainingVersions[0];
    const earliestCreateTime = remainingVersions.reduce(
      (min, ver) => (ver.createTime < min ? ver.createTime : min),
      latest.createTime
    );
    const latestUpdateTime = remainingVersions.reduce(
      (max, ver) => (ver.updateTime > max ? ver.updateTime : max),
      latest.updateTime
    );
    const latestChanged =
      latest.version !== item.latestVersion ||
      latest.source !== item.source ||
      latest.etag !== item.etag;

    // 当被删的是最新版时，剩余最新版本的 manifest 尚未拉取，须降级为仅保留剩余索引可证实的字段，
    // 防止已删版本的名称、大小、密钥标记等摘要误贴到剩余版本并流入下一次删除确认框。
    const manifestDerivedFallback = latestChanged
      ? {
          name: item.pluginId,
          description: '',
          icon: '',
          author: undefined,
          tags: [],
          isToolset: false,
          childCount: 0,
          hasSecret: false,
          permission: [],
          size: 0,
          downloadUrl: '',
          manifestLoadError: undefined
        }
      : {};

    nextList.push({
      ...item,
      ...manifestDerivedFallback,
      source: latest.source,
      sources: Array.from(new Set(remainingVersions.map((ver) => ver.source))),
      latestVersion: latest.version,
      etag: latest.etag,
      versionCount: remainingVersions.length,
      versions: remainingVersions,
      createTime: earliestCreateTime,
      updateTime: latestUpdateTime
    });
  }

  if (!changed) return data;

  let toolCount = 0;
  let moderationCount = 0;
  let totalVersions = 0;
  let officialVersionCount = 0;
  let communityVersionCount = 0;
  let otherVersionCount = 0;

  for (const item of nextList) {
    if (item.type === 'moderation') {
      moderationCount += 1;
    } else if (item.type === 'tool') {
      toolCount += 1;
    }
    totalVersions += item.versions.length;
    for (const ver of item.versions) {
      if (ver.source === MarketplaceOfficialSource) {
        officialVersionCount += 1;
      } else if (ver.source === MarketplaceCommunitySource) {
        communityVersionCount += 1;
      } else {
        otherVersionCount += 1;
      }
    }
  }

  return {
    ...data,
    list: nextList,
    summary: {
      ...data.summary,
      totalPlugins: nextList.length,
      toolCount,
      moderationCount,
      totalVersions,
      officialVersionCount,
      communityVersionCount,
      otherVersionCount
    }
  };
};

/**
 * 删除成功但详情/列表刷新失败时，同步裁剪本地详情抽屉中的版本列表：
 * - 若当前展示的正是被删版本或已无剩余版本，返回 null 交由外层切换或关闭抽屉；
 * - 若当前展示的是同插件其他版本，则保留当前视图并移除被删版本。
 */
export const reconcilePluginDetailAfterDelete = ({
  detail,
  target
}: {
  detail: AdminPluginDetailResponse | null;
  target: DeletedVersionRef;
}): AdminPluginDetailResponse | null => {
  if (!detail) return null;
  if (detail.pluginId !== target.pluginId || detail.type !== target.type) {
    return detail;
  }

  const remainingVersions = detail.versions.filter(
    (ver) => !(ver.version === target.version && ver.source === target.source)
  );
  if (remainingVersions.length === 0 || detail.selectedVersion === target.version) {
    return null;
  }

  return {
    ...detail,
    latestVersion: remainingVersions[0].version,
    versions: remainingVersions
  };
};
