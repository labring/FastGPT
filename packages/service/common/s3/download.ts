import path from 'node:path';
import type { Readable } from 'node:stream';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { getAbortError, throwIfAborted } from '@fastgpt/global/common/system/utils';
import { verifyS3DownloadAccess, type S3ProxyDownloadPayload } from './accessLink';
import { resolveS3DownloadAliasFromUrl } from './accessLink/url';
import { DEFAULT_CONTENT_TYPE, ensureTextContentTypeCharset } from './utils/mime';
import { isFileNotFoundError } from './utils/assert';
import { decodeMultipartFilename, decodeS3Filename } from './filename';

export type S3DownloadPreviewHints = {
  contentTypes: Array<string | undefined>;
  filenames: Array<string | undefined>;
};

export type S3DownloadStream = {
  stream: Readable;
  filename: string;
  contentType: string;
  contentLength?: number;
  previewHints?: S3DownloadPreviewHints;
};

/** 从对象键末段解析展示文件名，缺省回退 `file`。 */
export const parseObjectKeyFilename = (objectKey: string) =>
  decodeS3Filename(path.basename(objectKey)) || 'file';

/**
 * 汇总原始对象键、存储元信息与响应覆写的主动内容识别线索，
 * 确保展示文件名不能掩盖底层存储名或原始 MIME 的主动特征。
 */
export const resolveS3DownloadPreviewHints = ({
  payload,
  metadata
}: {
  payload: S3ProxyDownloadPayload;
  metadata?: { filename?: string; contentType?: string };
}): S3DownloadPreviewHints => ({
  contentTypes: [payload.responseContentType, metadata?.contentType],
  filenames: [
    decodeMultipartFilename(payload.filename),
    metadata?.filename,
    parseObjectKeyFilename(payload.objectKey)
  ]
});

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
 *
 * 流与元数据并发获取；交付前由本原语接管流错误（避免等待 HEAD 期间逃逸为 uncaughtException
 * 并立即向上传播），且在另一分支先失败或调用方已中止时无错误销毁迟到流，防止连接泄露。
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
  throwIfAborted(abortSignal);

  const { objectKey, bucketName } = payload;
  const bucket = global.s3BucketMap?.[bucketName];
  if (!bucket) {
    throw new Error('S3 bucket not found');
  }

  let settled = false;
  let stream: Readable | undefined;
  let preHandoffError: unknown;
  let hasPreHandoffError = false;
  let rejectOnPreHandoffError: ((error: unknown) => void) | undefined;
  const preHandoffErrorPromise = new Promise<never>((_, reject) => {
    rejectOnPreHandoffError = reject;
  });

  const handlePreHandoffError = (error: unknown) => {
    hasPreHandoffError = true;
    preHandoffError = error;
    onStreamError?.(error);
    rejectOnPreHandoffError?.(error);
  };

  const streamPromise = bucket
    .getFileStream(objectKey, { abortSignal })
    .then((value) => {
      if (settled || abortSignal?.aborted) {
        value?.destroy();
        return undefined;
      }
      stream = value;
      value?.once('error', handlePreHandoffError);
      return value;
    })
    .catch((error) => {
      throw isFileNotFoundError(error) ? CommonErrEnum.fileNotFound : error;
    });

  const metadataPromise = bucket.getFileMetadata(objectKey).catch((error) => {
    throw isFileNotFoundError(error) ? CommonErrEnum.fileNotFound : error;
  });

  try {
    const [downloadStream, metadata] = await Promise.race([
      Promise.all([streamPromise, metadataPromise]),
      preHandoffErrorPromise
    ]);
    throwIfAborted(abortSignal);
    if (hasPreHandoffError) {
      throw preHandoffError;
    }
    if (!downloadStream) {
      throw CommonErrEnum.fileNotFound;
    }

    settled = true;
    downloadStream.off('error', handlePreHandoffError);
    if (onStreamError) {
      downloadStream.once('error', onStreamError);
    }

    return {
      stream: downloadStream,
      ...resolveS3DownloadMeta({ payload, metadata }),
      previewHints: resolveS3DownloadPreviewHints({ payload, metadata })
    };
  } catch (error) {
    settled = true;
    if (stream) {
      stream.off('error', handlePreHandoffError);
      if (!stream.destroyed) {
        stream.destroy();
      }
    }
    throw error;
  }
};

/**
 * 按 URL 直读本实例签发的下载短链。
 *
 * - 未命中本实例短链（外链、同域非短链路径）时纯内存返回 undefined，调用方继续走网络通道；
 * - 命中后验签并读取对象流。验签与 HEAD 不支持中止信号，这里以 `abortSignal` 提前结束等待，
 *   并在开始验签与验签完成后复核信号（到期后不再派发桶请求），迟到流无错误销毁释放。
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

  throwIfAborted(abortSignal);

  const opening = verifyS3DownloadAccess(signedAlias).then((payload) => {
    throwIfAborted(abortSignal);
    return openS3DownloadStream({ payload, abortSignal });
  });
  if (!abortSignal) return opening;

  return new Promise<S3DownloadStream>((resolve, reject) => {
    const onAbort = () => reject(getAbortError(abortSignal));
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
        reject(abortSignal.aborted ? getAbortError(abortSignal) : error);
      }
    );
  });
};
