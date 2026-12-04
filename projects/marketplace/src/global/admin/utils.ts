import type { AdminPluginType } from './type';

export const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const parseStringArray = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
};

export const getPluginDownloadStatKey = ({
  type,
  pluginId
}: {
  type: AdminPluginType;
  pluginId: string;
}) => `${type}:${pluginId}`;
