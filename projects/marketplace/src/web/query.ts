export type MarketplaceDetailQuery = {
  pluginId?: string;
  version?: string;
};

export type MarketplaceTab = 'tool' | 'moderation';

export type MarketplacePageQuery = MarketplaceDetailQuery & {
  search?: string;
  tags?: string[];
  source?: string;
  type?: MarketplaceTab;
  pluginVersion?: string;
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
  version,
  pluginVersion
}: MarketplacePageQuery) => {
  const params: Array<[string, string]> = [];

  if (type === 'moderation') {
    params.push(['type', 'moderation']);
  }
  if (search) {
    params.push(['search', search]);
  }
  if (type !== 'moderation' && tags && tags.length > 0) {
    params.push(['tags', tags.join(',')]);
  }
  if (source) {
    params.push(['source', source]);
  }
  if (pluginVersion && pluginVersion !== '*') {
    params.push(['pluginVersion', pluginVersion]);
  }
  if (pluginId) {
    params.push(['pluginId', pluginId]);
  }
  if (pluginId && version) {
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
