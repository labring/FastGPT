import type { NextApiRequest, NextApiResponse } from 'next';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isActiveFilePreview, resolveFilePreviewHeaders } from '@fastgpt/service/common/s3/preview';
import { getContentDisposition } from '@fastgpt/global/common/file/tools';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { S3ErrEnum } from '@fastgpt/global/common/error/code/s3';
import { ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';
import { jsonRes } from '@fastgpt/service/common/response';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import {
  isS3AccessLinkError,
  verifyS3MultipartUploadSessionToken
} from '@fastgpt/service/common/s3/accessLink';
import type { MultipartUploadPart } from '@fastgpt-sdk/storage';
import type {
  S3ProxyDownloadPayload,
  S3ProxyUploadPayload
} from '@fastgpt/service/common/s3/accessLink';
import type { UploadFileHint } from '@fastgpt/global/common/file/s3/type';
import type { UploadPolicy } from '@fastgpt/service/common/s3/uploadPolicy/type';
import {
  openS3DownloadStream,
  parseObjectKeyFilename,
  resolveS3DownloadMeta,
  resolveS3DownloadPreviewHints,
  type S3DownloadPreviewHints
} from '@fastgpt/service/common/s3/download';
import {
  isFileNotFoundError,
  isInvalidStorageObjectKeyError
} from '@fastgpt/service/common/s3/utils/assert';
import {
  canUseStorageDownloadRedirect,
  replaceS3UrlWithCdnEndpoint,
  getStorageMediaRedirectTtlSeconds,
  getStorageRedirectTtlSeconds,
  S3Buckets
} from '@fastgpt/service/common/s3/config/constants';
import {
  getUploadInspectBytes,
  validateUploadFile
} from '@fastgpt/service/common/s3/validation/upload';
import {
  decodeS3Filename,
  encodeS3Filename,
  getS3UploadContentDisposition
} from '@fastgpt/service/common/s3/filename';
import { getLinkErrorPageUrl, isBrowserDocumentNavigation } from '@/service/common/linkError';

const logger = getLogger(LogCategories.INFRA.FILE);
const MULTIPART_UPLOAD_REQUEST_ABORTED = 'Multipart upload request aborted';
const UPLOAD_REQUEST_ABORTED = 'Upload request aborted';

type GuardStreamOptions = {
  maxSize: number;
  uploadPolicy: UploadPolicy;
  fileHint: UploadFileHint;
};

type ValidatedUploadFile = Awaited<ReturnType<typeof validateUploadFile>>;

/**
 * 把 HTTP 客户端断开转换为可透传给存储 SDK 和 stream pipeline 的取消信号。
 * 响应正常完成后的 close 不属于取消；调用方结束时必须执行 cleanup。
 */
export const createS3ProxyAbortContext = ({
  req,
  res
}: {
  req: NextApiRequest;
  res: NextApiResponse;
}) => {
  const controller = new AbortController();
  let clientAborted = false;
  let responseCompleted = !!(res.writableEnded || res.writableFinished);

  const abortClientDownload = () => {
    if (responseCompleted || clientAborted) return;

    clientAborted = true;
    controller.abort(new Error('S3ProxyDownloadClientAborted'));
  };
  const markResponseCompleted = () => {
    responseCompleted = true;
  };
  const handleResponseClose = () => {
    if (!responseCompleted) abortClientDownload();
  };

  req.once('aborted', abortClientDownload);
  res.once('finish', markResponseCompleted);
  res.once('close', handleResponseClose);

  if (req.aborted || res.destroyed) {
    abortClientDownload();
  }

  return {
    signal: controller.signal,
    isClientAborted: () => clientAborted,
    abort: (error?: unknown) => {
      if (!controller.signal.aborted) controller.abort(error);
    },
    cleanup: () => {
      req.off('aborted', abortClientDownload);
      res.off('finish', markResponseCompleted);
      res.off('close', handleResponseClose);
    }
  };
};

export const parseS3ProxyContentLength = (value: string | string[] | undefined) => {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return undefined;

  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return parsed;
};

const createUploadGuardStream = ({ maxSize, uploadPolicy, fileHint }: GuardStreamOptions) => {
  const inspectBytes = getUploadInspectBytes({ hint: fileHint, policy: uploadPolicy });
  let uploadedBytes = 0;
  let bufferedBytes = 0;
  const chunks: Buffer[] = [];
  let validatedFile: ValidatedUploadFile | undefined;
  let validationSettled = false;
  let resolveValidatedUpload!: (value: ValidatedUploadFile) => void;
  let rejectValidatedUpload!: (reason?: unknown) => void;

  const validatedUpload = new Promise<ValidatedUploadFile>((resolve, reject) => {
    resolveValidatedUpload = resolve;
    rejectValidatedUpload = reject;
  });

  const settleValidation = ({
    result,
    error
  }: {
    result?: ValidatedUploadFile;
    error?: unknown;
  }) => {
    if (validationSettled) return;
    validationSettled = true;

    if (error) {
      rejectValidatedUpload(error);
      return;
    }
    if (result) {
      resolveValidatedUpload(result);
    }
  };

  const validateBuffer = async () => {
    if (validatedFile) return validatedFile;
    const buffer = Buffer.concat(chunks, bufferedBytes);

    const result = await validateUploadFile({
      buffer,
      filename: fileHint.filename,
      uploadPolicy,
      fileHint
    });

    validatedFile = result;
    settleValidation({ result });

    return result;
  };

  const stream = new Transform({
    transform(chunk, _, callback) {
      uploadedBytes += chunk.length;
      if (uploadedBytes > maxSize) {
        const error = new Error(S3ErrEnum.entityTooLarge);
        settleValidation({ error });
        callback(error);
        return;
      }

      if (validatedFile) {
        callback(null, chunk);
        return;
      }

      chunks.push(chunk);
      bufferedBytes += chunk.length;

      if (bufferedBytes < inspectBytes) {
        callback();
        return;
      }

      validateBuffer()
        .then(() => {
          const initialBuffer = Buffer.concat(chunks, bufferedBytes);
          chunks.length = 0;
          bufferedBytes = 0;
          callback(null, initialBuffer);
        })
        .catch((error) => {
          settleValidation({ error });
          callback(error);
        });
    },
    flush(callback) {
      validateBuffer()
        .then(() => {
          if (bufferedBytes > 0) {
            callback(null, Buffer.concat(chunks, bufferedBytes));
            return;
          }
          callback();
        })
        .catch((error) => {
          settleValidation({ error });
          callback(error);
        });
    }
  });

  stream.once('error', (error) => {
    settleValidation({ error });
  });
  stream.once('close', () => {
    if (!validationSettled && !validatedFile) {
      settleValidation({ error: new Error('UploadStreamClosed') });
    }
  });

  return {
    stream,
    validatedUpload
  };
};

export const buildS3UploadMetadata = ({
  metadata,
  filename
}: {
  metadata?: Record<string, string>;
  filename?: string;
}) => {
  if (!filename) return metadata;

  const { contentDisposition: _contentDisposition, ...customMetadata } = metadata ?? {};

  return {
    ...customMetadata,
    originFilename: encodeS3Filename(filename)
  };
};

const resolveProxyUploadFileHint = ({
  objectKey,
  metadata,
  fileHint
}: {
  objectKey: string;
  metadata?: Record<string, string>;
  fileHint?: UploadFileHint;
}): UploadFileHint => {
  if (fileHint) return fileHint;

  return {
    filename: decodeS3Filename(metadata?.originFilename) || parseObjectKeyFilename(objectKey)
  };
};

/**
 * 代理输出 S3 对象下载流。
 *
 * 该函数只处理文件流、响应头和对象不存在等存储层错误；业务权限和短链校验必须在调用前完成。
 */
export type ParsedHttpByteRangeResult =
  | { status: 'ignore' }
  | { status: 'unsatisfiable' }
  | { status: 'range'; start: number; end: number };

/**
 * 解析 RFC 9110 单区间 `Range: bytes=...` 请求头。
 * - 非 `bytes=` 单位、语法不合法或多区间请求返回 `ignore`（按规范降级为 200 全量响应）；
 * - 越界、反转区间或空文件请求返回 `unsatisfiable`（由调用方返回 416）；
 * - 合法单区间自动将越界上界钳位到 `totalLength - 1`。
 */
export const parseHttpByteRange = (
  rangeHeader: string | undefined,
  totalLength: number | undefined
): ParsedHttpByteRangeResult => {
  if (!rangeHeader) return { status: 'ignore' };
  if (typeof totalLength !== 'number' || !Number.isSafeInteger(totalLength) || totalLength < 0) {
    return { status: 'ignore' };
  }

  const trimmed = rangeHeader.trim();
  if (!/^bytes=/i.test(trimmed)) return { status: 'ignore' };

  const spec = trimmed.slice('bytes='.length).trim();
  // 暂不生成 multipart/byteranges，多区间降级为 200 完整响应。
  if (!spec || spec.includes(',')) return { status: 'ignore' };

  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return { status: 'ignore' };

  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return { status: 'ignore' };
  if (totalLength === 0) return { status: 'unsatisfiable' };

  if (!rawStart) {
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { status: 'unsatisfiable' };
    }
    const start = Math.max(0, totalLength - suffixLength);
    return { status: 'range', start, end: totalLength - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalLength) {
    return { status: 'unsatisfiable' };
  }

  if (!rawEnd) {
    return { status: 'range', start, end: totalLength - 1 };
  }

  const end = Number(rawEnd);
  if (!Number.isSafeInteger(end) || end < start) {
    return { status: 'unsatisfiable' };
  }

  return {
    status: 'range',
    start,
    end: Math.min(end, totalLength - 1)
  };
};

export const handleS3ProxyDownload = async ({
  req,
  res,
  payload,
  cacheControl
}: {
  req: NextApiRequest;
  res: NextApiResponse;
  payload: S3ProxyDownloadPayload;
  cacheControl?: string;
}) => {
  const { objectKey, bucketName } = payload;
  const bucket = global.s3BucketMap[bucketName];

  if (!bucket) {
    throw new Error('S3 bucket not found');
  }

  // 仅公开桶（如头像）允许长时公有缓存；私有桶（知识库、会话附件等）默认禁止共享反代/CDN 缓存，
  // 避免短链过期、外链撤权或集合删除后仍命中下游缓存泄露私有媒体。
  const resolvedCacheControl =
    cacheControl ??
    (bucketName === S3Buckets.public ? 'public, max-age=31536000' : 'private, no-store');

  const abortContext = createS3ProxyAbortContext({ req, res });
  let stream: Awaited<ReturnType<typeof bucket.getFileStream>>;

  const setResponseHeaders = (
    {
      filename,
      contentType,
      contentLength,
      previewHints
    }: {
      filename: string;
      contentType: string;
      contentLength?: number;
      previewHints?: S3DownloadPreviewHints;
    },
    byteRange?: { start: number; end: number; totalLength: number }
  ) => {
    const { disposition, securityHeaders } = resolveFilePreviewHeaders({
      req,
      contentTypes: [contentType, ...(previewHints?.contentTypes ?? [])],
      filenames: [filename, ...(previewHints?.filenames ?? [])]
    });
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Accept-Ranges', 'bytes');
    if (byteRange) {
      res.setHeader(
        'Content-Range',
        `bytes ${byteRange.start}-${byteRange.end}/${byteRange.totalLength}`
      );
      res.setHeader('Content-Length', byteRange.end - byteRange.start + 1);
    } else if (contentLength !== undefined) {
      res.setHeader('Content-Length', contentLength);
    }
    res.setHeader('Content-Disposition', getContentDisposition({ filename, type: disposition }));
    res.setHeader('Cache-Control', resolvedCacheControl);
    for (const [name, value] of Object.entries(securityHeaders)) {
      res.setHeader(name, value);
    }
  };

  const openStream = (range?: { start: number; end: number }) =>
    bucket
      .getFileStream(objectKey, {
        abortSignal: abortContext.signal,
        ...(range ? { range } : {})
      })
      .then((value) => {
        stream = value;
        value?.once('error', (error) => {
          if (!abortContext.isClientAborted() && !req.aborted && !res.destroyed) {
            logger.error('Error reading proxy download stream', { objectKey, bucketName, error });
          }
        });
        return value;
      })
      .catch((error) => {
        if (isFileNotFoundError(error)) {
          throw CommonErrEnum.fileNotFound;
        }
        throw error;
      });

  try {
    if (req.method === 'HEAD') {
      const metadata = await bucket.getFileMetadata(objectKey);
      setResponseHeaders({
        ...resolveS3DownloadMeta({ payload, metadata }),
        previewHints: resolveS3DownloadPreviewHints({ payload, metadata })
      });
      res.status(200).end();
      return;
    }

    const rawRangeHeader = Array.isArray(req.headers?.range)
      ? req.headers.range[0]
      : req.headers?.range;

    if (rawRangeHeader) {
      const metadata = await bucket.getFileMetadata(objectKey);
      const parsedRange = parseHttpByteRange(rawRangeHeader, metadata?.contentLength);

      if (parsedRange.status === 'unsatisfiable') {
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Range', `bytes */${metadata?.contentLength ?? 0}`);
        res.status(416).end();
        return;
      }

      if (parsedRange.status === 'range' && metadata?.contentLength !== undefined) {
        const downloadStream = await openStream({
          start: parsedRange.start,
          end: parsedRange.end
        });
        if (!downloadStream) {
          throw CommonErrEnum.fileNotFound;
        }

        setResponseHeaders(
          {
            ...resolveS3DownloadMeta({ payload, metadata }),
            previewHints: resolveS3DownloadPreviewHints({ payload, metadata })
          },
          {
            start: parsedRange.start,
            end: parsedRange.end,
            totalLength: metadata.contentLength
          }
        );
        res.status(206);
        await pipeline(downloadStream, res, { signal: abortContext.signal });
        return;
      }
    }

    const opened = await openS3DownloadStream({
      payload,
      abortSignal: abortContext.signal,
      onStreamError: (error) => {
        if (!abortContext.isClientAborted() && !req.aborted && !res.destroyed) {
          logger.error('Error reading proxy download stream', { objectKey, bucketName, error });
        }
      }
    });
    stream = opened.stream;

    setResponseHeaders(opened);
    await pipeline(opened.stream, res, { signal: abortContext.signal });
  } catch (error) {
    if (abortContext.isClientAborted() || req.aborted || res.destroyed) {
      abortContext.abort(error);
      if (stream && !stream.destroyed) stream.destroy();
      return;
    }

    abortContext.abort(error);
    if (stream && !stream.destroyed) {
      stream.destroy(error instanceof Error ? error : undefined);
    }
    throw error;
  } finally {
    abortContext.cleanup();
  }
};

const isStreamableMediaContentType = (contentType?: string) => {
  const normalized = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
  return normalized.startsWith('audio/') || normalized.startsWith('video/');
};

const resolveS3RedirectExpiresSeconds = ({
  expiresAt,
  contentType
}: {
  expiresAt: Date;
  contentType?: string;
}) => {
  const remainingSeconds = Math.floor((expiresAt.getTime() - Date.now()) / 1000);

  if (remainingSeconds <= 0) {
    throw CommonErrEnum.unAuthFile;
  }

  const maxTtlSeconds = isStreamableMediaContentType(contentType)
    ? getStorageMediaRedirectTtlSeconds()
    : getStorageRedirectTtlSeconds();

  return Math.min(maxTtlSeconds, remainingSeconds);
};

/**
 * 校验后的短链 302 到短 TTL S3/CDN 预签名下载地址。
 *
 * 该函数不把 S3 presigned URL 写回业务数据，只作为当前 HTTP 响应的临时 Location。
 */
export const handleS3RedirectDownload = async ({
  req,
  res,
  payload,
  expiresAt
}: {
  req: NextApiRequest;
  res: NextApiResponse;
  payload: S3ProxyDownloadPayload;
  expiresAt: Date;
}) => {
  const { objectKey, bucketName } = payload;
  const bucket = global.s3BucketMap[bucketName];

  if (!bucket) {
    throw new Error('S3 bucket not found');
  }

  // CSP 只约束最终文档响应，不能靠 302 响应头保护 S3/CDN 输出的 HTML。
  // 主动内容始终走代理；普通文件继续沿用实例配置的直连下载策略。
  const metadata = await bucket.getFileMetadata(objectKey);
  if (
    !metadata?.contentType ||
    isActiveFilePreview(resolveS3DownloadPreviewHints({ payload, metadata }))
  ) {
    resolveS3RedirectExpiresSeconds({ expiresAt });
    return handleS3ProxyDownload({ req, res, payload });
  }

  if (!canUseStorageDownloadRedirect()) {
    throw new Error('S3 short redirect requires storage.externalEndpoint in admin settings');
  }

  const resolvedObjectKey = await bucket.resolveExistingObjectKey(objectKey);
  if (!resolvedObjectKey) {
    throw CommonErrEnum.fileNotFound;
  }

  const result = await bucket.externalClient.generatePresignedGetUrl({
    key: resolvedObjectKey,
    expiredSeconds: resolveS3RedirectExpiresSeconds({
      expiresAt,
      contentType: payload.responseContentType ?? metadata.contentType
    }),
    ...(payload.responseContentType ? { responseContentType: payload.responseContentType } : {})
  });

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Location', replaceS3UrlWithCdnEndpoint(result.url));
  res.status(302).end();
};

/**
 * 代理处理上传请求。
 *
 * 上传内容会先经过大小和文件类型 guard，再写入 S3。该函数不负责签发或校验上传 session。
 */
export const handleS3ProxyUpload = async ({
  req,
  res,
  payload
}: {
  req: NextApiRequest;
  res: NextApiResponse;
  payload: S3ProxyUploadPayload;
}) => {
  const { objectKey, bucketName, maxSize, uploadPolicy, fileHint, metadata } = payload;
  const bucket = global.s3BucketMap[bucketName];

  if (!bucket) {
    throw new Error('S3 bucket not found');
  }

  const contentLength = parseS3ProxyContentLength(req.headers['content-length']);
  if (contentLength && contentLength > maxSize) {
    throw new Error(S3ErrEnum.entityTooLarge);
  }
  const isRequestDisconnectedBeforeEnd =
    Boolean(req.destroyed) && !req.complete && !req.readableEnded;
  if (req.aborted || res.destroyed || isRequestDisconnectedBeforeEnd) {
    throw new Error(UPLOAD_REQUEST_ABORTED);
  }

  const resolvedFileHint = resolveProxyUploadFileHint({ objectKey, metadata, fileHint });
  const { stream: guardStream, validatedUpload } = createUploadGuardStream({
    maxSize,
    uploadPolicy,
    fileHint: resolvedFileHint
  });

  const abortContext = createS3ProxyAbortContext({ req, res });
  const destroyGuardStream = () => {
    if (!guardStream.destroyed) guardStream.destroy();
  };

  /**
   * `req.pipe` 不会把 source 的 close 传递给 destination。客户端中断后若不主动销毁 guard
   * stream，`validatedUpload` 会永久 pending，请求上下文和已缓冲数据无法释放。
   * 与 multipart 路径一致，只关闭 stream，不注入 error，避免 SDK 产生额外 rejected Promise。
   */
  const handleRequestDisconnect = () => {
    // 正常请求体读取结束也会触发 req 的 close；后续等待存储响应阶段由 res.close 接管。
    if (req.complete || req.readableEnded) return;

    abortContext.abort(new Error(UPLOAD_REQUEST_ABORTED));
  };

  abortContext.signal.addEventListener('abort', destroyGuardStream, { once: true });
  req.once('error', handleRequestDisconnect);
  req.once('close', handleRequestDisconnect);

  try {
    req.pipe(guardStream);
    const validatedFile = await validatedUpload;

    await bucket.client.uploadObject({
      key: objectKey,
      body: guardStream,
      contentType: validatedFile.contentType,
      contentLength,
      contentDisposition: getS3UploadContentDisposition({
        filename: validatedFile.filename,
        type: 'attachment'
      }),
      metadata: buildS3UploadMetadata({
        metadata,
        filename: validatedFile.filename
      }),
      abortSignal: abortContext.signal
    });

    return { success: true };
  } catch (error) {
    destroyGuardStream();
    // 客户端已断开时上传注定无法完成，统一转为可识别的取消错误，避免误记服务端异常。
    if (abortContext.signal.aborted) {
      throw new Error(UPLOAD_REQUEST_ABORTED);
    }
    throw error;
  } finally {
    req.off('error', handleRequestDisconnect);
    req.off('close', handleRequestDisconnect);
    abortContext.signal.removeEventListener('abort', destroyGuardStream);
    abortContext.cleanup();
  }
};

const resolveExpectedMultipartPartLength = ({
  payload,
  partNumber
}: {
  payload: S3ProxyUploadPayload;
  partNumber: number;
}) => {
  const multipart = payload.multipart;
  if (!multipart) {
    throw new Error('Not a multipart upload session');
  }

  const partCount = Math.ceil(multipart.totalSize / multipart.partSize);
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > partCount) {
    throw new Error('Multipart part number is out of range');
  }

  return partNumber === partCount
    ? multipart.totalSize - multipart.partSize * (partCount - 1)
    : multipart.partSize;
};

