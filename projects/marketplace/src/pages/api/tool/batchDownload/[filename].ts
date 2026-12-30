import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { getContentDisposition } from '@fastgpt/global/common/file/tools';
import {
  BatchDownloadMarketplaceFilenameSchema,
  BatchDownloadMarketplaceToolsBodySchema,
  BatchDownloadMarketplaceToolsQuerySchema
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { NextAPI } from '@/service/middleware/entry';
import { increaseDownloadCount } from '@/service/downloadCount';
import { getLogger, LogCategories } from '@/service/logger';
import { downloadStreamFromS3 } from '@/service/s3';
import {
  MarketplaceToolsNotFoundError,
  resolveBatchDownloadEntries,
  writeMarketplacePluginsZip
} from '@/service/tool/archive';
import { z } from 'zod';

const logger = getLogger(LogCategories.MODULE.API);

const BatchDownloadFilenameQuerySchema = z.object({
  filename: BatchDownloadMarketplaceFilenameSchema
});

const ZIP_RESPONSE_HEADERS = [
  'Content-Type',
  'Content-Disposition',
  'Cache-Control',
  'X-Accel-Buffering'
] as const;

const createClientAbortController = (req: ApiRequestProps, res: ApiResponseType) => {
  const abortController = new AbortController();
  const abort = () => {
    if (!abortController.signal.aborted && !res.writableFinished) {
      abortController.abort(new Error('Client aborted marketplace batch download'));
    }
  };
  const onClose = () => {
    if (!res.writableFinished) {
      abort();
    }
  };

  if (res.destroyed || Boolean((req as { aborted?: boolean }).aborted)) {
    abort();
  }

  req.on?.('aborted', abort);
  res.on?.('close', onClose);

  return {
    signal: abortController.signal,
    cleanup: () => {
      req.off?.('aborted', abort);
      res.off?.('close', onClose);
    }
  };
};

async function handler(req: ApiRequestProps, res: ApiResponseType): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.status(405).json({
      code: 405,
      message: 'Method not allowed'
    });
    return;
  }

  const { filename, toolIds, type } = (() => {
    if (req.method === 'POST') {
      const { query, body } = parseApiInput({
        req,
        querySchema: BatchDownloadFilenameQuerySchema,
        bodySchema: BatchDownloadMarketplaceToolsBodySchema
      });
      return {
        filename: query.filename,
        toolIds: body.toolIds,
        type: body.type
      };
    }

    const { query } = parseApiInput({
      req,
      querySchema: BatchDownloadMarketplaceToolsQuerySchema
    });
    return query;
  })();

  const abortContext = createClientAbortController(req, res);
  let firstStream: Awaited<ReturnType<typeof downloadStreamFromS3>> | undefined;

  try {
    const entries = await resolveBatchDownloadEntries({ toolIds, type });
    if (abortContext.signal.aborted || res.destroyed) {
      return;
    }

    // 1. 先预打开首个 S3 对象流；若失败则仍处于 JSON 响应阶段，避免向客户端输出损坏的 ZIP。
    firstStream = await downloadStreamFromS3(entries[0].objectKey, abortContext.signal);
    if (abortContext.signal.aborted || res.destroyed) {
      firstStream.destroy();
      return;
    }

    // 2. 确认可开始传输后再累计下载次数。
    for (const entry of entries) {
      await increaseDownloadCount(entry.toolId, entry.type);
    }

    if (abortContext.signal.aborted || res.destroyed) {
      firstStream.destroy();
      return;
    }

    // 3. 设置无压缩流式 ZIP 响应头并顺序写入所有 .pkg 文件。
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      getContentDisposition({
        filename,
        type: 'attachment'
      })
    );
    res.setHeader('Cache-Control', 'no-store, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');

    await writeMarketplacePluginsZip({
      destination: res,
      entries,
      signal: abortContext.signal,
      prefetchedFirstStream: firstStream,
      openEntryStream: downloadStreamFromS3
    });
    firstStream = undefined;
  } catch (error) {
    firstStream?.destroy();

    if (abortContext.signal.aborted || res.destroyed) {
      return;
    }

    if (!res.headersSent) {
      ZIP_RESPONSE_HEADERS.forEach((header) => res.removeHeader?.(header));
      if (error instanceof MarketplaceToolsNotFoundError) {
        throw error;
      }
      logger.error('Marketplace batch download failed', { error });
      throw new Error('Internal Server Error');
    }

    logger.error('Marketplace batch download zip stream failed after headers sent', { error });
    if (!res.destroyed) {
      res.destroy?.(error instanceof Error ? error : undefined);
    }
  } finally {
    abortContext.cleanup();
  }
}

export default NextAPI(handler);

export const config = {
  api: {
    responseLimit: false
  }
};
