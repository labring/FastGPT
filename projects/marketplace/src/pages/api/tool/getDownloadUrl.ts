import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import {
  GetMarketplaceDownloadUrlQuerySchema,
  GetMarketplaceDownloadUrlsBodySchema
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import type { MarketplacePluginType } from '@fastgpt/global/core/plugin/marketplace/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { NextAPI } from '@/service/middleware/entry';
import { getToolList } from '@/service/tool/data';
import { getPkgdownloadURL } from '@/service/s3';
import { increaseDownloadCount } from '@/service/downloadCount';

export type GetDownloadURLQuery = {
  toolId?: string;
  version?: string;
  type?: MarketplacePluginType;
};
export type GetDownloadURLBody = {
  toolIds?: string[];
};
export type GetDownloadURLResponse = string | string[];

async function handler(
  req: ApiRequestProps<GetDownloadURLBody, GetDownloadURLQuery>,
  res: ApiResponseType<any>
): Promise<GetDownloadURLResponse> {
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
          body: {} as Partial<GetDownloadURLBody>
        };
  const { toolId, version, type } = query;
  const { toolIds } = body;
  if (!toolId && !toolIds) {
    throw new Error('toolId or toolIds is required');
  }

  const filterTools = toolIds && toolIds.length > 0 ? toolIds : toolId ? [toolId] : [];
  const toolList =
    toolId && version
      ? await getToolList({ ...(type ? { type } : {}), toolId: toolId.split('/')[0], version })
      : await (type ? getToolList({ type }) : getToolList());
  const tools = toolList.filter((item) => filterTools.includes(item.toolId));

  if (toolId && version && tools.length === 0) {
    throw new Error('tool not found');
  }

  for await (const tool of tools) {
    await increaseDownloadCount(tool.toolId, tool.type ?? type ?? 'tool');
  }

  return toolId
    ? tools[0]?.downloadUrl || getPkgdownloadURL(toolId)
    : Array.from(tools.map((tool) => tool.downloadUrl || getPkgdownloadURL(tool.toolId)));
}
export default NextAPI(handler);