/**
 * 限制单个 Multipart 分片的实际字节数，防止客户端伪造 Content-Length 或发送超长 body。
 * 只有最后一个分片允许小于 partSize，具体期望长度由 session 推导。
 */
const createMultipartPartLengthGuard = (expectedLength: number) => {
  let receivedLength = 0;

  return new Transform({
    transform(chunk, _encoding, callback) {
      receivedLength += chunk.length;
      if (receivedLength > expectedLength) {
        callback(new Error('Multipart part length does not match session'));
        return;
      }
      callback(null, chunk);
    },
    flush(callback) {
      if (receivedLength !== expectedLength) {
        callback(new Error('Multipart part length does not match session'));
        return;
      }
      callback();
    }
  });
};

/**
 * 代理 Multipart 分片上传。请求 body 始终以 stream 传给 storage，part 1 额外复用现有文件
 * 内容校验；客户端断开时主动销毁中间 stream，使底层 SDK 尽快停止读取该分片。
 */
export const handleS3ProxyUploadPart = async ({
  req,
  res,
  token,
  payload,
  partNumber
}: {
  req: NextApiRequest;
  res: NextApiResponse;
  payload: S3ProxyUploadPayload;
  token: string;
  partNumber: number;
}): Promise<{ etag: string }> => {
  const { objectKey, bucketName, maxSize, uploadPolicy, fileHint, metadata } = payload;
  const bucket = global.s3BucketMap[bucketName];

  if (!bucket) {
    throw new Error('S3 bucket not found');
  }

  const contentLength = parseS3ProxyContentLength(req.headers['content-length']);
  if (contentLength === undefined) {
    throw new Error('Multipart part content-length is required');
  }

  const expectedLength = resolveExpectedMultipartPartLength({ payload, partNumber });
  if (contentLength !== expectedLength) {
    throw new Error('Multipart part length does not match session');
  }

  const lengthGuard = createMultipartPartLengthGuard(expectedLength);
  const resolvedFileHint = resolveProxyUploadFileHint({ objectKey, metadata, fileHint });
  const contentGuard =
    partNumber === 1
      ? createUploadGuardStream({
          maxSize,
          uploadPolicy,
          fileHint: resolvedFileHint
        })
      : undefined;
  const uploadStream = contentGuard?.stream ?? lengthGuard;
  const validatedUpload = contentGuard?.validatedUpload;

  const abortContext = createS3ProxyAbortContext({ req, res });
  /**
   * 上游 SDK 已经通过 abortSignal 收到取消原因，这里只负责关闭中间流水线。
   * 如果再把 Error 注入正在被 provider 消费的 body，会让 SDK 额外产生一个无人处理的
   * rejected Promise，最终被全局 unhandledRejection 误记为服务端错误。
   */
  const destroyUploadStreams = () => {
    if (!lengthGuard.destroyed) lengthGuard.destroy();
    if (!uploadStream.destroyed) uploadStream.destroy();
  };

  const abortUpload = () => {
    // 正常请求结束也可能触发 close；只有未完整读取的请求需要销毁上传流。
    if (req.complete || req.readableEnded) return;

    const error = new Error(MULTIPART_UPLOAD_REQUEST_ABORTED);
    abortContext.abort(error);
    destroyUploadStreams();
  };

  abortContext.signal.addEventListener('abort', abortUpload, { once: true });

  if (req.aborted) {
    abortUpload();
    abortContext.signal.removeEventListener('abort', abortUpload);
    abortContext.cleanup();
    throw new Error(MULTIPART_UPLOAD_REQUEST_ABORTED);
  }

  req.once('aborted', abortUpload);
  req.once('error', abortUpload);
  req.once('close', abortUpload);

  try {
    const uploadPromise = bucket.uploadMultipartPart({
      token,
      partNumber,
      body: uploadStream,
      contentLength,
      abortSignal: abortContext.signal
    });

    const requestPipeline = contentGuard
      ? pipeline(req, lengthGuard, contentGuard.stream)
      : pipeline(req, lengthGuard);

    const result = validatedUpload
      ? await Promise.all([validatedUpload, uploadPromise, requestPipeline]).then(
          ([, uploadResult]) => uploadResult
        )
      : await Promise.all([uploadPromise, requestPipeline]).then(([uploadResult]) => uploadResult);

    return { etag: result.etag };
  } catch (error) {
    destroyUploadStreams();
    throw error;
  } finally {
    req.off('aborted', abortUpload);
    req.off('error', abortUpload);
    req.off('close', abortUpload);
    abortContext.signal.removeEventListener('abort', abortUpload);
    abortContext.cleanup();
  }
};

