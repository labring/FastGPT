import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import type { AdminPluginType } from './type';

export { isPlainRecord };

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
