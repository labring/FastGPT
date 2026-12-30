import { getAxiosHeaderValue } from '@fastgpt/global/common/axios/utils';
import { UserError } from '@fastgpt/global/common/error/utils';
import { isHttpUrl } from '@fastgpt/global/common/string/url';
import { Readable } from 'node:stream';
import { axios } from '../../api/axios';
import { getFileMaxSize } from '../utils';
import { readStreamToBuffer } from '../../s3/utils';
import { getAxiosResponseFinalUrl } from './sniff';

const EXTERNAL_FILE_DOWNLOAD_TIMEOUT_MS = 180_000;

const toReadableStream = (data: unknown): Readable => {
  if (data instanceof Readable) {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return Readable.from([data]);
  }
  if (data instanceof ArrayBuffer) {
    return Readable.from([Buffer.from(data)]);
  }
  if (ArrayBuffer.isView(data)) {
    return Readable.from([Buffer.from(data.buffer, data.byteOffset, data.byteLength)]);
  }
  if (typeof data === 'string') {
    return Readable.from([Buffer.from(data)]);
  }
  throw new Error('Unexpected external file response payload');
};

/**
 * 使用统一的 SSRF-safe Axios 下载绝对 HTTP(S) 文件，并执行响应头和流式双重大小限制。
 */
export const readExternalFileBuffer = async ({
  url,
  maxSizeBytes = getFileMaxSize(),
  timeoutMs = EXTERNAL_FILE_DOWNLOAD_TIMEOUT_MS,
  signal,
  onReadBytes
}: {
  url: string;
  maxSizeBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onReadBytes?: (readBytes: number) => void;
}) => {
  if (!isHttpUrl(url)) {
    throw new UserError('External file URL must be an absolute HTTP(S) URL');
  }

  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new UserError('External file URL must use HTTP(S)');
  }

  const response = await axios.get<unknown>(url, {
    responseType: 'stream',
    timeout: timeoutMs,
    maxContentLength: maxSizeBytes,
    signal
  });
  const contentLength = Number(getAxiosHeaderValue(response.headers['content-length']) || 0);
  if (contentLength > maxSizeBytes) {
    if (response.data instanceof Readable) response.data.destroy();
    throw new UserError(`File exceeds maximum allowed size (${maxSizeBytes} bytes)`);
  }

  const responseStream = toReadableStream(response.data);

  return {
    buffer: await readStreamToBuffer({
      stream: responseStream,
      maxBytes: maxSizeBytes,
      exceededMessage: `File exceeds maximum allowed size (${maxSizeBytes} bytes)`,
      signal,
      onReadBytes
    }),
    contentType: getAxiosHeaderValue(response.headers['content-type']),
    contentDisposition: getAxiosHeaderValue(response.headers['content-disposition']),
    finalUrl: getAxiosResponseFinalUrl(response)
  };
};
