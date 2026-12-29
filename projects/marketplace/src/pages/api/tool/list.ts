import { getToolList } from '@/service/tool/data';
import { normalizePagination } from '@fastgpt/service/common/api/pagination';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { getPkgdownloadURL } from '@/service/s3';
import {
  GetMarketplaceToolsBodySchema,
  MarketplaceOfficialSource,
  type GetMarketplaceToolsBodyType,
  type MarketplaceToolsResponseType,
  type MarketplaceSourceFilterType
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

const getToolTags = (item: { tags?: readonly string[] | null }): readonly string[] =>
  Array.isArray(item.tags) ? item.tags : [];

const hasSecretSchemaProperties = (secretSchema?: { properties?: Record<string, unknown> }) =>
  !!secretSchema?.properties && Object.keys(secretSchema.properties).length > 0;

const matchSource = (itemSource: string | undefined, source: MarketplaceSourceFilterType) => {
  if (source === MarketplaceOfficialSource) {
    return !itemSource || itemSource === MarketplaceOfficialSource;
  }

  return itemSource === source;
};

async function handler(
  req: ApiRequestProps<GetMarketplaceToolsBodyType, Record<string, never>>,
  res: ApiResponseType<any>
): Promise<MarketplaceToolsResponseType> {
  const { body } = parseApiInput({
    req,
    bodySchema: GetMarketplaceToolsBodySchema
  });
  const { pageSize, offset } = normalizePagination(body);
  const { searchKey, tags, source, type = 'tool' } = body;

  const data = await getToolList({ type });
  const filteredData = data.filter((item) => {
    if (item.parentId) {
      return false;
    }
    if (
      searchKey &&
      !(
        Object.values(item.name).join('') +
        Object.values(item.description).join('') +
        item.toolId
      ).includes(searchKey)
    )
      return false;
    if (tags && !tags.some((tag) => getToolTags(item).includes(tag))) return false;
    if (source && !matchSource(item.source, source)) return false;
    return true;
  });

  return {
    list: filteredData.slice(offset, offset + pageSize).map((item) => ({
      ...item,
      hasSecret: hasSecretSchemaProperties(item.secretSchema),
      downloadCount: item.downloadCount,
      downloadUrl: item.downloadUrl || getPkgdownloadURL(item.toolId)
    })),
    total: filteredData.length
  };
}

export default NextAPI(handler);
