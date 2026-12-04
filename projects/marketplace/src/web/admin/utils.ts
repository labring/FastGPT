import { isPlainRecord, parseStringArray } from '@/global/admin/utils';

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

export const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** exponent;
  return `${value >= 100 || exponent === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[exponent]}`;
};

export const formatNumber = (value: number): string =>
  new Intl.NumberFormat('zh-CN').format(Number.isFinite(value) ? value : 0);

export const formatDateTime = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '-';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
};

export const extractLocalizedText = ({
  value,
  preferredLocale = 'zh-CN'
}: {
  value: unknown;
  preferredLocale?: string;
}): string => {
  if (typeof value === 'string') return value;
  if (!isPlainRecord(value)) return '';

  const candidates = [preferredLocale, 'zh-CN', 'en', 'zh-Hant'];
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

export const extractJsonSchemaFields = (schema: unknown): JsonSchemaFieldSummary[] => {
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
        : extractLocalizedText({ value: rawProp.description }) || undefined;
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
