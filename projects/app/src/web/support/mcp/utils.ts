import { stripUrlTrailingSlash } from '@fastgpt/global/common/string/url';

/** 生成工作台和应用发布共用的客户端配置。 */
export const stringifyMcpClientConfig = ({
  systemTitle,
  id,
  url
}: {
  systemTitle?: string;
  id: string;
  url: string;
}) =>
  JSON.stringify({ mcpServers: { [`${systemTitle || 'FastGPT'}-mcp-${id}`]: { url } } }, null, 2);

/** 把客户端可见的路径前缀传给 SSE 服务，反向代理可以在转发时剥离该前缀。 */
export const getOutLinkMcpSseUrl = (baseUrl: string, shareId: string) => {
  const url = new URL(baseUrl);
  const pathPrefix = stripUrlTrailingSlash(url.pathname);
  url.pathname = `${pathPrefix}/outLink/${shareId}/sse`;
  if (pathPrefix) url.searchParams.set('pathPrefix', pathPrefix);
  return url;
};
