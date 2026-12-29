import type {
  GetMarketplaceToolsBodyType,
  MarketplaceToolsResponseType,
  GetMarketplaceToolDetailQueryType,
  GetMarketplaceToolDetailResponseType,
  GetMarketplaceToolVersionsResponseType,
  GetMarketplaceToolTagsResponseType,
  GetMarketplaceDownloadUrlQueryType,
  GetMarketplaceDownloadUrlResponseType
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { getCurrentRequestAbortController } from '@fastgpt/web/hooks/usePaginatedRequest';
import type { MarketplacePluginType } from '@fastgpt/global/core/plugin/marketplace/type';

export const getMarketplaceTools = async (
  body: GetMarketplaceToolsBodyType,
  cancelToken?: AbortController
) => {
  const signal = (cancelToken ?? getCurrentRequestAbortController())?.signal;
  const res = await fetch('api/tool/list', {
    signal,
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' }
  }).then((res) => res.json());
  return res.data as MarketplaceToolsResponseType;
};

export const getMarketplaceToolDetail = async ({
  toolId,
  version,
  type
}: GetMarketplaceToolDetailQueryType) => {
  const params = new URLSearchParams({ toolId });
  if (version) {
    params.set('version', version);
  }
  if (type) {
    params.set('type', type);
  }

  const res = await fetch(`api/tool/detail?${params.toString()}`, { method: 'GET' }).then((res) =>
    res.json()
  );
  return res.data as GetMarketplaceToolDetailResponseType;
};

export const getMarketplaceToolVersions = async (toolId?: string, type?: MarketplacePluginType) => {
  const params = new URLSearchParams();
  if (toolId) {
    params.set('toolId', toolId);
  }
  if (type) {
    params.set('type', type);
  }
  const queryString = params.toString();
  const res = await fetch(`api/tool/versions${queryString ? `?${queryString}` : ''}`, {
    method: 'GET'
  }).then((res) => res.json());
  return res.data as GetMarketplaceToolVersionsResponseType;
};

export const getToolTags = async () => {
  const res = await fetch('api/tool/tags', { method: 'GET' }).then((res) => res.json());
  return res.data as GetMarketplaceToolTagsResponseType;
};

export const getDownloadURL = async ({
  toolId,
  version,
  type
}: GetMarketplaceDownloadUrlQueryType) => {
  const params = new URLSearchParams({ toolId });
  if (version) {
    params.set('version', version);
  }
  if (type) {
    params.set('type', type);
  }

  const res = await fetch(`api/tool/getDownloadUrl?${params.toString()}`, { method: 'GET' }).then(
    (res) => res.json()
  );
  return res.data as GetMarketplaceDownloadUrlResponseType;
};
