import { readStreamToBuffer } from '../../utils';
import { resolveS3DownloadAliasFromUrl } from '../url';
import { verifyS3DownloadAccess } from './service';
import { isHttpUrl } from '@fastgpt/global/common/string/url';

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

export type SelfAliasMediaReadResult =
  | { action: 'inlined'; buffer: Buffer; contentType?: string; filename?: string }
  | { action: 'passthrough' };

/**
 * 验签并直读本实例下载短链对应的私有对象，预算与回退策略集中在此收敛：
 * - 相对短链与绝对短链共用；经 getFileMetadata/getFileStream 读取，保留存储键
 *   历史兼容回退与路径校验，不直接使用底层 client；
 * - 超出预算（元数据预检或实际字节）统一抛 SelfAliasInlineBudgetExceededError；
 *   forceBase64=false 且为绝对 URL 时回退保留原 URL（恢复大附件既有行为），
 *   相对短链与强制开关维持失败；
 * - timeoutMs 带来媒体读取时限：S3 兼容存储若返回响应头后停发数据，字节上限
 *   永远不会触发，须按时限中止存储请求并释放流。
 * 短链过期或验签失败直接抛错——此时透传原 URL 同样不可用。元数据 HEAD 不支持
 * 传入中止信号，时限主要覆盖长尾风险的流读取阶段。
 */
export const readSelfIssuedMedia = async ({
  url,
  maxBytes,
  timeoutMs,
  forceBase64,
  signal
}: {
  url: string;
  maxBytes: number;
  timeoutMs: number;
  forceBase64: boolean;
  signal?: AbortSignal;
}): Promise<SelfAliasMediaReadResult> => {
  const alias = resolveS3DownloadAliasFromUrl(url);
  if (!alias) throw new Error('URL is not a self-issued S3 download alias');

  const deadlineController = new AbortController();
  const onOuterAbort = () => deadlineController.abort(signal?.reason);
  signal?.addEventListener('abort', onOuterAbort, { once: true });
  const timeoutTimer = setTimeout(
    () =>
      deadlineController.abort(new Error(`Self-issued media read timed out after ${timeoutMs}ms`)),
    timeoutMs
  );

  try {
    const access = await verifyS3DownloadAccess(alias);
    const bucket = global.s3BucketMap?.[access.bucketName];
    if (!bucket) throw new Error('S3 bucket is not initialized');

    const metadata = await bucket.getFileMetadata(access.objectKey);
    const contentType = access.responseContentType || metadata?.contentType || undefined;
    const contentLength = metadata?.contentLength ?? 0;
    if (contentLength > maxBytes) {
      throw new SelfAliasInlineBudgetExceededError(contentLength, maxBytes);
    }

    const stream = await bucket.getFileStream(access.objectKey, {
      abortSignal: deadlineController.signal
    });
    if (!stream) throw new Error('S3 object has no body');

    // 实际字节超限与元数据预检产生同一类型化结果；钩子抛错时 readStreamToBuffer
    // 会销毁流并释放连接。
    const buffer = await readStreamToBuffer({
      stream,
      signal: deadlineController.signal,
      onReadBytes: (readBytes) => {
        if (readBytes > maxBytes) {
          throw new SelfAliasInlineBudgetExceededError(readBytes, maxBytes);
        }
      }
    });

    return {
      action: 'inlined',
      buffer,
      contentType,
      filename: access.filename || metadata?.filename
    };
  } catch (error) {
    // 到期中止的读流错误统一转成时限语义，避免与调用方中止混淆。
    if (deadlineController.signal.aborted && !signal?.aborted) {
      throw new Error(`Self-issued media read timed out after ${timeoutMs}ms`);
    }
    if (error instanceof SelfAliasInlineBudgetExceededError && !forceBase64 && isHttpUrl(url)) {
      return { action: 'passthrough' };
    }
    throw error;
  } finally {
    clearTimeout(timeoutTimer);
    signal?.removeEventListener('abort', onOuterAbort);
  }
};
