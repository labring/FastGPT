import type { ApiRequestProps } from '@fastgpt/next/type';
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
import { resolveToolDownloadTarget, resolveToolDownloadTargets } from '@/service/tool/data';
import { getPkgdownloadURL } from '@/service/s3';
import { increaseDownloadCount } from '@/service/downloadCount';

async function handler(
  req: ApiRequestProps<
    Partial<GetMarketplaceDownloadUrlsBodyType>,
    Partial<GetMarketplaceDownloadUrlQueryType>
  >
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
          body: undefined
        };
  const { toolId, version, type: queryType } = query;
  const toolIds = body?.toolIds;
  const targetType = body?.type ?? queryType;
  if (!toolId && !toolIds) {
    throw new MarketplaceHttpError(400, 'toolId or toolIds is required');
  }

  const client = resolveMarketplaceClientCompatibility(req);

  if (toolId) {
    const matched = await resolveToolDownloadTarget({
      toolId,
      ...(targetType ? { type: targetType } : {}),
      ...(version ? { version } : {}),
      client
    });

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

    const result = GetMarketplaceDownloadUrlResponseSchema.parse(
      matched.downloadUrl || getPkgdownloadURL(toolId)
    );
    await increaseDownloadCount(matched.toolId, matched.type ?? targetType ?? 'tool');
    return result;
  }

  const requestedToolIds = toolIds ?? [];
  const resolvedMap = await resolveToolDownloadTargets({
    toolIds: requestedToolIds,
    ...(targetType ? { type: targetType } : {}),
    client
  });
  const resolvedTools = requestedToolIds.map((requestedId) => {
    const matched = resolvedMap.get(requestedId);
    if (!matched || !matched.compatible) {
      throw new MarketplaceHttpError(400, `No compatible version found for tool: ${requestedId}`);
    }
    return matched;
  });

  const result = GetMarketplaceDownloadUrlsResponseSchema.parse(
    resolvedTools.map((tool) => tool.downloadUrl || getPkgdownloadURL(tool.toolId))
  );
  for (const tool of resolvedTools) {
    await increaseDownloadCount(tool.toolId, tool.type ?? targetType ?? 'tool');
  }
  return result;
}
export default NextAPI(handler);
