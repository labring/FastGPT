import type { Readable } from 'node:stream';
import type { StorageByteRange } from './types';

/** 将闭区间 `[start, end]` 编码为标准 HTTP Range 请求头值。 */
export const formatHttpByteRangeHeader = (range: StorageByteRange): string =>
  `bytes=${range.start}-${range.end}`;

/** 将对象 key 编码为 URL path，同时保留对象存储使用的 `/` 层级分隔符。 */
export const encodeObjectKeyPath = (key: string): string =>
  key
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');

/** 将任意 AbortSignal.reason 归一为可用于 Readable.destroy 的 Error。 */
export const getAbortSignalError = (abortSignal: AbortSignal): Error => {
  if (abortSignal.reason instanceof Error) return abortSignal.reason;

  const error = new Error(
    abortSignal.reason === undefined ? 'The operation was aborted' : String(abortSignal.reason)
  );
  error.name = 'AbortError';
  return error;
};

export const throwIfStorageAborted = (abortSignal?: AbortSignal): void => {
  if (abortSignal?.aborted) throw getAbortSignalError(abortSignal);
};

/** 在发起远端下载前检查取消，保持旧导出名兼容已有调用方。 */
export const throwIfStorageDownloadAborted = (abortSignal?: AbortSignal): void => {
  throwIfStorageAborted(abortSignal);
};

/**
 * 将下载取消绑定到返回流，并在流关闭后解除监听。
 * 二次检查覆盖等待厂商返回流期间发生的取消竞态。
 */
export const bindAbortSignalToReadable = ({
  readable,
  abortSignal
}: {
  readable: Readable;
  abortSignal?: AbortSignal;
}): void => {
  if (!abortSignal) return;
  if (abortSignal.aborted) {
    readable.destroy();
    throw getAbortSignalError(abortSignal);
  }

  const abortDownload = () => readable.destroy(getAbortSignalError(abortSignal));
  abortSignal.addEventListener('abort', abortDownload, { once: true });
  readable.once('close', () => {
    abortSignal.removeEventListener('abort', abortDownload);
  });
};

/** 只接受存储服务返回的有效修改时间，缺失时不以零值代替。 */
export function getObjectModifiedTimes(entries: [string | undefined, Date | string | undefined][]) {
  const times = new Map<string, number>();
  for (const [key, value] of entries) {
    if (!key || !value) continue;
    // OSS/COS 返回 ISO 时间。拒绝 Date.parse 会猜测为历史日期的残缺值（如 "0"）。
    if (
      typeof value === 'string' &&
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(value)
    )
      continue;
    const time = typeof value === 'string' ? Date.parse(value) : value.getTime();
    if (Number.isFinite(time) && time > 0) times.set(key, time);
  }
  return times;
}
