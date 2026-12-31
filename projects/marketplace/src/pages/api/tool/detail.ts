import { resolveMarketplaceClientCompatibility } from '@/service/plugin/compatibility';
import { getToolDetails } from '@/service/tool/data';
import { getPkgdownloadURL, getReadmeURL } from '@/service/s3';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import {
  GetMarketplaceToolDetailQuerySchema,
  MarketplaceToolDetailSchema,
  type GetMarketplaceToolDetailQueryType,
  type GetMarketplaceToolDetailResponseType
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { MarketplaceHttpError, NextAPI } from '@/service/middleware/entry';

export type ToolDetailQuery = GetMarketplaceToolDetailQueryType;
export type ToolDetailBody = Record<string, never>;
export type ToolDetailResponse = GetMarketplaceToolDetailResponseType;

async function handler(
  req: ApiRequestProps<ToolDetailBody, ToolDetailQuery>,
  _res: ApiResponseType<any>
): Promise<ToolDetailResponse> {
  const {
    query: { toolId, version, type }
  } = parseApiInput({
    req,
    querySchema: GetMarketplaceToolDetailQuerySchema
  });

  const client = resolveMarketplaceClientCompatibility(req);
  const { tools, packageTool, parentToolId } = await getToolDetails({
    toolId,
    version,
    type,
    client
  });

  if (tools.length < 1) {
    throw new MarketplaceHttpError(404, 'tool not found');
  }

  return MarketplaceToolDetailSchema.parse({
    tools: tools.map((tool) => ({
      ...tool,
      readme: tool.readme || tool.readmeUrl || getReadmeURL(parentToolId)
    })),
    downloadCount: packageTool?.downloadCount ?? 0,
    downloadUrl: packageTool?.downloadUrl || getPkgdownloadURL(parentToolId)
  });
}

export default NextAPI(handler);
