import { readStreamToBuffer } from '../../utils';
import { resolveS3DownloadAliasFromUrl } from '../url';
import { verifyS3DownloadAccess } from './service';

/** 判定 URL 是否为本实例签发的下载短链（相对路由或已配置公开端点的绝对地址）。 */
export const isSelfIssuedDownloadUrl = (url: string): boolean =>
  Boolean(resolveS3DownloadAliasFromUrl(url));

/** 本实例短链媒体超出内联预算：调用方可按策略回退透传或显式失败。 */
export class SelfAliasInlineBudgetExceededError extends Error {
  constructor(
    readonly sizeBytes: number,
    readonly maxBytes: number
  ) {
    super(`Self-issued alias media exceeds inline budget. Size: ${sizeBytes}, max: ${maxBytes}`);
    this.name = 'SelfAliasInlineBudgetExceededError';
  }
}

export type SelfAliasObjectBuffer = {
  buffer: Buffer;
  contentType?: string;
  filename?: string;
};

/**
 * 验签并直读本实例下载短链对应的私有对象。
 *
 * 相对短链与绝对短链共用此入口：媒体内联不再经 HTTP 自取，避免依赖部署的公网回路
 * （生产环境 SSRF 恒拒本机地址）。短链过期或验签失败直接抛错——此时透传原 URL 同样
 * 不可用。预算按对象元数据前置判断，流式读取再兜底同一上限，不做静默截断。
 */
export const readSelfAliasObjectBuffer = async ({
  url,
  maxBytes,
  signal
}: {
  url: string;
  maxBytes: number;
  signal?: AbortSignal;
}): Promise<SelfAliasObjectBuffer> => {
  const alias = resolveS3DownloadAliasFromUrl(url);
  if (!alias) throw new Error('URL is not a self-issued S3 download alias');

  const access = await verifyS3DownloadAccess(alias);
  const bucket = global.s3BucketMap?.[access.bucketName];
  if (!bucket) throw new Error('S3 bucket is not initialized');

  const metadata = await bucket.client.getObjectMetadata({ key: access.objectKey });
  const contentLength = metadata?.contentLength ?? 0;
  if (contentLength > maxBytes) {
    throw new SelfAliasInlineBudgetExceededError(contentLength, maxBytes);
  }

  const response = await bucket.client.downloadObject({
    key: access.objectKey,
    abortSignal: signal
  });
  if (!response.body) throw new Error('S3 object has no body');

  const buffer = await readStreamToBuffer({
    stream: response.body,
    maxBytes,
    exceededMessage: 'Self-issued alias media exceeds inline budget',
    signal
  });

  return {
    buffer,
    contentType: access.responseContentType || metadata?.contentType || undefined,
    filename: access.filename
  };
};
