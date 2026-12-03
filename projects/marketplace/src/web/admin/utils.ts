export const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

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
    return schema.type.filter((item): item is string => typeof item === 'string').join(' | ');
  }
  if (Array.isArray(schema.anyOf)) return 'anyOf';
  if (Array.isArray(schema.oneOf)) return 'oneOf';
  return 'unknown';
};

export const extractJsonSchemaFields = (schema: unknown): JsonSchemaFieldSummary[] => {
  if (!isPlainRecord(schema) || !isPlainRecord(schema.properties)) return [];

  const requiredSet = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === 'string')
      : []
  );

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
    const enumValues = Array.isArray(rawProp.enum)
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
  return Object.values(value)
    .filter((item): item is string => typeof item === 'string')
    .join(' ')
    .toLowerCase();
};
