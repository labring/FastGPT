import { resolveMarketplaceClientCompatibility } from '@/service/plugin/compatibility';
import { getToolVersionList } from '@/service/tool/data';
import {
  GetMarketplaceToolVersionsQuerySchema,
  GetMarketplaceToolVersionsResponseSchema,
  type GetMarketplaceToolVersionsQueryType,
  type GetMarketplaceToolVersionsResponseType
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';

export type ToolListQuery = GetMarketplaceToolVersionsQueryType;
export type ToolListBody = Record<string, never>;

export type ToolListResponse = GetMarketplaceToolVersionsResponseType;

async function handler(
  req: ApiRequestProps<ToolListBody, ToolListQuery>,
  res: ApiResponseType<any>
): Promise<ToolListResponse> {
  const {
    query: { toolId, type }
  } = parseApiInput({
    req,
    querySchema: GetMarketplaceToolVersionsQuerySchema
  });

  const client = resolveMarketplaceClientCompatibility(req);
  return GetMarketplaceToolVersionsResponseSchema.parse(
    await getToolVersionList({ toolId, type, client })
  );
}

export default NextAPI(handler);
