import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import {
  GetMarketplaceDownloadUrlQuerySchema,
  GetMarketplaceDownloadUrlsBodySchema,
  type GetMarketplaceDownloadUrlQueryType,
  type GetMarketplaceDownloadUrlsBodyType
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { NextAPI } from '@/service/middleware/entry';
import { getToolList } from '@/service/tool/data';
import { getPkgdownloadURL } from '@/service/s3';
import { increaseDownloadCount } from '@/service/downloadCount';

export type GetDownloadURLQuery = Partial<GetMarketplaceDownloadUrlQueryType>;
export type GetDownloadURLBody = Partial<GetMarketplaceDownloadUrlsBodyType>;
export type GetDownloadURLResponse = string | string[];

async function handler(
  req: ApiRequestProps<GetDownloadURLBody, GetDownloadURLQuery>,
  _res: ApiResponseType<any>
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
  const { toolId, version, type: queryType } = query;
  const { toolIds, type: bodyType } = body;
  const targetType = bodyType ?? queryType;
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

  for await (const tool of tools) {
    await increaseDownloadCount(tool.toolId, tool.type ?? targetType ?? 'tool');
  }

  return toolId
    ? tools[0]?.downloadUrl || getPkgdownloadURL(toolId)
    : Array.from(tools.map((tool) => tool.downloadUrl || getPkgdownloadURL(tool.toolId)));
}
export default NextAPI(handler);
