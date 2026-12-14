import type { NextApiRequest, NextApiResponse } from 'next';
import { jsonRes } from '@fastgpt/service/common/response';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { stream2Encoding } from '@fastgpt/service/common/file/gridfs/utils';
import { authFileToken } from '@fastgpt/service/support/permission/auth/file';
import { isS3ObjectKey } from '@fastgpt/service/common/s3/utils';
import { getS3DatasetSource } from '@fastgpt/service/common/s3/sources/dataset';
import { getContentDisposition } from '@fastgpt/global/common/file/tools';
import { pipeline } from 'node:stream/promises';
import { createS3ProxyAbortContext } from '@/service/common/s3/proxy';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { ReadCommonFileRequestQuerySchema } from '@fastgpt/global/openapi/common/file/api';
import { NextAPI } from '@/service/middleware/entry';
import { isActiveFilePreview, resolveFilePreviewHeaders } from '@fastgpt/service/common/s3/preview';

const previewableExtensions = [
  'jpg',
  'jpeg',
  'png',
  'gif',
  'bmp',
  'webp',
  'txt',
  'log',
  'csv',
  'md',
  'json'
];

const setReadFileResponseHeaders = ({
  req,
  res,
  contentTypeHeader,
  rawContentType,
  extension,
  storedFilename,
  downloadFilename,
  contentLength
}: {
  req: NextApiRequest;
  res: NextApiResponse;
  contentTypeHeader: string;
  rawContentType?: string;
  extension: string;
  storedFilename?: string;
  downloadFilename: string;
  contentLength?: number;
}) => {
  const defaultDisposition = previewableExtensions.includes(extension) ? 'inline' : 'attachment';
  const isActive =
    isActiveFilePreview({ contentType: rawContentType, filename: storedFilename }) ||
    isActiveFilePreview({ contentType: rawContentType, filename: downloadFilename });
  const { disposition, securityHeaders } = resolveFilePreviewHeaders({
    req,
    contentType: isActive ? rawContentType : undefined,
    filename: isActive
      ? isActiveFilePreview({ filename: storedFilename })
        ? storedFilename
        : downloadFilename
      : storedFilename,
    defaultDisposition
  });

  res.setHeader('Content-Type', contentTypeHeader);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=31536000');
  res.setHeader(
    'Content-Disposition',
    getContentDisposition({ filename: downloadFilename, type: disposition })
  );
  for (const [name, value] of Object.entries(securityHeaders)) {
    res.setHeader(name, value);
  }
  if (contentLength) {
    res.setHeader('Content-Length', contentLength);
  }
};

async function handler(req: NextApiRequest, res: NextApiResponse<any>) {
  const { token, filename } = parseApiInput({
    req,
    querySchema: ReadCommonFileRequestQuerySchema
  }).query;

  const abortContext = createS3ProxyAbortContext({ req, res });
  let fileStream: Awaited<ReturnType<ReturnType<typeof getS3DatasetSource>['getFileStream']>>;

  try {
    const { fileId } = await authFileToken(token);

    if (!fileId || !isS3ObjectKey(fileId, 'dataset')) {
      throw new Error('Invalid fileId');
    }

    const datasetSource = getS3DatasetSource();
    if (req.method === 'HEAD') {
      const file = await datasetSource.getFileMetadata(fileId);
      if (!file) return Promise.reject(CommonErrEnum.fileNotFound);

      setReadFileResponseHeaders({
        req,
        res,
        contentTypeHeader: file.contentType,
        rawContentType: file.contentType,
        extension: file.extension,
        storedFilename: file.filename,
        downloadFilename: filename,
        contentLength: file.contentLength
      });
      res.status(200).end();
      return;
    }

    const [file, downloadStream] = await Promise.all([
      datasetSource.getFileMetadata(fileId),
      datasetSource.getFileStream(fileId, { abortSignal: abortContext.signal }).then((value) => {
        fileStream = value;
        return value;
      })
    ]);

    if (!file || !downloadStream) {
      return Promise.reject(CommonErrEnum.fileNotFound);
    }

    const { stream, encoding } = await stream2Encoding(downloadStream);

    setReadFileResponseHeaders({
      req,
      res,
      contentTypeHeader: `${file.contentType}; charset=${encoding}`,
      rawContentType: file.contentType,
      extension: file.extension,
      storedFilename: file.filename,
      downloadFilename: filename,
      contentLength: file.contentLength
    });

    // 文件流直接写入原始响应，无法在不缓存完整文件的前提下执行普通 JSON 出参解析。
    await pipeline(stream, res, { signal: abortContext.signal });
  } catch (error) {
    if (abortContext.isClientAborted()) return;

    abortContext.abort(error);
    if (fileStream && !fileStream.destroyed) {
      fileStream.destroy(error instanceof Error ? error : undefined);
    }
    jsonRes(res, {
      code: 500,
      error
    });
  } finally {
    abortContext.cleanup();
  }
}

export default NextAPI(handler, {
  csrf: false
});

export const config = {
  api: {
    responseLimit: '100mb'
  }
};
