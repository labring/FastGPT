import { GET, POST } from '@/web/common/api/request';
import {
  assertResponseObject,
  normalizeArrayResponse,
  normalizeListResponse
} from '@/web/common/api/readBoundary';
import type { MarketplacePluginType } from '@fastgpt/global/core/plugin/marketplace/type';
import {
  MarketplaceToolBaseSchema,
  MarketplaceToolVersionSchema,
  type GetMarketplaceToolsBodyType,
  type MarketplaceToolsResponseType,
  type GetMarketplaceToolDetailQueryType,
  type GetMarketplaceToolDetailResponseType,
  type GetMarketplaceToolTagsResponseType,
  type GetMarketplaceToolVersionsResponseType,
  type GetMarketplaceDownloadUrlResponseType,
  type GetMarketplaceDownloadUrlsResponseType
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';

const normalizeMarketplacePluginType = (type: unknown) =>
  MarketplaceToolBaseSchema.shape.type.parse(type);

export const getMarketplaceTools = async (
  data: GetMarketplaceToolsBodyType
): Promise<MarketplaceToolsResponseType> => {
  const response = await POST<MarketplaceToolsResponseType>({
    url: '/marketplace/api/tool/list',
    data
  });

  // 通用 HTTP 客户端直接返回 data.data，在读取边界运行共享读 Schema 归一化插件类型：
  // 省略 type 的旧版响应默认归入 'tool'，显式未知类型（如 'future'）降级为 'unknown'。
  return normalizeListResponse(response, (item) => ({
    ...item,
    type: normalizeMarketplacePluginType(item.type)
  }));
};

export const getMarketplaceToolDetail = async (
  data: GetMarketplaceToolDetailQueryType
): Promise<GetMarketplaceToolDetailResponseType> => {
  const response = assertResponseObject(
    await GET<GetMarketplaceToolDetailResponseType>({
      url: '/marketplace/api/tool/detail',
      params: data
    }),
    'marketplace tool detail'
  );

  return {
    ...response,
    tools: normalizeArrayResponse(response.tools, (item) => ({
      ...item,
      type: normalizeMarketplacePluginType(item.type)
    }))
  };
};

export const getMarketPlaceToolTags = () =>
  GET<GetMarketplaceToolTagsResponseType>({ url: '/marketplace/api/tool/tags' });

export const getMarketplaceDownloadURL = ({
  toolId,
  version,
  type
}: {
  toolId: string;
  version?: string;
  type?: MarketplacePluginType;
}) =>
  GET<GetMarketplaceDownloadUrlResponseType>({
    url: '/marketplace/api/tool/getDownloadUrl',
    params: {
      toolId,
      ...(version ? { version } : {}),
      ...(type ? { type } : {})
    }
  });

export const getMarketplaceDownloadURLs = (toolIds: string[], type?: MarketplacePluginType) =>
  POST<GetMarketplaceDownloadUrlsResponseType>({
    url: '/marketplace/api/tool/getDownloadUrl',
    data: {
      toolIds,
      ...(type ? { type } : {})
    }
  });

export const getMarketplaceToolVersions = async (
  toolId?: string,
  type?: MarketplacePluginType
): Promise<GetMarketplaceToolVersionsResponseType> => {
  const response = await GET<GetMarketplaceToolVersionsResponseType>({
    url: '/marketplace/api/tool/versions',
    params: {
      ...(toolId ? { toolId } : {}),
      ...(type ? { type } : {})
    }
  });

  return normalizeArrayResponse(response, (item) => ({
    ...item,
    type: MarketplaceToolVersionSchema.shape.type.parse(item.type)
  }));
};
