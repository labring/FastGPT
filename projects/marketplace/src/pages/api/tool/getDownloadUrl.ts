import type { ApiRequestProps } from '@fastgpt/next/type';
import {
  GetMarketplaceDownloadUrlQuerySchema,
  GetMarketplaceDownloadUrlResponseSchema,
  GetMarketplaceDownloadUrlsResponseSchema,
  GetMarketplaceDownloadUrlsBodySchema,
  type GetMarketplaceDownloadUrlQueryType,
  type GetMarketplaceDownloadUrlResponseType,
  type GetMarketplaceDownloadUrlsResponseType,
  type GetMarketplaceDownloadUrlsBodyType
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { NextAPI } from '@/service/middleware/entry';
import { getToolList } from '@/service/tool/data';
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
    throw new Error('toolId or toolIds is required');
  }

  const filterTools = toolIds && toolIds.length > 0 ? toolIds : toolId ? [toolId] : [];
  const toolList =
    toolId && version
      ? await getToolList({
          ...(targetType ? { type: targetType } : {}),
          toolId: toolId.split('/')[0],
          version
        })
      : await (targetType ? getToolList({ type: targetType }) : getToolList());
  // 按请求顺序映射结果，确保批量更新时 downloadUrls 与 toolIds 的数组下标一一对应。
  const toolMap = new Map(toolList.map((item) => [item.toolId, item]));
  const tools = filterTools.flatMap((id) => {
    const matched = toolMap.get(id);
    return matched ? [matched] : [];
  });

  if (toolId && version && tools.length === 0) {
    throw new Error('tool not found');
  }

  const result = toolId
    ? GetMarketplaceDownloadUrlResponseSchema.parse(
        tools[0]?.downloadUrl || getPkgdownloadURL(toolId)
      )
    : GetMarketplaceDownloadUrlsResponseSchema.parse(
        tools.map((tool) => tool.downloadUrl || getPkgdownloadURL(tool.toolId))
      );

  for (const tool of tools) {
    await increaseDownloadCount(tool.toolId, tool.type ?? targetType ?? 'tool');
  }
  return result;
}
export default NextAPI(handler);
