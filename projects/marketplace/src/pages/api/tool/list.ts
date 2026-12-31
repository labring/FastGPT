import { getToolList } from '@/service/tool/data';
import { normalizePagination } from '@fastgpt/service/common/api/pagination';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { getPkgdownloadURL } from '@/service/s3';
import {
  GetMarketplaceToolsBodySchema,
  getMarketplaceToolsResponseSchema,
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

const getModelSearchText = (meta: Record<string, unknown> | undefined): string => {
  if (!meta) return '';
  const parts: string[] = [];
  if (typeof meta.provider === 'string') {
    parts.push(meta.provider);
  }
  if (Array.isArray(meta.models)) {
    for (const model of meta.models) {
      if (!model || typeof model !== 'object') continue;
      const item = model as { model?: unknown; name?: unknown };
      if (typeof item.model === 'string') parts.push(item.model);
      if (typeof item.name === 'string') parts.push(item.name);
    }
  }
  return parts.join(' ');
};

async function handler(
  req: ApiRequestProps<GetMarketplaceToolsBodyType, Record<string, never>>
): Promise<MarketplaceToolsResponseType> {
  const { body } = parseApiInput({
    req,
    bodySchema: GetMarketplaceToolsBodySchema
  });
  const { pageSize, offset } = normalizePagination(body);
  const { searchKey, tags, source, type = 'tool' } = body;

  const data = await getToolList({ type });
  const normalizedSearch = searchKey?.trim().toLowerCase();
  const filteredData = data.filter((item) => {
    if (item.parentId) {
      return false;
    }
    if (normalizedSearch) {
      const searchable = [
        ...Object.values(item.name),
        ...Object.values(item.description),
        item.toolId,
        ...(type === 'model' ? [getModelSearchText(item.meta)] : [])
      ]
        .join(' ')
        .toLowerCase();
      if (!searchable.includes(normalizedSearch)) {
        return false;
      }
    }
    if (tags && !tags.some((tag) => getToolTags(item).includes(tag))) return false;
    if (source && !matchSource(item.source, source)) return false;
    return true;
  });

  return getMarketplaceToolsResponseSchema(type).parse({
    list: filteredData.slice(offset, offset + pageSize).map((item) => ({
      ...item,
      hasSecret: hasSecretSchemaProperties(item.secretSchema),
      downloadUrl: item.downloadUrl || getPkgdownloadURL(item.toolId)
    })),
    total: filteredData.length
  });
}

export default NextAPI(handler);
