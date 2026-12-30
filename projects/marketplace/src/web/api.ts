import { i18n } from 'next-i18next';
import { z } from 'zod';
import {
  getMarketplaceToolsResponseSchema,
  MarketplaceToolDetailSchema,
  GetMarketplaceToolVersionsResponseSchema,
  GetMarketplaceToolTagsResponseSchema,
  GetMarketplaceDownloadUrlResponseSchema,
  type GetMarketplaceToolsBodyType,
  type GetMarketplaceToolDetailQueryType,
  type GetMarketplaceDownloadUrlQueryType
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import {
  buildMarketplaceBatchDownloadChunks,
  DEFAULT_MARKETPLACE_BATCH_DOWNLOAD_URL_LENGTH
} from '@fastgpt/global/core/plugin/marketplace/utils';
import { getCurrentRequestAbortController } from '@fastgpt/web/hooks/usePaginatedRequest';
import type { MarketplacePluginType } from '@fastgpt/global/core/plugin/marketplace/type';

const requestMarketplace = async <T>(
  url: string,
  schema: z.ZodType<T>,
  options: RequestInit = { method: 'GET' }
): Promise<T> => {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(`Marketplace request failed (${response.status})`);
  const result = z.object({ code: z.literal(200), data: schema }).safeParse(await response.json());
  if (!result.success) {
    throw new Error(i18n?.t('common:core.chat.error.data_error'), { cause: result.error });
  }
  return result.data.data;
};

export const getMarketplaceTools = (
  body: GetMarketplaceToolsBodyType,
  cancelToken?: AbortController
) => {
  const signal = (cancelToken ?? getCurrentRequestAbortController())?.signal;
  return requestMarketplace('api/tool/list', getMarketplaceToolsResponseSchema(body.type), {
    signal,
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' }
  });
};

export const getMarketplaceToolDetail = ({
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

  return requestMarketplace(`api/tool/detail?${params.toString()}`, MarketplaceToolDetailSchema);
};

export const getMarketplaceToolVersions = (toolId?: string, type?: MarketplacePluginType) => {
  const params = new URLSearchParams();
  if (toolId) {
    params.set('toolId', toolId);
  }
  if (type) {
    params.set('type', type);
  }
  const queryString = params.toString();
  return requestMarketplace(
    `api/tool/versions${queryString ? `?${queryString}` : ''}`,
    GetMarketplaceToolVersionsResponseSchema
  );
};

export const getToolTags = () =>
  requestMarketplace('api/tool/tags', GetMarketplaceToolTagsResponseSchema);

export const getDownloadURL = ({ toolId, version, type }: GetMarketplaceDownloadUrlQueryType) => {
  const params = new URLSearchParams({ toolId });
  if (version) {
    params.set('version', version);
  }
  if (type) {
    params.set('type', type);
  }

  return requestMarketplace(
    `api/tool/getDownloadUrl?${params.toString()}`,
    GetMarketplaceDownloadUrlResponseSchema
  );
};

export const buildBatchDownloadUrls = ({
  toolIds,
  type,
  filename = 'fastgpt-plugins.zip',
  maxUrlLength = DEFAULT_MARKETPLACE_BATCH_DOWNLOAD_URL_LENGTH
}: {
  toolIds: readonly string[];
  type?: MarketplacePluginType;
  filename?: string;
  maxUrlLength?: number;
}): string[] =>
  buildMarketplaceBatchDownloadChunks({
    baseUrl: '',
    toolIds,
    type,
    filename,
    maxUrlLength
  }).map((chunk) => chunk.url);