/** 通过 opaque token 定位 bucket，并完成 Multipart 对象合并。 */
export const handleS3CompleteMultipartUpload = async ({
  token,
  parts
}: {
  token: string;
  parts: MultipartUploadPart[];
}) => {
  const payload = await verifyS3MultipartUploadSessionToken(token);
  const bucket = global.s3BucketMap[payload.bucketName];

  if (!bucket) {
    throw new Error('S3 bucket not found');
  }

  return bucket.completeMultipartUpload({ token, parts });
};

/** 通过 opaque token 定位 bucket，并取消未完成的 Multipart 对象。 */
export const handleS3AbortMultipartUpload = async (token: string) => {
  const payload = await verifyS3MultipartUploadSessionToken(token);
  const bucket = global.s3BucketMap[payload.bucketName];

  if (!bucket) {
    throw new Error('S3 bucket not found');
  }

  await bucket.abortMultipartUpload({ token });
};

const getProxyErrorKey = (error: unknown) => {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  return undefined;
};

/**
 * 把文件代理层可预期的错误映射成稳定的 HTTP 状态和公开错误。
 *
 * accessLink 内部错误统一伪装成未授权文件；旧 JWT、上传类型校验和对象缺失则保留既有
 * 业务错误，避免短链路由改造后把客户端错误误报成 500。
 */
