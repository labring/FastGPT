import path from 'node:path';
import type { Readable } from 'node:stream';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { verifyS3DownloadAccess, type S3ProxyDownloadPayload } from './accessLink';
import { resolveS3DownloadAliasFromUrl } from './accessLink/url';
import { DEFAULT_CONTENT_TYPE, ensureTextContentTypeCharset } from './utils/mime';
import { isFileNotFoundError } from './utils/assert';
import { decodeMultipartFilename, decodeS3Filename } from './filename';
import { LocalMediaTooLargeError, type LocalMediaStreamResult } from '../file/mediaResolver';

const parseObjectKeyFilename = (objectKey: string) =>
  decodeS3Filename(path.basename(objectKey)) || 'file';

/**
 * 统一解析 S3 下载对象的对外文件名与规范化 Content-Type。
 *
 * HTTP 下载代理（`/api/system/file/d/[signedAlias]`）与服务端强制 Base64 直读共用此实现，
 * 保证两条消费路径的 MIME 与文件名推断完全一致，不发生双轨漂移。
 */
export const resolveS3DownloadMeta = ({
  payload,
  metadata
}: {
  payload: S3ProxyDownloadPayload;
  metadata?: { filename?: string; contentType?: string; contentLength?: number };
}) => {
  const filename =
    decodeMultipartFilename(payload.filename) ||
    metadata?.filename ||
    parseObjectKeyFilename(payload.objectKey);
  const contentType = ensureTextContentTypeCharset({
    contentType: payload.responseContentType ?? metadata?.contentType ?? DEFAULT_CONTENT_TYPE,
    filename
  });

  return {
    filename,
    contentType,
    contentLength: metadata?.contentLength
  };
};

/**
 * 共享的 S3 对象下载原语：经桶封装读取元数据与对象流（保留历史对象键回退与路径校验）。
 *
 * - 未指定 `maxSize`（HTTP 代理流式输出）时并发取元数据与流，保持 1-RTT 延迟；
 * - 指定 `maxSize`（强制 Base64 有界内存读取）时先检元数据大小，超限直接拒绝而不再发起 S3 GET。
 */
export const openS3DownloadStream = async ({
  payload,
  abortSignal,
  maxSize,
  onStreamError
}: {
  payload: S3ProxyDownloadPayload;
  abortSignal?: AbortSignal;
  maxSize?: number;
  onStreamError?: (error: unknown) => void;
}): Promise<LocalMediaStreamResult & { filename: string; contentType: string }> => {
  const { objectKey, bucketName } = payload;
  const bucket = global.s3BucketMap?.[bucketName];

  if (!bucket) {
    throw new Error('S3 bucket not found');
  }

  let resolvedStream: Readable | undefined;

  const openStream = () =>
    bucket
      .getFileStream(objectKey, { abortSignal })
      .then((value) => {
        resolvedStream = value;
        if (value && onStreamError) {
          value.once('error', onStreamError);
        }
        return value;
      })
      .catch((error) => {
        if (isFileNotFoundError(error)) {
          throw CommonErrEnum.fileNotFound;
        }
        throw error;
      });

  try {
    let downloadStream: Readable | undefined;
    let metadata: Awaited<ReturnType<typeof bucket.getFileMetadata>>;

    if (typeof maxSize === 'number') {
      metadata = await bucket.getFileMetadata(objectKey);
      if (abortSignal?.aborted) {
        throw abortSignal.reason ?? new Error('S3 download aborted');
      }
      const declaredLength = metadata?.contentLength;
      if (typeof declaredLength === 'number' && declaredLength > maxSize) {
        throw new LocalMediaTooLargeError(declaredLength, maxSize);
      }
      downloadStream = await openStream();
    } else {
      [downloadStream, metadata] = await Promise.all([
        openStream(),
        bucket.getFileMetadata(objectKey)
      ]);
    }

    if (abortSignal?.aborted) {
      downloadStream?.destroy();
      throw abortSignal.reason ?? new Error('S3 download aborted');
    }

    if (!downloadStream) {
      throw CommonErrEnum.fileNotFound;
    }

    const { filename, contentType, contentLength } = resolveS3DownloadMeta({ payload, metadata });
    return {
      stream: downloadStream,
      filename,
      contentType,
      contentLength
    };
  } catch (error) {
    if (resolvedStream && !resolvedStream.destroyed) {
      resolvedStream.destroy();
    }
    throw error;
  }
};

/**
 * 面向本地媒体流插槽的 S3 短链解析器：
 * - 先纯内存判定是否命中本实例下载短链，未命中返回 undefined（0 I/O 开销），交由网络通道；
 * - 命中后先验签短链，再复用 `openS3DownloadStream` 读取私有对象流与规范化元信息。
 */
export const openS3DownloadAliasByUrl = async ({
  url,
  maxSize,
  abortSignal
}: {
  url: string;
  maxSize?: number;
  abortSignal?: AbortSignal;
}): Promise<LocalMediaStreamResult | undefined> => {
  const signedAlias = resolveS3DownloadAliasFromUrl(url);
  if (!signedAlias) return undefined;

  const payload = await verifyS3DownloadAccess(signedAlias);
  if (abortSignal?.aborted) {
    throw abortSignal.reason ?? new Error('S3 download aborted');
  }

  return openS3DownloadStream({
    payload,
    maxSize,
    abortSignal
  });
};
