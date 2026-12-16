import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import {
  GetMarketplaceDownloadUrlQuerySchema,
  GetMarketplaceDownloadUrlResponseSchema,
  GetMarketplaceDownloadUrlsBodySchema,
  GetMarketplaceDownloadUrlsResponseSchema,
  type GetMarketplaceDownloadUrlQueryType,
  type GetMarketplaceDownloadUrlResponseType,
  type GetMarketplaceDownloadUrlsBodyType,
  type GetMarketplaceDownloadUrlsResponseType
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { MarketplaceHttpError, NextAPI } from '@/service/middleware/entry';
import { resolveMarketplaceClientCompatibility } from '@/service/plugin/compatibility';
import { getToolList } from '@/service/tool/data';
import { getPkgdownloadURL } from '@/service/s3';
import { increaseDownloadCount } from '@/service/downloadCount';

async function handler(
  req: ApiRequestProps<
    Partial<GetMarketplaceDownloadUrlsBodyType>,
    Partial<GetMarketplaceDownloadUrlQueryType>
  >,
  res: ApiResponseType<any>
): Promise<GetMarketplaceDownloadUrlResponseType | GetMarketplaceDownloadUrlsResponseType> {
  const { query, body } =
    req.method === 'POST'
      ? parseApiInput({
          req,
          querySchema: GetMarketplaceDownloadUrlQuerySchema.partial(),
          bodySchema: GetMarketplaceDownloadUrlsBodySchema.partial()
        })
      : {
          query: parseApiInput({
            req,
            querySchema: GetMarketplaceDownloadUrlQuerySchema.partial()
          }).query,
          body: { toolIds: undefined }
        };
  const { toolId, version, type } = query;
  const { toolIds } = body;
  if (!toolId && !toolIds) {
    throw new MarketplaceHttpError(400, 'toolId or toolIds is required');
  }

  const client = resolveMarketplaceClientCompatibility(req);

  if (toolId) {
    const toolList = version
      ? await getToolList({
          ...(type ? { type } : {}),
          toolId: toolId.split('/')[0],
          version,
          client,
          includeIncompatibleInLegacy: true
        })
      : await getToolList({ ...(type ? { type } : {}), client });
    const matched = toolList.find((item) => item.toolId === toolId);

    if (matched?.compatible === false) {
      throw new MarketplaceHttpError(
        400,
        'tool version is not compatible with current plugin server'
      );
    }

    if (!matched) {
      if (version || client.mode !== 'all') {
        throw new MarketplaceHttpError(404, 'tool not found');
      }
      return GetMarketplaceDownloadUrlResponseSchema.parse(getPkgdownloadURL(toolId));
    }

    await increaseDownloadCount(matched.toolId, matched.type ?? type ?? 'tool');
    return GetMarketplaceDownloadUrlResponseSchema.parse(
      matched.downloadUrl || getPkgdownloadURL(toolId)
    );
  }

  const requestedToolIds = toolIds ?? [];
  const toolList = await getToolList({ ...(type ? { type } : {}), client });
  const toolMap = new Map(toolList.map((item) => [item.toolId, item]));
  const resolvedTools = requestedToolIds.map((requestedId) => {
    const matched = toolMap.get(requestedId);
    if (!matched || matched.compatible === false) {
      throw new MarketplaceHttpError(400, `No compatible version found for tool: ${requestedId}`);
    }
    return matched;
  });

  for await (const tool of resolvedTools) {
    await increaseDownloadCount(tool.toolId, tool.type ?? type ?? 'tool');
  }

  return GetMarketplaceDownloadUrlsResponseSchema.parse(
    resolvedTools.map((tool) => tool.downloadUrl || getPkgdownloadURL(tool.toolId))
  );
}
export default NextAPI(handler);