export function resolveS3ProxyErrorResponse(error: unknown): {
  httpStatus: number;
  publicError: unknown;
} {
  if (isS3AccessLinkError(error)) {
    return {
      httpStatus: 403,
      publicError: CommonErrEnum.unAuthFile
    };
  }

  if (isInvalidStorageObjectKeyError(error)) {
    return {
      httpStatus: 400,
      publicError: CommonErrEnum.invalidParams
    };
  }

  const errorKey = getProxyErrorKey(error);

  if (errorKey === CommonErrEnum.unAuthFile) {
    return {
      httpStatus: 403,
      publicError: CommonErrEnum.unAuthFile
    };
  }

  if (errorKey === CommonErrEnum.fileNotFound) {
    return {
      httpStatus: 404,
      publicError: CommonErrEnum.fileNotFound
    };
  }

  if (errorKey === 'S3 bucket not found') {
    return {
      httpStatus: 500,
      publicError: error
    };
  }

  if (errorKey === 'Multipart upload session is completing') {
    return {
      httpStatus: 409,
      publicError: error
    };
  }

  if (
    errorKey === 'Not a multipart upload session' ||
    errorKey === 'Multipart part content-length is required' ||
    errorKey === 'Multipart part length does not match session' ||
    errorKey === 'Multipart part number is out of range' ||
    errorKey === MULTIPART_UPLOAD_REQUEST_ABORTED ||
    errorKey === UPLOAD_REQUEST_ABORTED ||
    errorKey === 'Multipart upload requires partNumber' ||
    errorKey === 'Multipart parts count does not match total size' ||
    errorKey?.startsWith('Multipart parts must be') ||
    errorKey?.startsWith('Multipart upload session is')
  ) {
    return {
      httpStatus: 400,
      publicError: error
    };
  }

  const errorResponse = errorKey ? ERROR_RESPONSE[errorKey] : undefined;
  if (
    typeof errorResponse?.code === 'number' &&
    errorResponse.code >= 510000 &&
    errorResponse.code < 511000
  ) {
    return {
      httpStatus: errorResponse.httpStatus,
      publicError: error
    };
  }

  return {
    httpStatus: 500,
    publicError: error
  };
}

