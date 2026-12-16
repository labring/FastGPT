import { resolveMarketplaceClientCompatibility } from '@/service/plugin/compatibility';
import { getToolList } from '@/service/tool/data';
import type { PaginationProps } from '@fastgpt/global/openapi/api';
import { parsePaginationRequest } from '@fastgpt/service/common/api/pagination';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { getPkgdownloadURL } from '@/service/s3';
import {
  GetMarketplaceToolsBodySchema,
  MarketplaceOfficialSource,
  MarketplaceToolsResponseSchema,
  type MarketplaceSourceFilterType,
  type MarketplaceToolListItemType,
  type MarketplaceToolsResponseType
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

export type ToolListQuery = Record<string, never>;
export type ToolListBody = PaginationProps<{
  searchKey?: string;
  tags?: string[];
  source?: MarketplaceSourceFilterType;
  type?: 'tool' | 'moderation';
}>;

export type ToolListItem = MarketplaceToolListItemType;
export type ToolListResponse = MarketplaceToolsResponseType;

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
  req: ApiRequestProps<ToolListBody, ToolListQuery>,
  res: ApiResponseType<any>
): Promise<ToolListResponse> {
  const { body } = parseApiInput({
    req,
    bodySchema: GetMarketplaceToolsBodySchema
  });
  const { pageSize, offset } = parsePaginationRequest(req);
  const { searchKey, tags, source, type = 'tool' } = body;
  const client = resolveMarketplaceClientCompatibility(req);

  const data = await getToolList({ type, client });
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

  return MarketplaceToolsResponseSchema.parse({
    list: filteredData.slice(offset, offset + pageSize).map((item) => ({
      ...item,
      hasSecret: hasSecretSchemaProperties(item.secretSchema),
      downloadCount: item.downloadCount,
      downloadUrl: item.downloadUrl || getPkgdownloadURL(item.toolId)
    })),
    total: filteredData.length
  });
}

export default NextAPI(handler);
