import path from 'node:path';
import type { Readable } from 'node:stream';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { verifyS3DownloadAccess, type S3ProxyDownloadPayload } from './accessLink';
import { resolveS3DownloadAliasFromUrl } from './accessLink/url';
import { DEFAULT_CONTENT_TYPE, ensureTextContentTypeCharset } from './utils/mime';
import { isFileNotFoundError } from './utils/assert';
import { decodeMultipartFilename, decodeS3Filename } from './filename';

export type S3DownloadStream = {
  stream: Readable;
  filename: string;
  contentType: string;
  contentLength?: number;
};

/** 从对象键末段解析展示文件名，缺省回退 `file`。 */
export const parseObjectKeyFilename = (objectKey: string) =>
  decodeS3Filename(path.basename(objectKey)) || 'file';

/**
 * 解析 S3 下载对象的对外文件名与规范化 Content-Type。
 * HTTP 下载代理与服务端直读共用，保证两条路径的 MIME/文件名推断一致。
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

  return { filename, contentType, contentLength: metadata?.contentLength };
};

/**
 * 读取已验签对象的流与元信息（经桶封装，保留历史对象键回退）。
 * 流与元数据并发获取；`onStreamError` 在流就绪时立即挂载，避免等待元数据期间的 error 事件无人监听。
 * 大小上限由消费方按 `contentLength` 与累计字节裁决，本原语不感知业务预算。
 */
export const openS3DownloadStream = async ({
  payload,
  abortSignal,
  onStreamError
}: {
  payload: S3ProxyDownloadPayload;
  abortSignal?: AbortSignal;
  onStreamError?: (error: unknown) => void;
}): Promise<S3DownloadStream> => {
  const { objectKey, bucketName } = payload;
  const bucket = global.s3BucketMap?.[bucketName];
  if (!bucket) {
    throw new Error('S3 bucket not found');
  }

  let stream: Readable | undefined;
  try {
    const [downloadStream, metadata] = await Promise.all([
      bucket
        .getFileStream(objectKey, { abortSignal })
        .then((value) => {
          stream = value;
          if (onStreamError) value?.once('error', onStreamError);
          return value;
        })
        .catch((error) => {
          throw isFileNotFoundError(error) ? CommonErrEnum.fileNotFound : error;
        }),
      bucket.getFileMetadata(objectKey)
    ]);
    if (!downloadStream) {
      throw CommonErrEnum.fileNotFound;
    }

    return { stream: downloadStream, ...resolveS3DownloadMeta({ payload, metadata }) };
  } catch (error) {
    if (stream && !stream.destroyed) stream.destroy();
    throw error;
  }
};

/**
 * 按 URL 直读本实例签发的下载短链。
 *
 * - 未命中本实例短链（外链、同域非短链路径）时纯内存返回 undefined，调用方继续走网络通道；
 * - 命中后验签并读取对象流。验签与 HEAD 不支持中止信号，这里以 `abortSignal` 提前结束等待，
 *   截止后迟到的流无错误销毁释放。
 */
export const openS3DownloadAliasByUrl = async ({
  url,
  abortSignal
}: {
  url: string;
  abortSignal?: AbortSignal;
}): Promise<S3DownloadStream | undefined> => {
  const signedAlias = resolveS3DownloadAliasFromUrl(url);
  if (!signedAlias) return undefined;

  const opening = verifyS3DownloadAccess(signedAlias).then((payload) =>
    openS3DownloadStream({ payload, abortSignal })
  );
  if (!abortSignal) return opening;

  return new Promise<S3DownloadStream>((resolve, reject) => {
    const onAbort = () => reject(abortSignal.reason);
    if (abortSignal.aborted) onAbort();
    else abortSignal.addEventListener('abort', onAbort, { once: true });

    opening.then(
      (result) => {
        abortSignal.removeEventListener('abort', onAbort);
        if (abortSignal.aborted) {
          result.stream.destroy();
          return;
        }
        resolve(result);
      },
      (error) => {
        abortSignal.removeEventListener('abort', onAbort);
        reject(abortSignal.aborted ? abortSignal.reason : error);
      }
    );
  });
};