/**
 * 文件代理 API 的统一错误出口。
 *
 * 对已经开始流式输出的响应，只结束连接；浏览器直接打开过期/失效文件链接时 302 跳转至
 * 统一错误页，其余 API/子资源请求交给 `jsonRes` 保持既有 JSON 响应结构。
 */
export function handleS3ProxyRouteError({
  req,
  res,
  error
}: {
  req?: NextApiRequest;
  res: NextApiResponse;
  error: unknown;
}) {
  // 客户端主动取消后连接已经断开，不应再写响应，更不能把预期取消记成服务端异常。
  const errorKey = getProxyErrorKey(error);
  if (errorKey === MULTIPART_UPLOAD_REQUEST_ABORTED || errorKey === UPLOAD_REQUEST_ABORTED) {
    // 防止 res 尚未在同 tick 标记 destroyed 时被 NextAPI 误当正常返回写入 HTTP 200。
    if (!res.destroyed && !res.writableEnded && typeof res.destroy === 'function') {
      res.destroy();
    }
    return;
  }

  if (res.destroyed || res.closed) {
    return;
  }

  if (res.headersSent) {
    res.end();
    return;
  }

  const { httpStatus, publicError } = resolveS3ProxyErrorResponse(error);

  if (req && (httpStatus === 403 || httpStatus === 404) && isBrowserDocumentNavigation(req)) {
    const redirectUrl = getLinkErrorPageUrl();
    if (redirectUrl) {
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Location', redirectUrl);
      res.status(302).end();
      return;
    }
  }

  return jsonRes(res, {
    code: httpStatus,
    error: publicError
  });
}
