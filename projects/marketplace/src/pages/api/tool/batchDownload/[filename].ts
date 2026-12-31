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
  guardReadableBeforeConsume,
  MarketplaceToolsNotFoundError,
  resolveBatchDownloadEntries,
  writeMarketplacePluginsZip,
  type GuardedReadableStream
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
  let firstStreamGuard: GuardedReadableStream | undefined;

  try {
    const entries = await resolveBatchDownloadEntries({ toolIds, type });
    if (abortContext.signal.aborted || res.destroyed) {
      if (!res.destroyed) {
        res.destroy?.();
      }
      return;
    }

    // 1. 先预打开首个 S3 对象流并立即绑定预消费 error 监听；若失败则仍处于 JSON 响应阶段，避免向客户端输出损坏的 ZIP。
    const firstStream = await downloadStreamFromS3(entries[0].objectKey, abortContext.signal);
    firstStreamGuard = guardReadableBeforeConsume(firstStream);
    if (abortContext.signal.aborted || res.destroyed) {
      firstStreamGuard.destroySafely();
      if (!res.destroyed) {
        res.destroy?.();
      }
      return;
    }
    const earlyFirstStreamError = firstStreamGuard.getEarlyError();
    if (earlyFirstStreamError !== undefined) {
      throw earlyFirstStreamError;
    }

    // 2. 确认可开始传输后再累计下载次数；每次等待后检查断连与首流提前报错。
    for (const entry of entries) {
      await increaseDownloadCount(entry.toolId, entry.type);
      if (abortContext.signal.aborted || res.destroyed) {
        firstStreamGuard.destroySafely();
        if (!res.destroyed) {
          res.destroy?.();
        }
        return;
      }
      const earlyDuringCountError = firstStreamGuard.getEarlyError();
      if (earlyDuringCountError !== undefined) {
        throw earlyDuringCountError;
      }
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

    const prefetchedFirstStream = firstStreamGuard.stream;
    firstStreamGuard.detach();
    await writeMarketplacePluginsZip({
      destination: res,
      entries,
      signal: abortContext.signal,
      prefetchedFirstStream,
      openEntryStream: downloadStreamFromS3
    });
    firstStreamGuard = undefined;
  } catch (error) {
    firstStreamGuard?.destroySafely();

    if (abortContext.signal.aborted || res.destroyed) {
      if (!res.destroyed) {
        res.destroy?.();
      }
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
