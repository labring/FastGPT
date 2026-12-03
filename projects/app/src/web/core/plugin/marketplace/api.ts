import { GET, POST } from '@/web/common/api/request';
import type {
  GetMarketplaceToolsBodyType,
  MarketplaceToolsResponseType,
  GetMarketplaceToolDetailQueryType,
  GetMarketplaceToolDetailResponseType,
  GetMarketplaceToolTagsResponseType,
  GetMarketplaceToolVersionsResponseType,
  GetMarketplaceDownloadUrlResponseType,
  GetMarketplaceDownloadUrlsResponseType
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';

export const getMarketplaceTools = (data: GetMarketplaceToolsBodyType) =>
  POST<MarketplaceToolsResponseType>({ url: '/marketplace/api/tool/list', data });

export const getMarketplaceToolDetail = (data: GetMarketplaceToolDetailQueryType) =>
  GET<GetMarketplaceToolDetailResponseType>({ url: '/marketplace/api/tool/detail', params: data });

export const getMarketPlaceToolTags = () =>
  GET<GetMarketplaceToolTagsResponseType>({ url: '/marketplace/api/tool/tags' });

export const getMarketplaceDownloadURL = ({
  toolId,
  version,
  type
}: {
  toolId: string;
  version?: string;
  type?: 'tool' | 'moderation';
}) =>
  GET<GetMarketplaceDownloadUrlResponseType>({
    url: '/marketplace/api/tool/getDownloadUrl',
    params: {
      toolId,
      ...(version ? { version } : {}),
      ...(type ? { type } : {})
    }
  });

export const getMarketplaceDownloadURLs = (toolIds: string[]) =>
  POST<GetMarketplaceDownloadUrlsResponseType>({
    url: '/marketplace/api/tool/getDownloadUrl',
    data: {
      toolIds
    }
  });

export const getMarketplaceToolVersions = (toolId?: string, type?: 'tool' | 'moderation') =>
  GET<GetMarketplaceToolVersionsResponseType>({
    url: '/marketplace/api/tool/versions',
    params: {
      ...(toolId ? { toolId } : {}),
      ...(type ? { type } : {})
    }
  });
