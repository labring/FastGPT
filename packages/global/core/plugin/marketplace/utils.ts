import type { MarketplacePluginType } from './type';

export const MAX_BATCH_DOWNLOAD_MARKETPLACE_TOOLS = 100;
export const DEFAULT_MARKETPLACE_BATCH_DOWNLOAD_TOOLS_PER_ZIP = 50;
export const DEFAULT_MARKETPLACE_BATCH_DOWNLOAD_URL_LENGTH = 1800;

export type MarketplaceBatchDownloadChunk = {
  toolIds: string[];
  url: string;
};

/**
 * 构建插件市场无压缩流式 `.zip` 批量下载分片与 URL 列表。
 * 当工具数量或 URL 长度超过阈值时自动拆分为多个 `.zip` 分片，兼容 `fastgpt-plugin` 的 `.zip` 扩展名检测与 HTTP GET 限制。
 */
export const buildMarketplaceBatchDownloadChunks = ({
  baseUrl = '',
  toolIds,
  type,
  filename = 'fastgpt-plugins.zip',
  maxToolsPerZip = DEFAULT_MARKETPLACE_BATCH_DOWNLOAD_TOOLS_PER_ZIP,
  maxUrlLength = DEFAULT_MARKETPLACE_BATCH_DOWNLOAD_URL_LENGTH
}: {
  baseUrl?: string;
  toolIds: readonly string[];
  type?: MarketplacePluginType;
  filename?: string;
  maxToolsPerZip?: number;
  maxUrlLength?: number;
}): MarketplaceBatchDownloadChunk[] => {
  const uniqueToolIds = Array.from(new Set(toolIds.map((id) => id.trim()).filter(Boolean)));
  if (uniqueToolIds.length === 0) return [];

  const trimmedBaseUrl = baseUrl.trim().replace(/\/+$/, '');
  const pathPrefix = trimmedBaseUrl
    ? `${trimmedBaseUrl}/api/tool/batchDownload/${encodeURIComponent(filename)}`
    : `api/tool/batchDownload/${encodeURIComponent(filename)}`;
  const safeLimit = Math.min(MAX_BATCH_DOWNLOAD_MARKETPLACE_TOOLS, Math.max(1, maxToolsPerZip));

  const buildUrl = (chunk: string[]) => {
    const params = new URLSearchParams({
      toolIds: chunk.join(',')
    });
    if (type) {
      params.set('type', type);
    }
    return `${pathPrefix}?${params.toString()}`;
  };

  const chunks: MarketplaceBatchDownloadChunk[] = [];
  let currentChunk: string[] = [];

  for (const toolId of uniqueToolIds) {
    const nextChunk = [...currentChunk, toolId];
    const nextUrl = buildUrl(nextChunk);
    if (
      currentChunk.length > 0 &&
      (nextChunk.length > safeLimit || nextUrl.length > maxUrlLength)
    ) {
      chunks.push({
        toolIds: currentChunk,
        url: buildUrl(currentChunk)
      });
      currentChunk = [toolId];
    } else {
      currentChunk = nextChunk;
    }
  }

  if (currentChunk.length > 0) {
    chunks.push({
      toolIds: currentChunk,
      url: buildUrl(currentChunk)
    });
  }

  return chunks;
};

/**
 * 从插件市场 `.zip` 批量下载 URL 中解析去重后的 `toolIds` 列表。
 * 非法 URL、非 `.zip` 路径或缺少 `toolIds` 参数时返回 `undefined`。
 */
export const extractToolIdsFromBatchDownloadUrl = (url: string): string[] | undefined => {
  try {
    const parsedUrl = new URL(url);
    const fileName = parsedUrl.pathname.split('/').filter(Boolean).pop() ?? '';
    if (!fileName.toLowerCase().endsWith('.zip')) return undefined;

    const toolIds = Array.from(
      new Set(
        parsedUrl.searchParams
          .getAll('toolIds')
          .flatMap((value) => value.split(','))
          .map((id) => id.trim())
          .filter(Boolean)
      )
    );
    return toolIds.length > 0 ? toolIds : undefined;
  } catch {
    return undefined;
  }
};
