import type { MarketplacePluginType } from '@fastgpt/global/core/plugin/marketplace/type';

export type MarketplaceDetailQuery = {
  pluginId?: string;
  version?: string;
};

export type MarketplaceTab = MarketplacePluginType;

export type MarketplacePageQuery = MarketplaceDetailQuery & {
  search?: string;
  tags?: string[];
  source?: string;
  type?: MarketplaceTab;
};

export type NextQueryValue = string | string[] | undefined;

export const getSingleQueryValue = (value: NextQueryValue) => {
  const queryValue = Array.isArray(value) ? value[0] : value;
  const normalizedValue = queryValue?.trim();

  return normalizedValue || undefined;
};

export const buildMarketplaceQueryString = ({
  search,
  tags,
  source,
  type,
  pluginId,
  version
}: MarketplacePageQuery) => {
  const params: Array<[string, string]> = [];

  if (type && type !== 'tool') {
    params.push(['type', type]);
  }
  if (search) {
    params.push(['search', search]);
  }
  if ((!type || type === 'tool') && tags && tags.length > 0) {
    params.push(['tags', tags.join(',')]);
  }
  if (type !== 'model' && source) {
    params.push(['source', source]);
  }
  if (pluginId) {
    params.push(['pluginId', pluginId]);
  }
  if (pluginId && version && type !== 'model') {
    params.push(['version', version]);
  }

  return params
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&');
};

export const buildMarketplacePageUrl = ({
  pathname,
  ...query
}: MarketplacePageQuery & { pathname: string }) => {
  const queryString = buildMarketplaceQueryString(query);

  return queryString ? `${pathname}?${queryString}` : pathname;
};
