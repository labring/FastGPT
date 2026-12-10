import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import type { MarketplacePluginTypeRead } from '@fastgpt/global/core/plugin/marketplace/type';

export { isPlainRecord };

export const parseStringArray = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
};

export const getPluginDownloadStatKey = ({
  type,
  pluginId
}: {
  type: MarketplacePluginTypeRead;
  pluginId: string;
}) => `${type}:${pluginId}`;
